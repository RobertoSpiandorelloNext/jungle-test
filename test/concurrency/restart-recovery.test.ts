import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { assertLedgerConsistency } from '../support/database';
import { drainQueue, queueDepth } from '../support/sqs';
import { type ApiResponse, envelopeOf, messageIdOf, openWallets, submitUntilDefinitive } from './support/api';
import { type ConcurrencyEnvironment, createEnvironment } from './support/environment';
import {
  assertReconciled,
  assertWalletInvariants,
  countUnpublished,
  countUnsettled,
  inboxRowsOf,
  outboxOf,
  transactionsOf,
  waitForSettlement,
  waitUntil,
  walletsOf,
} from './support/inspect';
import { holdWalletLocks, waitForLockWaiters } from './support/locks';
import { type PlannedOperation, planMixedOperations, WalletScript } from './support/scripts';

/*
 * Challenge §13 "Concorrência" #8 and §3 ("o processo pode morrer antes ou depois
 * do commit"): every instance is killed (SIGKILL: no ack, no commit, no cleanup)
 * in the middle of a mixed HTTP + SQS load. Three fresh instances take over; the
 * provider resends the HTTP requests whose outcome it never received, SQS
 * redelivers what was in flight, relays and workers resume. The final state must
 * be exactly the one of a run without crashes.
 */

const WALLETS = 8;
const OPERATIONS_PER_WALLET = 30;
const VISIBILITY_TIMEOUT_SECONDS = 4;
let environment: ConcurrencyEnvironment;

beforeAll(async () => {
  environment = await createEnvironment('restart', {
    queues: { visibilityTimeoutSeconds: VISIBILITY_TIMEOUT_SECONDS, maxReceiveCount: 5, consumerConcurrency: 8 },
  });
  await environment.start(3, 'first');
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

describe('restart of every instance in the middle of the load', () => {
  test('SIGKILL all, start 3 fresh instances: everything settles exactly once and stays consistent', async () => {
    const first = environment.running();
    const wallets = await openWallets(first, WALLETS, '10000.00');
    const walletIds = wallets.map((wallet) => wallet.walletId);
    const scripts = wallets.map((wallet, index) => {
      const script = new WalletScript(wallet, '10000.00');
      planMixedOperations(script, OPERATIONS_PER_WALLET, index + 3);
      return script;
    });
    const planned = scripts.flatMap((script) => script.operations);
    const messageIds: string[] = [];

    // HTTP sends behave like a provider: on a connection error or 503 they resend the
    // same request to whatever instance is up, until a definitive answer arrives.
    const send = (operation: PlannedOperation, position: number): Array<Promise<unknown>> => {
      const http = (): Promise<ApiResponse> =>
        submitUntilDefinitive(() => environment.running(), operation.wager, { startAt: position, deadlineMs: 120_000 });
      const sqs = (groupId: string): Promise<unknown> => {
        const envelope = envelopeOf(operation.wager);
        messageIds.push(messageIdOf(envelope));
        return environment.queues.sendWagerMessage(envelope, { groupId });
      };
      switch (position % 3) {
        case 0:
          return [http()];
        case 1:
          return [sqs(operation.wager.walletId)];
        default:
          return [http(), sqs(`${operation.wager.walletId}-${randomUUID()}`)];
      }
    };
    // One wallet stays locked until the crash, so that some HTTP requests and some SQS
    // messages are certainly inside the processes (in their SQL transactions) when they die.
    const stuck = await holdWalletLocks([walletIds[0] ?? '']);
    let load: Promise<unknown[]>;
    try {
      // Reverse plan order: many dependents arrive before the operation they reference.
      load = Promise.all([...planned].reverse().flatMap((operation, position) => send(operation, position)));

      // Kill every instance once a quarter of the load is committed and work is stuck in flight.
      await waitUntil(
        async () => (await transactionsOf(walletIds)).length >= planned.length / 4,
        'a quarter of the load committed',
        60_000,
        20,
      );
      await waitForLockWaiters(first, 2);
      await waitUntil(
        async () => (await queueDepth(environment.queues.wagerQueue.url)).inFlight > 0,
        'messages in flight',
      );
      await Promise.all(first.map((instance) => instance.kill()));
    } finally {
      await stuck.release();
    }
    const committedAtCrash = (await transactionsOf(walletIds)).length;
    const exitCodes = await Promise.all(first.map((instance) => instance.exited));
    expect(exitCodes.filter((code) => code === 0)).toEqual([]);
    // Mid-flight: part of the load was not committed when the processes died, and
    // received messages were never acknowledged.
    expect(committedAtCrash).toBeLessThan(planned.length);
    expect((await queueDepth(environment.queues.wagerQueue.url)).inFlight).toBeGreaterThan(0);

    await environment.start(3, 'second');
    const answers = (await load).filter(
      (result): result is ApiResponse => typeof result === 'object' && result !== null && 'status' in result,
    );
    expect(answers.filter((answer) => answer.status !== 200 && answer.status !== 202)).toEqual([]);

    // Queues empty (nothing visible or in flight), outbox published, no pending reference left.
    await waitForSettlement(walletIds, environment.queues.wagerQueue.url, 120_000);
    expect(await countUnsettled(walletIds)).toBe(0);
    expect(await countUnpublished(walletIds)).toBe(0);

    const transactions = await transactionsOf(walletIds);
    expect(transactions.map((tx) => tx.external_transaction_id).sort()).toEqual(
      planned.map((operation) => operation.wager.externalTransactionId).sort(),
    );
    expect(transactions.filter((tx) => tx.status !== 'PROCESSED')).toEqual([]);
    const balances = await walletsOf(walletIds);
    for (const script of scripts) {
      expect(balances.get(script.wallet.walletId)?.balance).toBe(script.expectedBalance());
    }
    // One inbox row per consumed message id, even for messages delivered to a dead process.
    const inbox = await inboxRowsOf(messageIds);
    expect(inbox).toHaveLength(messageIds.length);
    expect(await queueDepth(environment.queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });

    // Events committed before the crash were published by the new relays when the old
    // ones could not: every one reached the broker as stored.
    const delivered = new Map<string, unknown>();
    for (const message of await drainQueue(environment.queues.eventsQueue.url, { waitMs: 2_000 })) {
      const body = JSON.parse(message.Body ?? '{}') as { eventId?: string };
      if (body.eventId !== undefined) delivered.set(body.eventId, body);
    }
    const events = await outboxOf(walletIds);
    expect(events.filter((event) => !event.published || !delivered.has(event.id))).toEqual([]);
    for (const event of events) expect(delivered.get(event.id)).toEqual(JSON.parse(event.payload));

    // At most one ledger entry per transaction, one transaction per idempotency key,
    // balance == ledger, and the API's own reconciliation agrees.
    await assertWalletInvariants(walletIds);
    await assertReconciled(environment.running(), walletIds);
    await assertLedgerConsistency(walletIds);
  }, 240_000);
});
