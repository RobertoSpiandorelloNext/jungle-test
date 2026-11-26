import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import { assertLedgerConsistency, waitForCondition } from '../../support/database';
import {
  createTestQueues,
  deleteTestQueues,
  drainQueue,
  messageAttribute,
  queueDepth,
  type TestQueues,
} from '../../support/sqs';
import {
  inboxCount,
  ledgerOf,
  tamperWithWallet,
  transactionsByIdempotencyKey,
  walletState,
} from './support/db';
import { E2eService, stopAllServices } from './support/e2e-service';
import { EventCollector } from './support/events';
import {
  getTransaction,
  messageIdOf,
  openWallet,
  PROVIDER_ID,
  submitWager,
  wagerEnvelope,
  wagerOperation,
} from './support/http';

/*
 * Permanent infrastructure failures. A superuser moves a wallet's version ahead of
 * its ledger (triggers disabled), so the schema refuses at COMMIT any further
 * movement of that wallet (deferred `ledger_chain_integrity` check). Every channel
 * must treat this as permanent rather than retry it forever: the HTTP API answers
 * 500 (not retryable), the consumer dead-letters the message as PERMANENT_FAILURE on
 * its first attempt, and the pending-reference worker marks the transaction FAILED
 * (terminal, auditable, WagerTransactionFailed event). Nothing is applied; each
 * test repairs its wallet before checking the ledger.
 */

/** Versions the corruption moves the wallet ahead of its last ledger entry. */
const VERSION_SKEW = 5;

let queues: TestQueues;
/** API and consumer only: pending references it accepts wait for another instance. */
let frontend: E2eService;

beforeAll(async () => {
  queues = await createTestQueues('e2e-permanent', { maxReceiveCount: 5 });
  frontend = await E2eService.start({ name: 'permanent', queues, roles: ['api', 'consumer'] });
}, 60_000);

afterAll(async () => {
  await stopAllServices();
  await deleteTestQueues(queues);
}, 60_000);

function attribute(message: Message | undefined, name: string): string | undefined {
  return message === undefined ? undefined : messageAttribute(message, name);
}

async function withBrokenLedgerChain(walletId: string, run: () => Promise<void>): Promise<void> {
  await tamperWithWallet(walletId, { version: VERSION_SKEW });
  try {
    await run();
  } finally {
    await tamperWithWallet(walletId, { version: -VERSION_SKEW });
  }
}

describe('permanent infrastructure failures', () => {
  test('HTTP answers 500 (not retryable) and applies nothing when the schema refuses the movement', async () => {
    const wallet = await openWallet(frontend.url, '100.00');
    const bet = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });

    await withBrokenLedgerChain(wallet.id, async () => {
      const refused = await submitWager(frontend.url, bet);
      expect(refused.status).toBe(500);
      expect(refused.body).toMatchObject({ code: 'INTERNAL_ERROR', retryable: false });
      expect(refused.headers.get('retry-after')).toBeNull();
      expect(await transactionsByIdempotencyKey(PROVIDER_ID, bet.idempotencyKey)).toEqual([]);
      expect(await walletState(wallet.id)).toEqual({ balance: '100.00', version: 1 + VERSION_SKEW });
    });

    // Nothing was stored, so once the data is repaired the same request is applied normally.
    const applied = await submitWager(frontend.url, bet);
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '90.00' }, idempotentReplay: false });
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('the consumer dead-letters the message as PERMANENT_FAILURE on its first attempt, without effect', async () => {
    const wallet = await openWallet(frontend.url, '100.00');
    const bet = wagerOperation(wallet, { kind: 'BET', amount: '10.00' });
    const envelope = wagerEnvelope(bet);
    const retriesBefore = await frontend.metric('wallet_sqs_messages_total', { result: 'retry' });

    await withBrokenLedgerChain(wallet.id, async () => {
      const sent = await queues.sendWagerMessage(envelope);
      const [copy] = await drainQueue(queues.deadLetterQueue.url, { expected: 1, waitMs: 15_000 });
      expect(copy?.Body).toBe(sent.body);
      expect(attribute(copy, 'failureReason')).toBe('PERMANENT_FAILURE');
      expect(attribute(copy, 'failureCode')).toBe('PERMANENT_INFRASTRUCTURE_ERROR');
      expect(attribute(copy, 'failureDetail')).toContain('ledger_chain_integrity');
      expect(attribute(copy, 'receiveCount')).toBe('1');
      await waitForCondition(
        async () => {
          const depth = await queueDepth(queues.wagerQueue.url);
          return depth.visible + depth.inFlight + depth.delayed === 0;
        },
        'the original message to be deleted',
      );
    });

    expect(await frontend.metric('wallet_sqs_messages_total', { result: 'retry' })).toBe(retriesBefore);
    expect(await inboxCount(messageIdOf(envelope))).toBe(0);
    expect(await transactionsByIdempotencyKey(PROVIDER_ID, bet.idempotencyKey)).toEqual([]);
    expect(await ledgerOf(wallet.id)).toHaveLength(1);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('the pending-reference worker marks the transaction FAILED (terminal, auditable) and publishes WagerTransactionFailed', async () => {
    const wallet = await openWallet(frontend.url, '100.00');
    const bet = wagerOperation(wallet, { kind: 'BET', amount: '30.00' });
    const refund = wagerOperation(wallet, { kind: 'REFUND', amount: '30.00', reference: bet.externalTransactionId });
    // Accepted before its BET; no instance resolves it yet.
    const accepted = await submitWager(frontend.url, refund);
    expect(accepted.status).toBe(202);
    const applied = await submitWager(frontend.url, bet);
    expect(applied.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '70.00' } });
    const refundId = accepted.body.transactionId;

    await withBrokenLedgerChain(wallet.id, async () => {
      const resolver = await E2eService.start({
        name: 'permanent-resolver',
        queues,
        roles: ['api', 'pending-worker', 'outbox-relay'],
      });
      await waitForCondition(
        async () => (await getTransaction(resolver.url, refundId)).status !== 'PENDING_REFERENCE',
        'the worker to settle the pending refund',
        { timeoutMs: 15_000 },
      );
      expect(await getTransaction(resolver.url, refundId)).toMatchObject({
        status: 'FAILED',
        failureCode: 'PROCESSING_FAILED',
        referenceTransactionId: null,
      });
      expect(await resolver.metric('wallet_pending_reference_resolutions_total', { outcome: 'failed' })).toBe(1);

      // Terminal: the provider's resend answers the stored outcome and changes nothing.
      const replay = await submitWager(resolver.url, refund);
      expect(replay.status).toBe(500);
      expect(replay.body).toMatchObject({
        transactionId: refundId,
        status: 'FAILED',
        failureCode: 'PROCESSING_FAILED',
        retryable: false,
        idempotentReplay: true,
      });

      const collector = new EventCollector(queues.eventsQueue.url);
      const failureEvent = () =>
        collector.ofWallets([wallet.id]).find((copy) => copy.event.eventType === 'WagerTransactionFailed');
      await collector.waitFor(() => failureEvent() !== undefined, 'the WagerTransactionFailed event');
      expect(failureEvent()?.event).toMatchObject({
        aggregateId: refundId,
        causationId: refundId,
        data: { kind: 'REFUND', failureCode: 'PROCESSING_FAILED', transactionId: refundId },
      });
      await resolver.stop();
    });

    // The refund was never applied: the balance still reflects the BET only.
    expect((await ledgerOf(wallet.id)).map((entry) => entry.direction)).toEqual(['CREDIT', 'DEBIT']);
    expect(await walletState(wallet.id)).toEqual({ balance: '70.00', version: 2 });
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);
});
