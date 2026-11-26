import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { assertLedgerConsistency, waitForCondition, withAdminSql } from '../../support/database';
import { createTestQueues, deleteTestQueues, queueDepth, type TestQueues } from '../../support/sqs';
import {
  inboxCount,
  type LedgerRow,
  ledgerOf,
  tamperWithWallet,
  transactionsByIdempotencyKey,
  walletState,
} from './support/db';
import { ALL_ROLES, E2eService, stopAllServices } from './support/e2e-service';
import { EventCollector } from './support/events';
import {
  getTransaction,
  getWallet,
  type JsonResponse,
  messageIdOf,
  openWallet,
  PROVIDER_ID,
  requestJson,
  submitWager,
  type TransactionBody,
  type TransactionResult,
  type WagerOperation,
  type WalletBody,
  wagerEnvelope,
  wagerOperation,
} from './support/http';
import { scrapeMetrics, sumSamples } from './support/metrics';

/*
 * The HTTP API over the real database, consumer, outbox relay and
 * pending-reference worker of one in-process instance: replays, out-of-order
 * references (resolved, chained and expired), reconciliation of a deliberately
 * corrupted wallet, ledger pagination under concurrent appends, exact money,
 * races decided by the database, and the same operation arriving through both
 * channels.
 *
 * Pending-reference window: attempts after 200, 400, 400 and 400 ms (about 1.4 s).
 */

const PENDING_REFERENCE_ENV = {
  PENDING_REFERENCE_BASE_DELAY_MS: '200',
  PENDING_REFERENCE_MAX_DELAY_MS: '400',
  PENDING_REFERENCE_MAX_ATTEMPTS: '4',
};
const MAX_BALANCE = '999999999999999999.99';

let queues: TestQueues;
let service: E2eService;

beforeAll(async () => {
  queues = await createTestQueues('e2e-http');
  service = await E2eService.start({ name: 'http', queues, roles: ALL_ROLES, env: PENDING_REFERENCE_ENV });
}, 60_000);

afterAll(async () => {
  await stopAllServices();
  await deleteTestQueues(queues);
}, 60_000);

type Wallet = Pick<WalletBody, 'id' | 'playerId'>;

/** A provider operation on `wallet`; `reference` is another operation or a raw external id. */
function operation(
  wallet: Wallet,
  kind: string,
  amount: string,
  reference?: WagerOperation | string,
  currency?: string,
): WagerOperation {
  const referenceId = typeof reference === 'string' ? reference : reference?.externalTransactionId;
  return wagerOperation(wallet, { kind, amount, reference: referenceId, currency });
}

function submit(wagerOp: WagerOperation): Promise<JsonResponse<TransactionResult>> {
  return submitWager(service.url, wagerOp);
}

function reconcile(walletId: string): Promise<JsonResponse<Record<string, unknown>>> {
  return requestJson(service.url, `/wallets/${walletId}/reconciliation`, { method: 'POST' });
}

/** Selected columns of the wallet's ledger entries, in version order. */
async function ledgerColumns(walletId: string, ...columns: Array<keyof LedgerRow>): Promise<unknown[][]> {
  return (await ledgerOf(walletId)).map((entry) => columns.map((column) => entry[column]));
}

async function statusOf(wagerOp: WagerOperation): Promise<string | undefined> {
  const [row] = await transactionsByIdempotencyKey(PROVIDER_ID, wagerOp.idempotencyKey);
  return row === undefined ? undefined : `${row.status}:${row.failureCode ?? ''}`;
}

async function waitForStatus(transactionId: string, status: string, timeoutMs = 15_000): Promise<TransactionBody> {
  let current: TransactionBody | undefined;
  await waitForCondition(
    async () => {
      current = await getTransaction(service.url, transactionId);
      return current.status === status;
    },
    `transaction ${transactionId} to become ${status}`,
    { timeoutMs, intervalMs: 50 },
  );
  if (current === undefined) throw new Error(`transaction ${transactionId} was never read`);
  return current;
}

function bet(wallet: Wallet, amount: string): WagerOperation {
  return operation(wallet, 'BET', amount);
}

describe('HTTP API over the real persistence', () => {
  test('a replay returns the original outcome and balance after later movements; another payload conflicts', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const first = bet(wallet, '10.00');
    const original = await submit(first);
    expect(original.status).toBe(200);
    expect(original.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '90.00' }, idempotentReplay: false });

    expect((await submit(bet(wallet, '20.00'))).status).toBe(200);
    const win = await submit(operation(wallet, 'WIN', '5.00', first));
    expect(win.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '75.00' } });

    const replayLabels = { kind: 'BET', status: 'PROCESSED', channel: 'http', replay: 'true' };
    const replayedBefore = await service.metric('wallet_wager_transactions_total', replayLabels);
    const replay = await submit(first);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ...original.body, idempotentReplay: true });
    expect(await service.metric('wallet_wager_transactions_total', replayLabels)).toBe(replayedBefore + 1);
    expect((await getTransaction(service.url, original.body.transactionId)).balance).toEqual({
      amount: '90.00',
      currency: 'BRL',
    });
    const byProvider = await requestJson<TransactionBody>(
      service.url,
      `/providers/${PROVIDER_ID}/wagering/transactions/${first.externalTransactionId}`,
    );
    expect(byProvider.body.id).toBe(original.body.transactionId);

    // UUIDs are compared in canonical (lower) case: the same operation in upper case is a replay.
    const upperCase = await submit({
      ...first,
      body: { ...first.body, walletId: wallet.id.toUpperCase(), playerId: wallet.playerId.toUpperCase() },
    });
    expect(upperCase.status).toBe(200);
    expect(upperCase.body).toEqual({ ...original.body, idempotentReplay: true });

    const otherAmount = { amount: '11.00', currency: 'BRL' };
    const conflicting = await submit({ ...first, body: { ...first.body, money: otherAmount } });
    expect(conflicting.status).toBe(409);
    expect(conflicting.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    const unknownWallet = bet({ id: randomUUID(), playerId: wallet.playerId }, '1.00');
    const notFound = await submit(unknownWallet);
    expect(notFound.status).toBe(404);
    expect(notFound.body.code).toBe('WALLET_NOT_FOUND');
    expect(await statusOf(unknownWallet)).toBeUndefined();

    expect(await getWallet(service.url, wallet.id)).toMatchObject({ balance: { amount: '75.00' }, version: 4 });
    expect(await ledgerOf(wallet.id)).toHaveLength(4);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('a reversal accepted as PENDING_REFERENCE (202) is applied by the worker once its reference arrives', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const stake = bet(wallet, '30.00');
    const rollback = operation(wallet, 'ROLLBACK', '30.00', stake);
    const resolutions = () => service.metric('wallet_pending_reference_resolutions_total', { outcome: 'processed' });
    const resolvedBefore = await resolutions();

    const accepted = await submit(rollback);
    expect(accepted.status).toBe(202);
    expect(accepted.body).toMatchObject({
      status: 'PENDING_REFERENCE',
      balance: { amount: '100.00', currency: 'BRL' },
      idempotentReplay: false,
    });
    // The provider resending it while it waits gets the same answer.
    const resent = await submit(rollback);
    expect(resent.status).toBe(202);
    expect(resent.body).toMatchObject({ transactionId: accepted.body.transactionId, idempotentReplay: true });

    const applied = await submit(stake);
    expect(applied.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '70.00' } });

    const resolved = await waitForStatus(accepted.body.transactionId, 'PROCESSED');
    expect(resolved.referenceTransactionId).toBe(applied.body.transactionId);
    expect(resolved.balance).toEqual({ amount: '100.00', currency: 'BRL' });
    const replay = await submit(rollback);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '100.00' }, idempotentReplay: true });
    expect(await resolutions()).toBe(resolvedBefore + 1);

    expect(await ledgerColumns(wallet.id, 'direction', 'amount', 'balanceAfter')).toEqual([
      ['CREDIT', '100.00', '100.00'],
      ['DEBIT', '30.00', '70.00'],
      ['CREDIT', '30.00', '100.00'],
    ]);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('chained out-of-order reversals are resolved in dependency order once the root transaction arrives', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const stake = bet(wallet, '30.00');
    const refund = operation(wallet, 'REFUND', '30.00', stake);
    const rollback = operation(wallet, 'ROLLBACK', '30.00', refund);

    // The reversal of the refund arrives first, then the refund, then the BET.
    const rollbackAccepted = await submit(rollback);
    const refundAccepted = await submit(refund);
    expect([rollbackAccepted.status, refundAccepted.status]).toEqual([202, 202]);
    const betApplied = await submit(stake);
    expect(betApplied.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '70.00' } });

    const refundResolved = await waitForStatus(refundAccepted.body.transactionId, 'PROCESSED');
    const rollbackResolved = await waitForStatus(rollbackAccepted.body.transactionId, 'PROCESSED');
    expect(refundResolved.referenceTransactionId).toBe(betApplied.body.transactionId);
    expect(rollbackResolved.referenceTransactionId).toBe(refundAccepted.body.transactionId);
    expect(await ledgerColumns(wallet.id, 'transactionId', 'direction', 'balanceAfter')).toEqual([
      [expect.any(String), 'CREDIT', '100.00'],
      [betApplied.body.transactionId, 'DEBIT', '70.00'],
      [refundAccepted.body.transactionId, 'CREDIT', '100.00'],
      [rollbackAccepted.body.transactionId, 'DEBIT', '70.00'],
    ]);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('reversal rules are enforced with distinct failure codes and leave the balance untouched', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const stake = bet(wallet, '40.00'); // 60.00
    const win = operation(wallet, 'WIN', '50.00', stake); // 110.00
    for (const applied of [stake, win, bet(wallet, '100.00')]) expect((await submit(applied)).status).toBe(200); // 10.00
    const otherWallet = await openWallet(service.url, '100.00');

    const refused = {
      // Reversing the WIN would take the balance below zero: not the same as a BET without funds.
      REVERSAL_INSUFFICIENT_FUNDS: operation(wallet, 'ROLLBACK', '50.00', win),
      REFERENCE_AMOUNT_MISMATCH: operation(wallet, 'REFUND', '30.00', stake),
      REFERENCE_KIND_NOT_ALLOWED: operation(wallet, 'REFUND', '50.00', win),
      REFERENCE_WALLET_MISMATCH: operation(otherWallet, 'REFUND', '40.00', stake),
      REFERENCE_ROUND_MISMATCH: wagerOperation(wallet, {
        kind: 'REFUND',
        amount: '40.00',
        reference: stake.externalTransactionId,
        roundId: 'another-round',
      }),
      INSUFFICIENT_FUNDS: bet(wallet, '10.01'),
    };
    for (const [code, refusedOp] of Object.entries(refused)) {
      const answer = await submit(refusedOp);
      expect({ code, status: answer.status, body: answer.body }).toMatchObject({
        code,
        status: 422,
        body: { status: 'REJECTED', failureCode: code, idempotentReplay: false },
      });
    }
    expect(await walletState(wallet.id)).toEqual({ balance: '10.00', version: 4 });
    expect(await walletState(otherWallet.id)).toEqual({ balance: '100.00', version: 1 });

    // The valid reversal still goes through afterwards.
    const refund = await submit(operation(wallet, 'REFUND', '40.00', stake));
    expect(refund.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '50.00' } });
    expect(await ledgerColumns(wallet.id, 'direction', 'amount')).toEqual([
      ['CREDIT', '100.00'],
      ['DEBIT', '40.00'],
      ['CREDIT', '50.00'],
      ['DEBIT', '100.00'],
      ['CREDIT', '40.00'],
    ]);
    await assertLedgerConsistency([wallet.id, otherWallet.id]);
  }, 60_000);

  test('a reference that never arrives is rejected with REFERENCE_NOT_FOUND and a WagerTransactionRejected event', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const refund = operation(wallet, 'REFUND', '10.00', `never-${randomUUID()}`);
    const collector = new EventCollector(queues.eventsQueue.url);

    const accepted = await submit(refund);
    expect(accepted.status).toBe(202);
    const rejected = await waitForStatus(accepted.body.transactionId, 'REJECTED');
    expect(rejected).toMatchObject({ failureCode: 'REFERENCE_NOT_FOUND', balance: { amount: '100.00' } });

    const replay = await submit(refund);
    expect(replay.status).toBe(422);
    expect(replay.body).toMatchObject({
      transactionId: accepted.body.transactionId,
      status: 'REJECTED',
      failureCode: 'REFERENCE_NOT_FOUND',
      idempotentReplay: true,
    });
    const [row] = await transactionsByIdempotencyKey(PROVIDER_ID, refund.idempotencyKey);
    expect(row?.referenceAttempts).toBe(Number(PENDING_REFERENCE_ENV.PENDING_REFERENCE_MAX_ATTEMPTS) - 1);

    const ofTransaction = () =>
      collector.ofWallets([wallet.id]).filter((copy) => copy.event.aggregateId === accepted.body.transactionId);
    await collector.waitFor(
      () => ofTransaction().some((copy) => copy.event.eventType === 'WagerTransactionRejected'),
      'the WagerTransactionRejected event',
    );
    const events = ofTransaction();
    expect(events.map((copy) => copy.event.eventType)).toEqual([
      'WagerTransactionPendingReference',
      'WagerTransactionRejected',
    ]);
    expect(events[1]?.event.data).toMatchObject({
      transactionId: accepted.body.transactionId,
      kind: 'REFUND',
      failureCode: 'REFERENCE_NOT_FOUND',
      referenceExternalTransactionId: refund.body['referenceExternalTransactionId'],
      balance: { amount: '100.00', currency: 'BRL' },
    });
    expect(await walletState(wallet.id)).toEqual({ balance: '100.00', version: 1 });
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('reconciliation reports a corrupted balance without fixing it and counts the mismatch', async () => {
    const wallet = await openWallet(service.url, '200.00');
    const stake = bet(wallet, '50.00');
    expect((await submit(stake)).status).toBe(200);
    expect((await submit(operation(wallet, 'WIN', '20.00', stake))).status).toBe(200);

    const healthy = await reconcile(wallet.id);
    expect(healthy.status).toBe(200);
    expect(healthy.body).toMatchObject({
      walletId: wallet.id,
      storedBalance: { amount: '170.00', currency: 'BRL' },
      calculatedBalance: { amount: '170.00', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
      consistent: true,
      checkedEntries: 3,
      issues: [],
    });

    const before = await scrapeMetrics(service.url);
    await tamperWithWallet(wallet.id, { balance: '1.00' });
    try {
      const corrupted = await reconcile(wallet.id);
      expect(corrupted.status).toBe(200);
      expect(corrupted.body).toMatchObject({
        storedBalance: { amount: '171.00', currency: 'BRL' },
        calculatedBalance: { amount: '170.00', currency: 'BRL' },
        difference: { amount: '1.00', currency: 'BRL' },
        consistent: false,
        checkedEntries: 3,
      });
      expect(corrupted.body['issues']).toEqual(
        expect.arrayContaining(['BALANCE_MISMATCH', 'LAST_ENTRY_BALANCE_MISMATCH']),
      );
      const after = await scrapeMetrics(service.url);
      const mismatches = (samples: typeof after) => sumSamples(samples, 'wallet_reconciliation_mismatches_total');
      const inconsistent = (samples: typeof after) =>
        sumSamples(samples, 'wallet_reconciliations_total', { result: 'inconsistent' });
      expect(mismatches(after)).toBe(mismatches(before) + 1);
      expect(inconsistent(after)).toBe(inconsistent(before) + 1);
      // Reported and persisted, never corrected.
      expect(await walletState(wallet.id)).toEqual({ balance: '171.00', version: 3 });
      const [stored] = await withAdminSql(
        (sql) => sql<{ consistent: boolean; difference: string }[]>`
          SELECT consistent, difference::text AS difference FROM wallet_reconciliations
           WHERE id = ${String(corrupted.body['reconciliationId'])}`,
      );
      expect(stored).toEqual({ consistent: false, difference: '1.00' });
    } finally {
      await tamperWithWallet(wallet.id, { balance: '-1.00' });
    }

    expect((await reconcile(wallet.id)).body).toMatchObject({ consistent: true, difference: { amount: '0.00' } });
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('reconciliations running alongside concurrent movements never report a false mismatch', async () => {
    const wallet = await openWallet(service.url, '1000.00');
    const mismatches = () => service.metric('wallet_reconciliation_mismatches_total');
    const mismatchesBefore = await mismatches();

    // 30 BETs and 15 reconciliations of the same wallet, interleaved and all in flight together.
    const [bets, reports] = await Promise.all([
      Promise.all(Array.from({ length: 30 }, () => submit(bet(wallet, '1.00')))),
      Promise.all(Array.from({ length: 15 }, () => reconcile(wallet.id))),
    ]);
    expect(bets.every((answer) => answer.status === 200)).toBe(true);
    for (const report of reports) {
      expect(report.status).toBe(200);
      // Balance and ledger come from one snapshot: whatever version it saw, they agree.
      expect(report.body).toMatchObject({ consistent: true, issues: [], difference: { amount: '0.00' } });
      expect(report.body['checkedEntries']).toBe(report.body['walletVersion']);
    }
    expect(await mismatches()).toBe(mismatchesBefore);
    expect(await walletState(wallet.id)).toEqual({ balance: '970.00', version: 31 });
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('ledger cursor pagination stays stable while new entries are appended', async () => {
    const wallet = await openWallet(service.url, '1000.00');
    const placeBets = (count: number) => Promise.all(Array.from({ length: count }, () => submit(bet(wallet, '1.00'))));
    expect((await placeBets(12)).every((response) => response.status === 200)).toBe(true);
    type Page = { items: Array<{ id: string; walletVersion: number }>; nextCursor: string | null; code?: string };
    const page = async (cursor?: string): Promise<JsonResponse<Page>> => {
      const query = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      return requestJson<Page>(service.url, `/wallets/${wallet.id}/ledger?limit=5${query}`);
    };
    const versions = (body: Page) => body.items.map((item) => item.walletVersion);

    const first = (await page()).body;
    expect(versions(first)).toEqual([13, 12, 11, 10, 9]);
    const firstCursor = first.nextCursor ?? '';
    expect(firstCursor.length).toBeGreaterThan(0);

    // Six more entries are appended while the older pages are read.
    const appending = placeBets(6);
    const second = (await page(firstCursor)).body;
    const third = (await page(second.nextCursor ?? '')).body;
    expect((await appending).every((response) => response.status === 200)).toBe(true);

    expect(versions(second)).toEqual([8, 7, 6, 5, 4]);
    expect(versions(third)).toEqual([3, 2, 1]);
    expect(third.nextCursor).toBeNull();
    expect((await page(firstCursor)).body).toEqual(second);
    expect(versions((await page()).body)).toEqual([19, 18, 17, 16, 15]);

    const ledger = await ledgerOf(wallet.id);
    const expectedIds = ledger.filter((entry) => entry.walletVersion <= 13).map((entry) => entry.id).reverse();
    expect([...first.items, ...second.items, ...third.items].map((item) => item.id)).toEqual(expectedIds);
    const invalid = await page('not-a-cursor');
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('INVALID_CURSOR');
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('money stays exact end to end, up to the largest balance numeric(20,2) holds', async () => {
    const rich = await openWallet(service.url, MAX_BALANCE);
    expect(rich.balance).toEqual({ amount: MAX_BALANCE, currency: 'BRL' });
    const debited = await submit(bet(rich, '0.01'));
    expect(debited.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '999999999999999999.98' } });
    const beyond = await submit(operation(rich, 'WIN', '0.02'));
    expect(beyond.status).toBe(422);
    expect(beyond.body).toMatchObject({
      status: 'REJECTED',
      failureCode: 'BALANCE_LIMIT_EXCEEDED',
      balance: { amount: '999999999999999999.98' },
    });
    const credited = await submit(operation(rich, 'WIN', '0.01'));
    expect(credited.body).toMatchObject({ status: 'PROCESSED', balance: { amount: MAX_BALANCE } });
    // Lifetime credits (MAX + 0.01) no longer fit numeric(20,2); they are still added up exactly.
    expect((await reconcile(rich.id)).body).toMatchObject({
      storedBalance: { amount: MAX_BALANCE },
      calculatedBalance: { amount: MAX_BALANCE },
      difference: { amount: '0.00' },
      consistent: true,
      checkedEntries: 3,
    });

    const small = await openWallet(service.url, '0.30');
    for (const amount of ['0.10', '0.20']) expect((await submit(bet(small, amount))).status).toBe(200);
    expect((await getWallet(service.url, small.id)).balance).toEqual({ amount: '0.00', currency: 'BRL' });
    const overdraft = await submit(bet(small, '0.01'));
    expect(overdraft.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' });

    // Anything but a non-negative two-decimal string is refused before reaching the database.
    for (const amount of ['1e2', '10.5', '0.001', '-1.00', ' 1.00', 10]) {
      const win = operation(small, 'WIN', '1.00');
      const response = await submit({ ...win, body: { ...win.body, money: { amount, currency: 'BRL' } } });
      expect({ amount, status: response.status, code: response.body.code }).toEqual({
        amount,
        status: 400,
        code: 'VALIDATION_ERROR',
      });
      expect(await statusOf(win)).toBeUndefined();
    }
    expect(await walletState(small.id)).toEqual({ balance: '0.00', version: 3 });
    await assertLedgerConsistency([rich.id, small.id]);
  }, 60_000);

  test('concurrent reversals of the same BET over HTTP and SQS credit it back exactly once', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const stake = bet(wallet, '40.00');
    expect((await submit(stake)).status).toBe(200);
    const reversals = ['REFUND', 'ROLLBACK', 'REFUND', 'ROLLBACK'].map((kind) =>
      operation(wallet, kind, '40.00', stake),
    );

    // Two over HTTP and two over SQS (separate message groups), all at once.
    const [httpAnswers] = await Promise.all([
      Promise.all(reversals.slice(0, 2).map(submit)),
      Promise.all(
        reversals
          .slice(2)
          .map((reversal) =>
            queues.sendWagerMessage(wagerEnvelope(reversal), { groupId: `reversal-${randomUUID()}` }),
          ),
      ),
    ]);
    for (const answer of httpAnswers) {
      expect(['200:PROCESSED', '422:REJECTED']).toContain(`${answer.status}:${answer.body.status}`);
    }
    let outcomes: Array<string | undefined> = [];
    await waitForCondition(
      async () => {
        outcomes = await Promise.all(reversals.map(statusOf));
        return outcomes.every((outcome) => outcome !== undefined);
      },
      'every reversal to be settled',
      { timeoutMs: 20_000 },
    );

    expect([...outcomes].sort()).toEqual([
      'PROCESSED:',
      'REJECTED:REFERENCE_ALREADY_REVERSED',
      'REJECTED:REFERENCE_ALREADY_REVERSED',
      'REJECTED:REFERENCE_ALREADY_REVERSED',
    ]);
    expect(await ledgerColumns(wallet.id, 'direction', 'balanceAfter')).toEqual([
      ['CREDIT', '100.00'],
      ['DEBIT', '60.00'],
      ['CREDIT', '100.00'],
    ]);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('one idempotency key raced on two wallets: the database keeps a single transaction, the other payload conflicts', async () => {
    const [walletA, walletB] = await Promise.all([
      openWallet(service.url, '100.00'),
      openWallet(service.url, '100.00'),
    ]);
    const onA = bet(walletA, '10.00');
    // Same provider, key and external id, but another wallet: a different payload.
    const onB = { ...onA, body: { ...onA.body, walletId: walletB.id, playerId: walletB.playerId } };
    // The two wallets are locked independently: only the unique constraints arbitrate.
    const answers = await Promise.all(Array.from({ length: 10 }, (_, index) => submit(index % 2 === 0 ? onA : onB)));

    const rows = await transactionsByIdempotencyKey(PROVIDER_ID, onA.idempotencyKey);
    expect(rows).toHaveLength(1);
    const storedId = rows[0]?.id ?? 'missing';
    const winnerIsA = (await ledgerOf(walletA.id)).length === 2;
    const winners = answers.filter((_, index) => (index % 2 === 0) === winnerIsA);
    const losers = answers.filter((_, index) => (index % 2 === 0) !== winnerIsA);
    expect(winners.map((answer) => [answer.status, answer.body.transactionId])).toEqual(
      winners.map(() => [200, storedId]),
    );
    expect(winners.filter((answer) => !answer.body.idempotentReplay)).toHaveLength(1);
    expect(losers.map((answer) => [answer.status, answer.body.code])).toEqual(
      losers.map(() => [409, 'IDEMPOTENCY_KEY_CONFLICT']),
    );
    const balances = [(await walletState(walletA.id))?.balance, (await walletState(walletB.id))?.balance];
    expect(balances.sort()).toEqual(['100.00', '90.00']);
    await assertLedgerConsistency([walletA.id, walletB.id]);
  }, 60_000);

  test('a wallet opened with a zero balance starts its ledger at version 2 and reconciles', async () => {
    const wallet = await openWallet(service.url, '0.00');
    expect(wallet).toMatchObject({ balance: { amount: '0.00', currency: 'BRL' }, version: 1 });
    expect((await reconcile(wallet.id)).body).toMatchObject({ consistent: true, checkedEntries: 0 });

    const refused = await submit(bet(wallet, '1.00'));
    expect(refused.body).toMatchObject({
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
      balance: { amount: '0.00' },
    });
    const win = await submit(operation(wallet, 'WIN', '5.00'));
    expect(win.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '5.00' } });

    expect(await ledgerColumns(wallet.id, 'walletVersion', 'balanceBefore', 'balanceAfter')).toEqual([
      [2, '0.00', '5.00'],
    ]);
    expect((await reconcile(wallet.id)).body).toMatchObject({
      consistent: true,
      checkedEntries: 1,
      walletVersion: 2,
      issues: [],
    });
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);

  test('a player gets one wallet per currency even under concurrent creation; other currencies are refused', async () => {
    const playerId = randomUUID();
    const create = (currency: string) =>
      requestJson<{ id: string; code?: string }>(service.url, '/wallets', {
        method: 'POST',
        body: { playerId, initialBalance: { amount: '10.00', currency } },
      });
    const answers = await Promise.all(Array.from({ length: 5 }, () => create('BRL')));
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(answers.filter((answer) => answer.status === 409).map((answer) => answer.body.code)).toEqual(
      Array.from({ length: 4 }, () => 'WALLET_ALREADY_EXISTS'),
    );
    const brl = answers.find((answer) => answer.status === 201)?.body;
    const usd = await create('USD');
    expect(usd.status).toBe(201);
    const [owned] = await withAdminSql(
      (sql) => sql<{ count: number }[]>`SELECT count(*)::int AS count FROM wallets WHERE player_id = ${playerId}`,
    );
    expect(owned?.count).toBe(2);

    const wallet = { id: brl?.id ?? 'missing', playerId };
    const mismatch = await submit(operation(wallet, 'BET', '1.00', undefined, 'USD'));
    expect(mismatch.status).toBe(422);
    expect(mismatch.body).toMatchObject({ status: 'REJECTED', failureCode: 'CURRENCY_MISMATCH' });
    expect(await walletState(wallet.id)).toEqual({ balance: '10.00', version: 1 });
    await assertLedgerConsistency([wallet.id, usd.body.id]);
  }, 60_000);

  test('readiness checks the real PostgreSQL and SQS', async () => {
    const ready = await requestJson(service.url, '/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({
      status: 'ready',
      checks: { database: { status: 'up' }, broker: { status: 'up' } },
    });
    expect((await requestJson(service.url, '/health/live')).status).toBe(200);
  }, 30_000);

  test('the same operation submitted through HTTP and SQS at the same time has a single effect', async () => {
    const wallet = await openWallet(service.url, '100.00');
    const operations = ['1.00', '2.00', '3.00', '4.00', '5.00'].map((amount) => bet(wallet, amount));
    const envelopes = operations.map((wagerOp) => wagerEnvelope(wagerOp));
    const before = await scrapeMetrics(service.url);

    const [responses] = await Promise.all([
      Promise.all(operations.map(submit)),
      Promise.all(envelopes.map((envelope) => queues.sendWagerMessage(envelope))),
    ]);
    await waitForCondition(
      async () => {
        const consumed = await Promise.all(envelopes.map((envelope) => inboxCount(messageIdOf(envelope))));
        return consumed.every((count) => count === 1);
      },
      'every SQS copy to be consumed',
      { timeoutMs: 20_000 },
    );
    await waitForCondition(
      async () => {
        const depth = await queueDepth(queues.wagerQueue.url);
        return depth.visible + depth.inFlight + depth.delayed === 0;
      },
      'the wager queue to be empty',
      { timeoutMs: 20_000 },
    );

    for (const [index, wagerOp] of operations.entries()) {
      const rows = await transactionsByIdempotencyKey(PROVIDER_ID, wagerOp.idempotencyKey);
      expect(rows.map((row) => row.status)).toEqual(['PROCESSED']);
      expect(responses[index]?.status).toBe(200);
      expect(responses[index]?.body.transactionId).toBe(rows[0]?.id ?? 'missing');
    }
    expect(await ledgerOf(wallet.id)).toHaveLength(1 + operations.length);
    expect(await walletState(wallet.id)).toEqual({ balance: '85.00', version: 6 });
    // Exactly one of the two submissions of each operation was a replay.
    const after = await scrapeMetrics(service.url);
    const replays = (samples: typeof after) =>
      sumSamples(samples, 'wallet_duplicates_detected_total', { layer: 'idempotency' });
    expect(replays(after) - replays(before)).toBe(operations.length);
    await assertLedgerConsistency([wallet.id]);
  }, 60_000);
});
