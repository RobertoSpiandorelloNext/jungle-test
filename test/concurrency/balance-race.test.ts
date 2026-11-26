import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { assertLedgerConsistency } from '../support/database';
import type { AppInstance } from '../support/instances';
import { queueDepth } from '../support/sqs';
import {
  type ApiResponse,
  envelopeOf,
  openWallets,
  submit,
  type Wager,
  type WalletRef,
  wager,
} from './support/api';
import { type ConcurrencyEnvironment, createEnvironment } from './support/environment';
import {
  assertWalletInvariants,
  countUnsettled,
  movementsOf,
  transactionsOf,
  waitForEmptyQueue,
  waitUntil,
  walletsOf,
} from './support/inspect';
import { holdWalletLocks, waitForLockWaiters } from './support/locks';

/*
 * Challenge §8 mandatory scenario (§13 "Concorrência" #2): balance 100.00 and two
 * BETs of 80.00 processed at the same time by different instances. Exactly one
 * is PROCESSED, the other REJECTED with INSUFFICIENT_FUNDS, the final balance is
 * 20.00 with a single DEBIT entry, and no retry ever debits again.
 *
 * "At the same time" is made deterministic: the test holds the wallet row locks
 * until both BETs of every wallet are waiting inside PostgreSQL, in sessions of
 * different processes, and then lets them compete at once.
 */

const WALLETS = 10;
let environment: ConcurrencyEnvironment;
let instances: AppInstance[];

beforeAll(async () => {
  // One message per receive and one at a time per instance: two messages being
  // processed at the same moment are necessarily on two different processes.
  environment = await createEnvironment('balance-race', {
    queues: { consumerConcurrency: 1 },
    env: { SQS_MAX_MESSAGES: '1' },
  });
  instances = await environment.start(3, 'node');
}, 120_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

interface Race {
  readonly wallet: WalletRef;
  readonly bets: readonly [Wager, Wager];
}

function races(wallets: readonly WalletRef[]): Race[] {
  return wallets.map((wallet) => ({ wallet, bets: [wager(wallet, 'BET', '80.00'), wager(wallet, 'BET', '80.00')] }));
}

/** Exactly one BET of each wallet debited, the other rejected for insufficient funds; balance 20.00. */
async function expectOneDebitPerWallet(all: readonly Race[]): Promise<Map<string, string>> {
  const walletIds = all.map((race) => race.wallet.walletId);
  const transactions = await transactionsOf(walletIds);
  const movements = await movementsOf(walletIds);
  const wallets = await walletsOf(walletIds);
  const winners = new Map<string, string>();
  for (const { wallet, bets } of all) {
    const mine = transactions.filter((tx) => tx.wallet_id === wallet.walletId);
    expect(mine.map((tx) => tx.external_transaction_id).sort()).toEqual(bets.map((bet) => bet.externalTransactionId).sort());
    const processed = mine.filter((tx) => tx.status === 'PROCESSED');
    const rejected = mine.filter((tx) => tx.status === 'REJECTED');
    expect(processed).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ failure_code: 'INSUFFICIENT_FUNDS', result_balance_amount: '20.00' });
    expect(processed[0]).toMatchObject({ failure_code: null, result_balance_amount: '20.00' });
    const debits = movements.filter((entry) => entry.wallet_id === wallet.walletId);
    expect(debits.map((entry) => [entry.direction, entry.amount, entry.balance_before, entry.balance_after])).toEqual([
      ['DEBIT', '80.00', '100.00', '20.00'],
    ]);
    expect(debits[0]?.transaction_id).toBe(processed[0]?.id);
    expect(wallets.get(wallet.walletId)).toMatchObject({ balance: '20.00', version: 2 });
    winners.set(wallet.walletId, processed[0]?.id ?? '');
  }
  return winners;
}

describe('balance 100.00, two BETs of 80.00 at the same time', () => {
  test('over HTTP on different instances: one PROCESSED, one REJECTED INSUFFICIENT_FUNDS, retries change nothing', async () => {
    const all = races(await openWallets(instances, WALLETS, '100.00'));
    const walletIds = all.map((race) => race.wallet.walletId);

    const locks = await holdWalletLocks(walletIds);
    let answers: Array<[ApiResponse, ApiResponse]>;
    try {
      // Both BETs of every wallet, each pair split over two different processes.
      const pending = Promise.all(
        all.map(({ bets }, index) =>
          Promise.all([submit(environment.pick(index), bets[0]), submit(environment.pick(index + 1), bets[1])]),
        ),
      );
      // All 20 requests are inside PostgreSQL, blocked on the wallet rows, on all 3 processes.
      const waiters = await waitForLockWaiters(instances, 2 * WALLETS);
      expect(waiters.size).toBe(3);
      await locks.release();
      answers = await pending;
    } finally {
      await locks.release();
    }

    const originals = new Map<string, ApiResponse>();
    answers.forEach((pair, index) => {
      const race = all[index] as Race;
      expect(pair[0].instanceId).not.toBe(pair[1].instanceId);
      expect(pair.map((response) => response.status).sort()).toEqual([200, 422]);
      const processed = pair.find((response) => response.status === 200);
      const rejected = pair.find((response) => response.status === 422);
      expect(processed?.body).toMatchObject({
        status: 'PROCESSED',
        idempotentReplay: false,
        balance: { amount: '20.00', currency: 'BRL' },
      });
      expect(rejected?.body).toMatchObject({
        status: 'REJECTED',
        failureCode: 'INSUFFICIENT_FUNDS',
        idempotentReplay: false,
        balance: { amount: '20.00', currency: 'BRL' },
      });
      originals.set(race.bets[0].externalTransactionId, pair[0]);
      originals.set(race.bets[1].externalTransactionId, pair[1]);
    });
    await expectOneDebitPerWallet(all);

    // Provider retries: every BET resent 3 times to every instance, all at once.
    const resends = all.flatMap(({ bets }) =>
      bets.flatMap((bet) => instances.flatMap((instance) => Array.from({ length: 3 }, () => ({ bet, instance })))),
    );
    const retries = await Promise.all(
      resends.map(async ({ bet, instance }) => ({ bet, response: await submit(instance, bet) })),
    );
    for (const { bet, response } of retries) {
      const original = originals.get(bet.externalTransactionId);
      expect(response.status).toBe(original?.status ?? -1);
      expect(response.body).toEqual({ ...original?.body, idempotentReplay: true });
    }
    await expectOneDebitPerWallet(all);
    await assertWalletInvariants(walletIds);
    await assertLedgerConsistency(walletIds);
  }, 120_000);

  test('over SQS, consumed by two different instances at once: the database still debits once', async () => {
    const all = races(await openWallets(instances, 3, '100.00'));
    const walletIds = all.map((race) => race.wallet.walletId);
    const envelopes = all.map(({ bets }) => bets.map((bet) => envelopeOf(bet)));

    for (const [round, { wallet }] of all.entries()) {
      const locks = await holdWalletLocks([wallet.walletId]);
      try {
        // Two message groups: the broker would serialize one group, the database must not need it.
        await Promise.all(
          (envelopes[round] ?? []).map((envelope, side) =>
            environment.queues.sendWagerMessage(envelope, { groupId: `race-${round}-${side}-${randomUUID()}` }),
          ),
        );
        // Each instance takes one message at a time, so two waiters are two processes.
        const waiters = await waitForLockWaiters(instances, 2);
        expect(waiters.size).toBe(2);
      } finally {
        await locks.release();
      }
      await waitUntil(async () => (await countUnsettled([wallet.walletId])) === 0, 'both BETs settled');
    }
    await waitForEmptyQueue(environment.queues.wagerQueue.url);
    const winners = await expectOneDebitPerWallet(all);

    // Redeliveries (same messageId), provider resends through the queue (new messageId,
    // same idempotency key) and through HTTP on every instance: none may debit again.
    await Promise.all(
      all.flatMap(({ bets }, index) =>
        bets.flatMap((bet, side) => {
          const original = envelopes[index]?.[side] ?? envelopeOf(bet);
          return [
            environment.queues.sendWagerMessage(original, { groupId: `again-${index}-${side}` }),
            environment.queues.sendWagerMessage(original, { groupId: `again-${index}-${side}-copy` }),
            environment.queues.sendWagerMessage(envelopeOf(bet), { groupId: `resend-${index}-${side}` }),
          ];
        }),
      ),
    );
    const viaHttp = await Promise.all(
      all.flatMap(({ bets }) => bets.flatMap((bet) => instances.map((instance) => submit(instance, bet)))),
    );
    const winning = new Set(winners.values());
    for (const response of viaHttp) {
      expect(response.body.idempotentReplay).toBe(true);
      expect(response.status).toBe(winning.has(response.body.transactionId) ? 200 : 422);
      expect(response.body.balance).toEqual({ amount: '20.00', currency: 'BRL' });
    }
    await waitForEmptyQueue(environment.queues.wagerQueue.url);
    expect(await expectOneDebitPerWallet(all)).toEqual(winners);
    expect(await queueDepth(environment.queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });
    await assertWalletInvariants(walletIds);
    await assertLedgerConsistency(walletIds);
  }, 120_000);
});
