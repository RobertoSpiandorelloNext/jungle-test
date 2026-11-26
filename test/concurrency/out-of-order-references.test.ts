import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { assertLedgerConsistency } from '../support/database';
import type { AppInstance } from '../support/instances';
import { queueDepth } from '../support/sqs';
import { type ApiResponse, envelopeOf, lookup, openWallet, openWallets, submit, type Wager, wager } from './support/api';
import { type ConcurrencyEnvironment, createEnvironment } from './support/environment';
import {
  assertWalletInvariants,
  countUnpublished,
  movementsOf,
  outboxOf,
  transactionsOf,
  waitForEmptyQueue,
  waitUntil,
  walletOf,
} from './support/inspect';

/*
 * Challenge §7.1 and §13 "Concorrência" #7: a REFUND or ROLLBACK delivered before
 * the transaction it references waits as PENDING_REFERENCE and is applied once
 * the reference arrives, whichever instance and channel each of them used. A
 * reference that never arrives is REJECTED with REFERENCE_NOT_FOUND when the
 * (shortened) pending window expires, and that outcome is final.
 */

/** 200 + 400 + 800 + 5 x 1000 ms: the pending window is about 6.4 s in this file. */
const PENDING_WINDOW = {
  PENDING_REFERENCE_BASE_DELAY_MS: '200',
  PENDING_REFERENCE_MAX_DELAY_MS: '1000',
  PENDING_REFERENCE_MAX_ATTEMPTS: '8',
};
let environment: ConcurrencyEnvironment;
let instances: AppInstance[];

beforeAll(async () => {
  environment = await createEnvironment('out-of-order', { env: PENDING_WINDOW });
  instances = await environment.start(3, 'node');
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

function node(index: number): AppInstance {
  return instances[index] as AppInstance;
}

/** Polls GET /providers/:providerId/wagering/transactions/:externalId on `target` until `status`. */
async function waitForStatus(target: AppInstance, operation: Wager, status: string, timeoutMs = 20_000): Promise<ApiResponse> {
  let last: ApiResponse | undefined;
  await waitUntil(
    async () => {
      last = await lookup(target, operation);
      return last.status === 200 && last.body.status === status;
    },
    `${operation.kind} ${operation.externalTransactionId} to be ${status}`,
    timeoutMs,
    100,
  );
  return last as ApiResponse;
}

describe('dependent operations delivered before their reference', () => {
  test('REFUND over HTTP before its BET (different instances): 202 PENDING_REFERENCE, then PROCESSED', async () => {
    const wallet = await openWallet(node(0), '200.00');
    const bet = wager(wallet, 'BET', '30.00');
    const refund = wager(wallet, 'REFUND', '30.00', { reference: bet });

    const early = await submit(node(0), refund);
    expect(early.status).toBe(202);
    expect(early.body).toMatchObject({ status: 'PENDING_REFERENCE', idempotentReplay: false, balance: { amount: '200.00' } });
    expect((await lookup(node(1), refund)).body).toMatchObject({ status: 'PENDING_REFERENCE', referenceTransactionId: null });
    // A provider retry while it waits is a replay and changes nothing.
    const retried = await submit(node(2), refund);
    expect(retried.status).toBe(202);
    expect(retried.body).toEqual({ ...early.body, idempotentReplay: true });

    const placed = await submit(node(1), bet);
    expect(placed.status).toBe(200);
    expect(placed.body.balance).toEqual({ amount: '170.00', currency: 'BRL' });

    const resolved = await waitForStatus(node(2), refund, 'PROCESSED');
    expect(resolved.body).toMatchObject({ referenceTransactionId: placed.body.transactionId, balance: { amount: '200.00' } });
    const replay = await submit(node(0), refund);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({
      transactionId: early.body.transactionId,
      status: 'PROCESSED',
      balance: { amount: '200.00', currency: 'BRL' },
      idempotentReplay: true,
    });
    expect((await movementsOf([wallet.walletId])).map((entry) => [entry.direction, entry.amount])).toEqual([
      ['DEBIT', '30.00'],
      ['CREDIT', '30.00'],
    ]);
    expect(await walletOf(wallet.walletId)).toMatchObject({ balance: '200.00', version: 3 });
    await assertWalletInvariants([wallet.walletId]);
    await assertLedgerConsistency([wallet.walletId]);
  }, 60_000);

  test('ROLLBACK over SQS before its BET sent over HTTP, and a ROLLBACK→WIN→BET chain arriving backwards', async () => {
    const wallet = await openWallet(node(1), '500.00');
    const bet = wager(wallet, 'BET', '40.00');
    const rollback = wager(wallet, 'ROLLBACK', '40.00', { reference: bet });
    await environment.queues.sendWagerMessage(envelopeOf(rollback));
    await waitForStatus(node(0), rollback, 'PENDING_REFERENCE');
    expect((await submit(node(2), bet)).status).toBe(200);
    await waitForStatus(node(1), rollback, 'PROCESSED');

    // Backwards chain: the ROLLBACK of a WIN (HTTP), then the WIN (HTTP, another
    // instance), then the BET both reference (SQS). Each waits for the previous one.
    const chainBet = wager(wallet, 'BET', '10.00');
    const win = wager(wallet, 'WIN', '25.00', { reference: chainBet });
    const winRollback = wager(wallet, 'ROLLBACK', '25.00', { reference: win });
    expect((await submit(node(0), winRollback)).status).toBe(202);
    expect((await submit(node(1), win)).status).toBe(202);
    await environment.queues.sendWagerMessage(envelopeOf(chainBet));
    await waitForStatus(node(2), winRollback, 'PROCESSED');

    const transactions = await transactionsOf([wallet.walletId]);
    expect(transactions.map((tx) => tx.status)).toEqual(Array(5).fill('PROCESSED'));
    const byExternal = new Map(transactions.map((tx) => [tx.external_transaction_id, tx]));
    expect(byExternal.get(rollback.externalTransactionId)?.reference_transaction_id).toBe(
      byExternal.get(bet.externalTransactionId)?.id,
    );
    expect(byExternal.get(winRollback.externalTransactionId)?.reference_transaction_id).toBe(
      byExternal.get(win.externalTransactionId)?.id,
    );
    // 500 - 40 + 40 (rollback) - 10 + 25 - 25 (rollback of the win)
    expect(await walletOf(wallet.walletId)).toMatchObject({ balance: '490.00', version: 6 });
    await waitForEmptyQueue(environment.queues.wagerQueue.url);
    await assertWalletInvariants([wallet.walletId]);
    await assertLedgerConsistency([wallet.walletId]);
  }, 60_000);

  test('10 wallets, each REFUND (SQS) and its BET (HTTP) sent at the same time: all resolve, balances restored', async () => {
    const wallets = await openWallets(instances, 10, '100.00');
    const pairs = wallets.map((wallet) => {
      const bet = wager(wallet, 'BET', '60.00');
      return { wallet, bet, refund: wager(wallet, 'REFUND', '60.00', { reference: bet }) };
    });
    const answers = await Promise.all(
      pairs.flatMap(({ bet, refund }, index) => [
        environment.queues.sendWagerMessage(envelopeOf(refund)).then(() => undefined),
        submit(environment.pick(index), bet),
      ]),
    );
    for (const answer of answers) {
      if (answer !== undefined) expect(answer.status).toBe(200);
    }
    for (const [index, { refund }] of pairs.entries()) {
      await waitForStatus(environment.pick(index + 1), refund, 'PROCESSED');
    }
    const walletIds = wallets.map((wallet) => wallet.walletId);
    for (const wallet of walletIds) {
      expect(await walletOf(wallet)).toMatchObject({ balance: '100.00', version: 3 });
    }
    await waitForEmptyQueue(environment.queues.wagerQueue.url);
    await assertWalletInvariants(walletIds);
    await assertLedgerConsistency(walletIds);
  }, 60_000);

  test('a reference that never arrives: REJECTED REFERENCE_NOT_FOUND after the window, final even if it shows up later', async () => {
    const wallet = await openWallet(node(2), '80.00');
    const neverPlaced = wager(wallet, 'BET', '15.00');
    const missingViaHttp = wager(wallet, 'REFUND', '15.00', { reference: neverPlaced });
    const lostBet = wager(wallet, 'BET', '5.00');
    const missingViaSqs = wager(wallet, 'ROLLBACK', '5.00', { reference: lostBet });

    expect((await submit(node(0), missingViaHttp)).status).toBe(202);
    await environment.queues.sendWagerMessage(envelopeOf(missingViaSqs));
    await waitForStatus(node(1), missingViaSqs, 'PENDING_REFERENCE');

    const rejected = await waitForStatus(node(1), missingViaHttp, 'REJECTED', 30_000);
    expect(rejected.body).toMatchObject({ failureCode: 'REFERENCE_NOT_FOUND', referenceTransactionId: null });
    expect((await waitForStatus(node(2), missingViaSqs, 'REJECTED', 30_000)).body.failureCode).toBe('REFERENCE_NOT_FOUND');
    const replay = await submit(node(2), missingViaHttp);
    expect(replay.status).toBe(422);
    expect(replay.body).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND', idempotentReplay: true });

    // The late BET is a transaction of its own; the rejected ROLLBACK stays rejected.
    expect((await submit(node(0), lostBet)).status).toBe(200);
    expect((await submit(node(1), missingViaSqs)).status).toBe(422);
    await environment.queues.sendWagerMessage(envelopeOf(missingViaSqs));
    await waitForEmptyQueue(environment.queues.wagerQueue.url);

    const transactions = await transactionsOf([wallet.walletId]);
    expect(transactions.map((tx) => [tx.kind, tx.status, tx.failure_code])).toEqual([
      ['REFUND', 'REJECTED', 'REFERENCE_NOT_FOUND'],
      ['ROLLBACK', 'REJECTED', 'REFERENCE_NOT_FOUND'],
      ['BET', 'PROCESSED', null],
    ]);
    expect((await movementsOf([wallet.walletId])).map((entry) => [entry.direction, entry.amount])).toEqual([
      ['DEBIT', '5.00'],
    ]);
    expect(await walletOf(wallet.walletId)).toMatchObject({ balance: '75.00', version: 2 });
    // The rejections were announced: one WagerTransactionRejected event each, published.
    await waitUntil(async () => (await countUnpublished([wallet.walletId])) === 0, 'events published');
    const rejectedEvents = (await outboxOf([wallet.walletId])).filter((event) => event.event_type === 'WagerTransactionRejected');
    expect(rejectedEvents.map((event) => JSON.parse(event.payload).data.failureCode)).toEqual([
      'REFERENCE_NOT_FOUND',
      'REFERENCE_NOT_FOUND',
    ]);
    expect(await queueDepth(environment.queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });
    await assertWalletInvariants([wallet.walletId]);
    await assertLedgerConsistency([wallet.walletId]);
  }, 90_000);
});
