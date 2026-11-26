import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { assertLedgerConsistency } from '../support/database';
import type { AppInstance } from '../support/instances';
import { queueDepth } from '../support/sqs';
import { envelopeOf, messageIdOf, openWallets, wager } from './support/api';
import {
  ALL_ROLES,
  type ConcurrencyEnvironment,
  createEnvironment,
  parseLogLines,
  runUntilCrash,
} from './support/environment';
import {
  assertWalletInvariants,
  countUnpublished,
  inboxRowsOf,
  metricSum,
  movementsOf,
  scrape,
  transactionsOf,
  waitForEmptyQueue,
  waitUntil,
  walletsOf,
} from './support/inspect';
import { waitForSessionsToEnd } from './support/locks';

/*
 * Challenge §13 "Concorrência" #5 and §10/§11: a consumer process dies right
 * after its SQL transaction committed and before the message was acknowledged.
 * The message comes back after its visibility timeout, another instance receives
 * it, the persistent inbox recognizes it and the effect stays single. The events
 * the dead process committed are published by the relays of other instances.
 */

const VISIBILITY_TIMEOUT_SECONDS = 3;
const CRASH_AFTER_COMMIT = { APP_ROLES: ALL_ROLES, FAULT_INJECTION: 'consumer:crash-after-commit' };
let environment: ConcurrencyEnvironment;
let helpers: AppInstance[];

beforeAll(async () => {
  environment = await createEnvironment('consumer-crash', {
    queues: { visibilityTimeoutSeconds: VISIBILITY_TIMEOUT_SECONDS, consumerConcurrency: 8 },
  });
  // Serve HTTP and relay the outbox, but do not consume: the crashing instance must
  // be the only consumer when the messages arrive.
  helpers = await environment.start(2, 'helper', () => ({ APP_ROLES: 'api,outbox-relay,pending-worker' }));
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

function faultsIn(logs: string): unknown[] {
  return parseLogLines(logs)
    .filter((entry) => entry.msg === 'fault injected')
    .map((entry) => entry.point);
}

describe('consumer killed after commit and before ack', () => {
  test('the redelivery is recognized by the inbox on another instance: one effect, message deleted, one inbox row', async () => {
    const [wallet] = await openWallets(helpers, 1, '300.00');
    if (wallet === undefined) throw new Error('no wallet');
    const bet = wager(wallet, 'BET', '75.00');
    const envelope = envelopeOf(bet);
    const messageId = messageIdOf(envelope);

    const crashed = await runUntilCrash(environment, 'crashing-consumer-1', CRASH_AFTER_COMMIT, async () => {
      await environment.queues.sendWagerMessage(envelope);
    });
    expect(crashed.exitCode).not.toBe(0);
    expect(faultsIn(crashed.logs)).toEqual(['consumer:crash-after-commit']);
    await waitForSessionsToEnd(crashed.name);

    // Committed: transaction, ledger entry, balance and inbox row are durable...
    const [committed] = await transactionsOf([wallet.walletId]);
    expect(committed).toMatchObject({ external_transaction_id: bet.externalTransactionId, status: 'PROCESSED' });
    expect((await walletsOf([wallet.walletId])).get(wallet.walletId)).toMatchObject({ balance: '225.00', version: 2 });
    expect(await inboxRowsOf([messageId])).toHaveLength(1);
    // ...but the message was never acknowledged: it is still in the queue.
    const depth = await queueDepth(environment.queues.wagerQueue.url);
    expect(depth.visible + depth.inFlight).toBe(1);

    // Another instance takes over the consumer role and gets the redelivery.
    const survivor = await environment.add('survivor-1');
    await waitForEmptyQueue(environment.queues.wagerQueue.url, 30_000);
    const metrics = await scrape(survivor);
    expect(metricSum(metrics, 'wallet_sqs_messages_total', { result: 'duplicate' })).toBe(1);
    expect(metricSum(metrics, 'wallet_sqs_messages_total', { result: 'ack' })).toBe(0);
    expect(metricSum(metrics, 'wallet_duplicates_detected_total', { layer: 'inbox', channel: 'sqs' })).toBe(1);

    expect(await transactionsOf([wallet.walletId])).toHaveLength(1);
    expect((await movementsOf([wallet.walletId])).map((entry) => [entry.direction, entry.amount])).toEqual([
      ['DEBIT', '75.00'],
    ]);
    expect(await inboxRowsOf([messageId])).toEqual([{ message_id: messageId, consumer_name: 'wager-transactions-consumer' }]);
    expect((await walletsOf([wallet.walletId])).get(wallet.walletId)).toMatchObject({ balance: '225.00', version: 2 });
    expect(await queueDepth(environment.queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });
    // The events committed by the dead process were published by the others.
    await waitUntil(async () => (await countUnpublished([wallet.walletId])) === 0, 'events of the crashed commit published');
    await assertWalletInvariants([wallet.walletId]);
    await assertLedgerConsistency([wallet.walletId]);

    await survivor.stop();
  }, 120_000);

  test('a crash with several messages in progress: committed ones become duplicates, the others are applied once', async () => {
    const wallets = await openWallets(helpers, 6, '200.00');
    const walletIds = wallets.map((wallet) => wallet.walletId);
    const envelopes = wallets.map((wallet) => envelopeOf(wager(wallet, 'BET', '50.00')));

    const crashed = await runUntilCrash(environment, 'crashing-consumer-2', CRASH_AFTER_COMMIT, async () => {
      await Promise.all(envelopes.map((envelope) => environment.queues.sendWagerMessage(envelope)));
    });
    expect(faultsIn(crashed.logs)).toEqual(['consumer:crash-after-commit']);

    // Whatever committed before the process died is final (its sessions are gone, so
    // nothing is still committing); nothing was acknowledged.
    await waitForSessionsToEnd(crashed.name);
    const committedBeforeCrash = (await transactionsOf(walletIds)).length;
    expect(committedBeforeCrash).toBeGreaterThanOrEqual(1);
    const depth = await queueDepth(environment.queues.wagerQueue.url);
    expect(depth.visible + depth.inFlight).toBe(envelopes.length);

    const survivor = await environment.add('survivor-2');
    await waitForEmptyQueue(environment.queues.wagerQueue.url, 30_000);
    const metrics = await scrape(survivor);
    expect(metricSum(metrics, 'wallet_sqs_messages_total', { result: 'duplicate' })).toBe(committedBeforeCrash);
    expect(metricSum(metrics, 'wallet_sqs_messages_total', { result: 'ack' })).toBe(envelopes.length - committedBeforeCrash);

    const transactions = await transactionsOf(walletIds);
    expect(transactions).toHaveLength(envelopes.length);
    expect(transactions.filter((tx) => tx.status !== 'PROCESSED')).toEqual([]);
    expect(await movementsOf(walletIds)).toHaveLength(envelopes.length);
    expect(await inboxRowsOf(envelopes.map(messageIdOf))).toHaveLength(envelopes.length);
    for (const wallet of (await walletsOf(walletIds)).values()) {
      expect(wallet).toMatchObject({ balance: '150.00', version: 2 });
    }
    expect(await queueDepth(environment.queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });
    await waitUntil(async () => (await countUnpublished(walletIds)) === 0, 'every event published');
    await assertWalletInvariants(walletIds);
    await assertLedgerConsistency(walletIds);
  }, 120_000);
});
