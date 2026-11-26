import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { assertLedgerConsistency, waitForCondition } from '../../support/database';
import { createTestQueues, deleteTestQueues, type TestQueues } from '../../support/sqs';
import { ledgerOf, outboxOfWallets, transactionsByIdempotencyKey, transactionsOfWallet } from './support/db';
import { ALL_ROLES, E2eService, stopAllServices } from './support/e2e-service';
import { EventCollector, integrationEventSchema, type PublishedEvent } from './support/events';
import {
  messageIdOf,
  openWallet,
  PROVIDER_ID,
  submitWager,
  type WagerOperation,
  wagerEnvelope,
  wagerOperation,
} from './support/http';

/*
 * Contract of the integration events published by the outbox relay: one wallet
 * goes through every kind of outcome (applied credits and debits, a LOSS, business
 * rejections, a reference that never arrives) over HTTP and SQS, and every event
 * that reaches the events queue is checked against the IntegrationEvent envelope,
 * its message attributes, the stored outbox payload, the ledger and the
 * correlation/causation ids of the request or message that caused it.
 */

let queues: TestQueues;
let service: E2eService;

beforeAll(async () => {
  queues = await createTestQueues('e2e-events');
  service = await E2eService.start({
    name: 'events',
    queues,
    roles: ALL_ROLES,
    env: {
      PENDING_REFERENCE_BASE_DELAY_MS: '100',
      PENDING_REFERENCE_MAX_DELAY_MS: '200',
      PENDING_REFERENCE_MAX_ATTEMPTS: '3',
    },
  });
}, 60_000);

afterAll(async () => {
  await stopAllServices();
  await deleteTestQueues(queues);
}, 60_000);

/** An operation the test submitted, with the ids its events must carry. */
interface Step {
  readonly operation: WagerOperation;
  readonly channel: 'http' | 'sqs';
  readonly correlationId: string;
  /** Envelope messageId of a queued operation: the causationId of its events. */
  readonly messageId?: string;
}

async function transactionIdOf(operation: WagerOperation): Promise<string> {
  const [row] = await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey);
  if (row === undefined) throw new Error(`${operation.externalTransactionId} was not stored`);
  return row.id;
}

async function statusOf(operation: WagerOperation): Promise<string | undefined> {
  const [row] = await transactionsByIdempotencyKey(PROVIDER_ID, operation.idempotencyKey);
  return row?.status;
}

describe('integration event contract', () => {
  test('published events follow the envelope contract and WalletBalanceChanged accompanies every balance change only', async () => {
    const openingCorrelation = `corr-open-${randomUUID()}`;
    const wallet = await openWallet(service.url, '100.00', { correlationId: openingCorrelation });
    const steps: Step[] = [];
    const viaHttp = async (operation: WagerOperation, expectedStatus: number) => {
      const correlationId = `corr-${operation.externalTransactionId}`;
      const response = await submitWager(service.url, operation, { 'x-correlation-id': correlationId });
      expect({ id: operation.externalTransactionId, status: response.status }).toEqual({
        id: operation.externalTransactionId,
        status: expectedStatus,
      });
      steps.push({ operation, channel: 'http', correlationId });
    };

    const referencing = (kind: string, amount: string, reference: WagerOperation) =>
      wagerOperation(wallet, { kind, amount, reference: reference.externalTransactionId });

    const betHttp = wagerOperation(wallet, { kind: 'BET', amount: '30.00' });
    await viaHttp(betHttp, 200); // 70.00
    await viaHttp(referencing('LOSS', '0.00', betHttp), 200); // no balance change

    const betQueue = wagerOperation(wallet, { kind: 'BET', amount: '20.00' }); // 50.00
    const winQueue = referencing('WIN', '45.00', betQueue); // 95.00
    for (const operation of [betQueue, winQueue]) {
      const correlationId = `corr-${operation.externalTransactionId}`;
      const envelope = wagerEnvelope(operation, { correlationId });
      await queues.sendWagerMessage(envelope);
      steps.push({ operation, channel: 'sqs', correlationId, messageId: messageIdOf(envelope) });
    }
    await waitForCondition(async () => (await statusOf(winQueue)) === 'PROCESSED', 'the queued operations');

    await viaHttp(wagerOperation(wallet, { kind: 'BET', amount: '500.00' }), 422); // INSUFFICIENT_FUNDS
    await viaHttp(referencing('ROLLBACK', '45.00', winQueue), 200); // 50.00
    await viaHttp(referencing('REFUND', '30.00', betHttp), 200); // 80.00
    await viaHttp(referencing('ROLLBACK', '30.00', betHttp), 422); // REFERENCE_ALREADY_REVERSED
    const neverArrives = wagerOperation(wallet, {
      kind: 'REFUND',
      amount: '10.00',
      reference: `never-${randomUUID()}`,
    });
    await viaHttp(neverArrives, 202);
    await waitForCondition(async () => (await statusOf(neverArrives)) === 'REJECTED', 'the window to expire', {
      timeoutMs: 15_000,
    });

    // Every stored event of the wallet reaches the events queue exactly once.
    await waitForCondition(
      async () => (await outboxOfWallets([wallet.id])).every((row) => row.published),
      'the outbox to be published',
      { timeoutMs: 30_000 },
    );
    const outbox = await outboxOfWallets([wallet.id]);
    expect(outbox).toHaveLength(18);
    const collector = new EventCollector(queues.eventsQueue.url);
    await collector.waitForEventIds(outbox.map((row) => row.id));
    await collector.drainFor(1_000);
    const received = collector.ofWallets([wallet.id]);
    // Single relay: the group carries the events in commit order.
    expect(received.map((copy) => copy.event.eventId)).toEqual(outbox.map((row) => row.id));

    // ---- envelope, attributes and stored payload ---------------------------------
    for (const [index, copy] of received.entries()) {
      const parsed = integrationEventSchema.safeParse(copy.event);
      expect({ eventType: copy.event.eventType, issues: parsed.error?.issues ?? [] }).toEqual({
        eventType: copy.event.eventType,
        issues: [],
      });
      expect(copy.event).toEqual(outbox[index]?.payload as never);
      expect(copy.deduplicationId).toBe(copy.event.eventId);
      expect(copy.groupId).toBe(wallet.id);
      expect(copy.attributes).toEqual({
        eventType: copy.event.eventType,
        eventVersion: String(copy.event.version),
        correlationId: copy.event.correlationId,
      });
      const isWalletEvent = copy.event.eventType === 'WalletOpened' || copy.event.eventType === 'WalletBalanceChanged';
      expect(copy.event.aggregateId).toBe(isWalletEvent ? wallet.id : String(copy.event.data['transactionId']));
    }

    // ---- correlation and causation ------------------------------------------------
    const transactions = await transactionsOfWallet(wallet.id);
    const byTransaction = (transactionId: string): PublishedEvent[] =>
      received.filter((copy) => copy.event.data['transactionId'] === transactionId);
    const [opening] = transactions.filter((row) => row.kind === 'OPENING');
    const openingEvents = [
      ...received.filter((copy) => copy.event.eventType === 'WalletOpened'),
      ...byTransaction(opening?.id ?? 'missing'),
    ];
    expect(openingEvents).toHaveLength(3);
    for (const copy of openingEvents) {
      expect({ correlationId: copy.event.correlationId, causationId: copy.event.causationId }).toEqual({
        correlationId: openingCorrelation,
        causationId: undefined,
      });
    }
    for (const step of steps) {
      const transactionId = await transactionIdOf(step.operation);
      // (the expiry of the pending reference is the worker's doing: checked below)
      const caused = byTransaction(transactionId).filter(
        (copy) => copy.event.data['failureCode'] !== 'REFERENCE_NOT_FOUND',
      );
      expect(caused.length).toBeGreaterThan(0);
      for (const copy of caused) {
        expect({ correlationId: copy.event.correlationId, causationId: copy.event.causationId }).toEqual({
          correlationId: step.correlationId,
          causationId: step.messageId,
        });
      }
    }
    // The worker's rejection keeps the original correlation id and is caused by the pending transaction.
    const expiredId = await transactionIdOf(neverArrives);
    const expiry = byTransaction(expiredId).find((copy) => copy.event.eventType === 'WagerTransactionRejected');
    expect(expiry?.event).toMatchObject({
      correlationId: `corr-${neverArrives.externalTransactionId}`,
      causationId: expiredId,
      data: { failureCode: 'REFERENCE_NOT_FOUND' },
    });

    // ---- one WalletBalanceChanged per ledger entry, nothing else -------------------
    const ledger = await ledgerOf(wallet.id);
    const balanceChanges = received.filter((copy) => copy.event.eventType === 'WalletBalanceChanged');
    expect(balanceChanges.map((copy) => copy.event.data)).toEqual(
      ledger.map((entry) => ({
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: { amount: entry.amount, currency: 'BRL' },
        balanceBefore: { amount: entry.balanceBefore, currency: 'BRL' },
        balanceAfter: { amount: entry.balanceAfter, currency: 'BRL' },
        walletVersion: entry.walletVersion,
      })),
    );
    // [kind, final status, failure code, events of the transaction in publication order]
    const outcomes = transactions.map((row) => [
      row.kind,
      row.status,
      row.failureCode,
      byTransaction(row.id).map((copy) => copy.event.eventType),
    ]);
    const applied = ['WagerTransactionProcessed', 'WalletBalanceChanged'];
    expect(outcomes).toEqual([
      ['OPENING', 'PROCESSED', null, applied],
      ['BET', 'PROCESSED', null, applied],
      ['LOSS', 'PROCESSED', null, ['WagerTransactionProcessed']],
      ['BET', 'PROCESSED', null, applied],
      ['WIN', 'PROCESSED', null, applied],
      ['BET', 'REJECTED', 'INSUFFICIENT_FUNDS', ['WagerTransactionRejected']],
      ['ROLLBACK', 'PROCESSED', null, applied],
      ['REFUND', 'PROCESSED', null, applied],
      ['ROLLBACK', 'REJECTED', 'REFERENCE_ALREADY_REVERSED', ['WagerTransactionRejected']],
      ['REFUND', 'REJECTED', 'REFERENCE_NOT_FOUND', ['WagerTransactionPendingReference', 'WagerTransactionRejected']],
    ]);
    // Processed and rejected events report the balance observed by the transaction.
    const outcomeEvents = new Set(['WagerTransactionProcessed', 'WagerTransactionRejected']);
    for (const row of transactions) {
      for (const copy of byTransaction(row.id).filter((event) => outcomeEvents.has(event.event.eventType))) {
        expect(copy.event.data['balance']).toEqual({ amount: row.resultBalance ?? 'missing', currency: 'BRL' });
      }
    }
    expect(ledger.at(-1)?.balanceAfter).toBe('80.00');
    await assertLedgerConsistency([wallet.id]);
  }, 90_000);
});
