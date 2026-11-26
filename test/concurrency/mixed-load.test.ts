import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { assertLedgerConsistency } from '../support/database';
import type { AppInstance } from '../support/instances';
import { drainQueue, queueDepth } from '../support/sqs';
import { type ApiResponse, envelopeOf, openWallets, reconcile, submitUntilDefinitive } from './support/api';
import { type ConcurrencyEnvironment, createEnvironment } from './support/environment';
import {
  assertReconciled,
  assertWalletInvariants,
  clusterMetric,
  outboxOf,
  transactionsOf,
  waitForSettlement,
  walletsOf,
} from './support/inspect';
import { type PlannedOperation, planMixedOperations, WalletScript } from './support/scripts';

/*
 * Challenge §13 "Concorrência" #4 (≥ 3 processes) under the conditions of §3:
 * four instances serve a few hot wallets at the same time over HTTP and SQS,
 * with every kind of operation, references arriving before the operations they
 * reference, HTTP retries, SQS redeliveries and resends of the same operation
 * through the other channel, while reconciliations run against the moving
 * wallets. Every operation must take effect exactly once.
 */

const INSTANCES = 4;
const HOT_WALLETS = 4;
const OPERATIONS_PER_WALLET = 40;
let environment: ConcurrencyEnvironment;
let instances: AppInstance[];

beforeAll(async () => {
  environment = await createEnvironment('mixed-load', { queues: { consumerConcurrency: 8 } });
  instances = await environment.start(INSTANCES, 'node');
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

/**
 * How each operation is delivered (by its position), so every pattern occurs on
 * every wallet: HTTP once; SQS once (wallet group); HTTP twice on two instances
 * plus an SQS resend under a new messageId; the same SQS message delivered twice
 * (two groups) plus an HTTP resend.
 */
function deliveries(operation: PlannedOperation, position: number, walletIndex: number): Array<() => Promise<unknown>> {
  const { wager: payload } = operation;
  const http = (offset: number) => (): Promise<ApiResponse> =>
    submitUntilDefinitive(() => environment.running(), payload, { startAt: walletIndex + position + offset });
  const sqs = (envelope: Record<string, unknown>, groupId: string) => (): Promise<unknown> =>
    environment.queues.sendWagerMessage(envelope, { groupId });
  const walletGroup = payload.walletId;
  switch (position % 4) {
    case 0:
      return [http(0)];
    case 1:
      return [sqs(envelopeOf(payload), walletGroup)];
    case 2:
      return [http(0), http(1), sqs(envelopeOf(payload), `${walletGroup}-${randomUUID()}`)];
    default: {
      const envelope = envelopeOf(payload);
      return [sqs(envelope, walletGroup), sqs(envelope, `${walletGroup}-${randomUUID()}`), http(2)];
    }
  }
}

describe('mixed HTTP + SQS load on hot wallets with 4 instances', () => {
  test('every operation applied exactly once; balances exact, ledgers and reconciliation consistent', async () => {
    const wallets = await openWallets(instances, HOT_WALLETS, '100000.00');
    const scripts = wallets.map((wallet, index) => {
      const script = new WalletScript(wallet, '100000.00');
      planMixedOperations(script, OPERATIONS_PER_WALLET, index + 7);
      return script;
    });
    const walletIds = wallets.map((wallet) => wallet.walletId);

    // Reconciliations keep running on every instance while the wallets move: they read
    // balance and ledger from one snapshot, so they must never report a false divergence.
    let loadRunning = true;
    const reconciliations: ApiResponse[] = [];
    const reconcilers = walletIds.map(async (walletId, index) => {
      let round = 0;
      while (loadRunning) {
        reconciliations.push(await reconcile(environment.pick(index + round), walletId));
        round += 1;
        await Bun.sleep(25);
      }
    });

    // Everything at once, dependents in reverse order first so that many of them
    // arrive before the transaction they reference.
    const sends = scripts.flatMap((script, walletIndex) =>
      script.operations
        .map((operation, position) => deliveries(operation, position, walletIndex))
        .reverse()
        .flat(),
    );
    let results: unknown[];
    try {
      results = await Promise.all(sends.map((send) => send()));
      await waitForSettlement(walletIds, environment.queues.wagerQueue.url, 90_000);
    } finally {
      loadRunning = false;
      await Promise.all(reconcilers);
    }
    expect(reconciliations.length).toBeGreaterThan(walletIds.length);
    expect(reconciliations.filter((report) => report.status !== 200 || report.body.consistent !== true)).toEqual([]);

    const httpAnswers = results.filter(
      (result): result is ApiResponse => typeof result === 'object' && result !== null && 'status' in result,
    );
    expect(httpAnswers.length).toBeGreaterThan(0);
    // 200 applied, 202 waiting for its reference; nothing rejected, nothing failed.
    expect(httpAnswers.filter((answer) => answer.status !== 200 && answer.status !== 202)).toEqual([]);
    expect(new Set(httpAnswers.map((answer) => answer.instanceId)).size).toBe(INSTANCES);

    const transactions = await transactionsOf(walletIds);
    const planned = scripts.flatMap((script) => script.operations.map((operation) => operation.wager.externalTransactionId));
    expect(transactions.map((tx) => tx.external_transaction_id).sort()).toEqual([...planned].sort());
    expect(transactions.filter((tx) => tx.status !== 'PROCESSED')).toEqual([]);
    const balances = await walletsOf(walletIds);
    for (const script of scripts) {
      expect(balances.get(script.wallet.walletId)?.balance).toBe(script.expectedBalance());
    }
    await assertWalletInvariants(walletIds);
    await assertReconciled(instances, walletIds);
    expect(await queueDepth(environment.queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });

    // The duplicates were really exercised, and recognized by both layers.
    expect(await clusterMetric(instances, 'wallet_duplicates_detected_total', { layer: 'inbox' })).toBeGreaterThan(0);
    expect(await clusterMetric(instances, 'wallet_duplicates_detected_total', { layer: 'idempotency' })).toBeGreaterThan(0);

    // Four relays published the outbox concurrently: every event of these wallets reached the events queue.
    const delivered = new Set(
      (await drainQueue(environment.queues.eventsQueue.url, { waitMs: 2_000 })).map(
        (message) => (JSON.parse(message.Body ?? '{}') as { eventId?: string }).eventId,
      ),
    );
    const events = await outboxOf(walletIds);
    expect(events.filter((event) => !event.published || !delivered.has(event.id))).toEqual([]);
    await assertLedgerConsistency(walletIds);
  }, 180_000);
});
