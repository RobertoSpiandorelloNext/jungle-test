import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { assertLedgerConsistency } from '../support/database';
import type { AppInstance } from '../support/instances';
import { queueDepth } from '../support/sqs';
import { envelopeOf, keyOf, messageIdOf, openWallet, submit, type Wager, wager } from './support/api';
import { type ConcurrencyEnvironment, createEnvironment } from './support/environment';
import {
  assertWalletInvariants,
  clusterMetric,
  inboxRowsOf,
  movementsOf,
  transactionsOf,
  waitForEmptyQueue,
  walletOf,
} from './support/inspect';

/*
 * Challenge §13 "Concorrência" #1 (and #4): the same BET sent 50 times in
 * parallel must debit exactly once, whether the copies arrive over HTTP on three
 * different processes or as 50 SQS deliveries of one message consumed by those
 * processes at the same time. The same idempotency key sent at the same time with
 * another payload is a conflict (§9), never a second effect.
 */

const COPIES = 50;
let environment: ConcurrencyEnvironment;
let instances: AppInstance[];

beforeAll(async () => {
  environment = await createEnvironment('same-bet', { queues: { consumerConcurrency: 8 } });
  instances = await environment.start(3, 'node');
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

describe('the same BET delivered 50 times in parallel', () => {
  test('over HTTP across 3 instances: one debit, one original answer and 49 identical replays', async () => {
    const wallet = await openWallet(instances[0] as AppInstance, '1000.00');
    const bet = wager(wallet, 'BET', '25.00');

    const responses = await Promise.all(
      Array.from({ length: COPIES }, (_, index) => submit(environment.pick(index), bet)),
    );

    expect(new Set(responses.map((response) => response.instanceId)).size).toBe(3);
    expect(responses.map((response) => response.status)).toEqual(Array(COPIES).fill(200));
    const originals = responses.filter((response) => response.body.idempotentReplay === false);
    const replays = responses.filter((response) => response.body.idempotentReplay === true);
    expect(originals).toHaveLength(1);
    expect(replays).toHaveLength(COPIES - 1);
    const original = originals[0]?.body;
    expect(original).toMatchObject({ status: 'PROCESSED', balance: { amount: '975.00', currency: 'BRL' } });
    for (const replay of replays) {
      // A replay answers the original outcome, including the balance observed back then.
      expect(replay.body).toEqual({ ...original, idempotentReplay: true });
    }

    const transactions = await transactionsOf([wallet.walletId]);
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({ id: original.transactionId, kind: 'BET', status: 'PROCESSED' });
    const movements = await movementsOf([wallet.walletId]);
    expect(movements.map((entry) => [entry.direction, entry.amount, entry.transaction_id])).toEqual([
      ['DEBIT', '25.00', original.transactionId],
    ]);
    expect(await walletOf(wallet.walletId)).toMatchObject({ balance: '975.00', version: 2 });
    expect(await clusterMetric(instances, 'wallet_duplicates_detected_total', { layer: 'idempotency', channel: 'http' })).toBe(
      COPIES - 1,
    );
    await assertWalletInvariants([wallet.walletId]);
    await assertLedgerConsistency([wallet.walletId]);
  }, 120_000);

  test('as 50 SQS deliveries of one message consumed concurrently: one effect, one inbox row, all acknowledged', async () => {
    const wallet = await openWallet(instances[1] as AppInstance, '500.00');
    const bet = wager(wallet, 'BET', '40.00');
    const envelope = envelopeOf(bet);
    const messageId = messageIdOf(envelope);
    const acksBefore = await clusterMetric(instances, 'wallet_sqs_messages_total', { result: 'ack' });
    const duplicatesBefore = await clusterMetric(instances, 'wallet_sqs_messages_total', { result: 'duplicate' });

    // Distinct deduplication ids defeat the broker de-duplication, and distinct
    // message groups let every instance (8 groups each) work on a copy at the
    // same time: only the database can keep the effect single.
    await Promise.all(
      Array.from({ length: COPIES }, (_, index) =>
        environment.queues.sendWagerMessage(envelope, { groupId: `${wallet.walletId}-${index}`, dedupId: randomUUID() }),
      ),
    );
    await waitForEmptyQueue(environment.queues.wagerQueue.url, 60_000);

    const transactions = await transactionsOf([wallet.walletId]);
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({ kind: 'BET', status: 'PROCESSED', result_balance_amount: '460.00' });
    const movements = await movementsOf([wallet.walletId]);
    expect(movements.map((entry) => [entry.direction, entry.amount])).toEqual([['DEBIT', '40.00']]);
    expect(await walletOf(wallet.walletId)).toMatchObject({ balance: '460.00', version: 2 });
    expect(await inboxRowsOf([messageId])).toEqual([{ message_id: messageId, consumer_name: 'wager-transactions-consumer' }]);

    // One delivery committed the effect; the 49 others were recognized by the inbox and acknowledged.
    expect((await clusterMetric(instances, 'wallet_sqs_messages_total', { result: 'ack' })) - acksBefore).toBe(1);
    expect((await clusterMetric(instances, 'wallet_sqs_messages_total', { result: 'duplicate' })) - duplicatesBefore).toBe(
      COPIES - 1,
    );
    expect(await queueDepth(environment.queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });
    await assertWalletInvariants([wallet.walletId]);
    await assertLedgerConsistency([wallet.walletId]);
  }, 120_000);

  test('one idempotency key with two different payloads (two wallets) at once: one effect, the other payload is a conflict', async () => {
    // Different wallets do not share a row lock: only the unique constraints of the
    // database can arbitrate, across processes.
    const [first, second] = await Promise.all([
      openWallet(instances[0] as AppInstance, '300.00'),
      openWallet(instances[1] as AppInstance, '300.00'),
    ]);
    const externalTransactionId = `bet-${randomUUID()}`;
    const payloads = [
      wager(first, 'BET', '30.00', { externalTransactionId }),
      wager(second, 'BET', '30.00', { externalTransactionId }),
    ] as const;
    const key = keyOf(payloads[0]);
    expect(keyOf(payloads[1])).toBe(key);
    const conflictsBefore = await clusterMetric(instances, 'wallet_idempotency_conflicts_total', { type: 'idempotency_key' });

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) => submit(environment.pick(index), payloads[index % 2] as Wager, key)),
    );

    const [transaction, ...others] = await transactionsOf([first.walletId, second.walletId]);
    expect(others).toEqual([]);
    const winner = transaction?.wallet_id === first.walletId ? 0 : 1;
    responses.forEach((response, index) => {
      if (index % 2 === winner) {
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ transactionId: transaction?.id, status: 'PROCESSED' });
      } else {
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', retryable: false });
      }
    });
    expect(responses.filter((response) => response.body.idempotentReplay === false)).toHaveLength(1);
    expect(
      (await clusterMetric(instances, 'wallet_idempotency_conflicts_total', { type: 'idempotency_key' })) - conflictsBefore,
    ).toBe(10);
    const winning = winner === 0 ? first : second;
    const losing = winner === 0 ? second : first;
    expect(await walletOf(winning.walletId)).toMatchObject({ balance: '270.00', version: 2 });
    expect(await walletOf(losing.walletId)).toMatchObject({ balance: '300.00', version: 1 });
    await assertWalletInvariants([first.walletId, second.walletId]);
    await assertLedgerConsistency([first.walletId, second.walletId]);
  }, 120_000);
});
