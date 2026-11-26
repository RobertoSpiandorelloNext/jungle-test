import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type TransactionSQL } from 'bun';
import { NOOP_LOGGER } from '../../../src/application/ports/logger';
import { NOOP_METRICS } from '../../../src/application/ports/metrics';
import { ReconcileWalletUseCase } from '../../../src/application/wallets/reconcile-wallet';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import {
  INTERNAL_PROVIDER_ID,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../src/domain/wagering/wager-transaction';
import { LedgerDirection } from '../../../src/domain/wallet/wallet-ledger-entry';
import { MikroOrmReconciliationRepository } from '../../../src/infrastructure/persistence/repositories/mikro-orm-reconciliation-repository';
import { assertLedgerConsistency, fixtureHash, withAdminSql } from '../../support/database';
import { createPersistenceFixture, type PersistenceFixture } from './fixtures';

let fixture: PersistenceFixture;
let reconcile: ReconcileWalletUseCase;
const consistentWallets: string[] = [];
const corruptedWallets: string[] = [];

beforeAll(async () => {
  fixture = await createPersistenceFixture('repository-tests');
  reconcile = new ReconcileWalletUseCase(fixture.uow, fixture.clock, fixture.ids, NOOP_METRICS, NOOP_LOGGER);
}, 60_000);

afterAll(async () => {
  await assertLedgerConsistency(consistentWallets);
  // Deliberately corrupted wallets are removed (as superuser, bypassing the guards) to keep the shared database consistent.
  for (const walletId of corruptedWallets) {
    await asSuperuserWithoutTriggers(async (tx) => {
      await tx`DELETE FROM wallet_reconciliations WHERE wallet_id = ${walletId}`;
      await tx`DELETE FROM wallet_ledger_entries WHERE wallet_id = ${walletId}`;
      await tx`DELETE FROM outbox_messages WHERE partition_key = ${walletId}`;
      await tx`DELETE FROM wager_transactions WHERE wallet_id = ${walletId}`;
      await tx`DELETE FROM wallets WHERE id = ${walletId}`;
    });
  }
  await fixture.close();
}, 60_000);

async function openWallet(initialBalance = '100.00', options: { corrupted?: boolean } = {}) {
  const wallet = await fixture.openWallet(initialBalance);
  (options.corrupted === true ? corruptedWallets : consistentWallets).push(wallet.id);
  return wallet;
}

/** `session_replication_role = replica` disables every trigger (including FKs) for this transaction only. */
function asSuperuserWithoutTriggers(statements: (tx: TransactionSQL) => Promise<void>): Promise<void> {
  return withAdminSql((sql) =>
    sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await statements(tx);
    }),
  );
}

const readOnly = { readOnly: true } as const;

describe('mapping', () => {
  test('wallets, opening transactions and ledger entries round-trip without loss', async () => {
    const wallet = await openWallet('250.75');
    const state = await fixture.uow.run(async (scope) => {
      const loaded = await scope.wallets.findById(wallet.id);
      const opening = await scope.transactions.findByExternalId(INTERNAL_PROVIDER_ID, `opening:${wallet.id}`);
      const entry = opening === null ? null : await scope.ledger.findByTransactionId(opening.id);
      return { loaded, opening, entry };
    }, readOnly);

    expect(state.loaded?.toState()).toEqual(wallet.toState());
    expect(state.opening?.toState()).toMatchObject({
      kind: WagerTransactionKind.Opening,
      status: 'PROCESSED',
      walletId: wallet.id,
      playerId: wallet.playerId,
      referenceAttempts: 0,
      failureCode: undefined,
      nextReferenceAttemptAt: undefined,
    });
    expect(state.opening?.money.toString()).toBe('250.75');
    expect(state.opening?.resultBalance?.toString()).toBe('250.75');
    expect(state.opening?.processedAt).toBeInstanceOf(Date);
    expect(state.entry).toMatchObject({ direction: LedgerDirection.Credit, walletVersion: 1, walletId: wallet.id });
    expect([state.entry?.balanceBefore.toString(), state.entry?.balanceAfter.toString()]).toEqual(['0.00', '250.75']);
    expect(state.entry?.isBalanced()).toBe(true);
  });

  test('a transaction keeps every optional field through its state changes', async () => {
    const wallet = await openWallet('10.00');
    const tx = fixture.newTransaction(wallet, {
      kind: WagerTransactionKind.Rollback,
      amount: '3.00',
      reference: `bet-${fixture.ids.next()}`,
    });
    const createdAt = tx.createdAt;
    tx.markPendingReference(new Date(createdAt.getTime() + 3_600_000), wallet.balance, createdAt);
    await fixture.uow.run((scope) => scope.transactions.insert(tx));
    const load = () => fixture.uow.run((scope) => scope.transactions.findById(tx.id), readOnly);
    expect((await load())?.toState()).toEqual(tx.toState());

    tx.registerReferenceAttempt(new Date(createdAt.getTime() + 1_000), new Date(createdAt.getTime() + 7_200_000));
    await fixture.uow.run((scope) => scope.transactions.update(tx));
    expect((await load())?.toState()).toEqual(tx.toState());

    tx.reject(FailureCode.ReferenceNotFound, new Date(createdAt.getTime() + 2_000), wallet.balance);
    await fixture.uow.run((scope) => scope.transactions.update(tx));
    const rejected = await load();
    expect(rejected?.toState()).toEqual(tx.toState());
    expect(rejected).toMatchObject({ status: 'REJECTED', failureCode: FailureCode.ReferenceNotFound, referenceAttempts: 1 });

    const byKey = await fixture.uow.run(
      (scope) => scope.transactions.findByIdempotencyKey(fixture.providerId, tx.idempotencyKey, { forUpdate: true }),
    );
    expect(byKey?.id).toBe(tx.id);
  });

  test('LOSS keeps a zero amount and does not touch the ledger', async () => {
    const wallet = await openWallet('20.00');
    const loss = await fixture.apply(wallet.id, { kind: WagerTransactionKind.Loss, amount: '0.00' });
    const state = await fixture.uow.run(async (scope) => ({
      tx: await scope.transactions.findById(loss.id),
      entry: await scope.ledger.findByTransactionId(loss.id),
      wallet: await scope.wallets.findById(wallet.id),
    }), readOnly);
    expect(state.tx?.money.toString()).toBe('0.00');
    expect(state.tx?.status).toBe(WagerTransactionStatus.Processed);
    expect(state.entry).toBeNull();
    expect(state.wallet?.version).toBe(1);
  });

  test('lookups with malformed ids find nothing instead of failing', async () => {
    const result = await fixture.uow.run(async (scope) => ({
      wallet: await scope.wallets.findById('not-a-uuid'),
      locked: await scope.wallets.lockById('not-a-uuid'),
      tx: await scope.transactions.findById('42'),
      entry: await scope.ledger.findByTransactionId(''),
      entries: await scope.ledger.listByWallet('nope', { limit: 10 }),
      reversed: await scope.transactions.hasProcessedReversal('nope'),
    }));
    expect(result).toEqual({ wallet: null, locked: null, tx: null, entry: null, entries: [], reversed: false });
  });
});

describe('queries', () => {
  test('listByWallet pages the ledger newest first', async () => {
    const wallet = await openWallet('100.00');
    for (const amount of ['1.00', '2.00', '3.00']) {
      await fixture.apply(wallet.id, { kind: WagerTransactionKind.Win, amount });
    }
    const page = (beforeVersion: number | undefined) =>
      fixture.uow.run(
        async (scope) =>
          (await scope.ledger.listByWallet(wallet.id, { beforeVersion, limit: 2 })).map((entry) => entry.walletVersion),
        readOnly,
      );
    expect(await page(undefined)).toEqual([4, 3]);
    expect(await page(3)).toEqual([2, 1]);
    expect(await page(1)).toEqual([]);
  });

  test('hasProcessedReversal only counts PROCESSED reversals of that reference', async () => {
    const wallet = await openWallet('100.00');
    const bet = await fixture.apply(wallet.id, { kind: WagerTransactionKind.Bet, amount: '10.00' });
    const other = await fixture.apply(wallet.id, { kind: WagerTransactionKind.Bet, amount: '10.00' });
    const reversed = () => fixture.uow.run((scope) => scope.transactions.hasProcessedReversal(bet.id), readOnly);
    expect(await reversed()).toBe(false);

    const refund = await fixture.apply(wallet.id, {
      kind: WagerTransactionKind.Refund,
      amount: '10.00',
      reference: bet.externalTransactionId,
    });
    expect(refund.status).toBe(WagerTransactionStatus.Processed);
    expect(refund.referenceTransactionId).toBe(bet.id);
    expect(await reversed()).toBe(true);
    expect(await fixture.uow.run((scope) => scope.transactions.hasProcessedReversal(other.id), readOnly)).toBe(false);
  });

  test('wakeDependents makes waiting transactions due; countPendingReferences sees them', async () => {
    const wallet = await openWallet('100.00');
    const betExternalId = `bet-${fixture.ids.next()}`;
    const refund = await fixture.apply(wallet.id, {
      kind: WagerTransactionKind.Refund,
      amount: '10.00',
      reference: betExternalId,
    });
    expect(refund.status).toBe(WagerTransactionStatus.PendingReference);
    expect(await fixture.uow.run((scope) => scope.transactions.countPendingReferences(), readOnly)).toBeGreaterThan(0);

    const wakeAt = new Date(refund.createdAt.getTime());
    const wake = () => fixture.uow.run((scope) => scope.transactions.wakeDependents(fixture.providerId, betExternalId, wakeAt));
    expect(await wake()).toBe(1);
    expect(await wake()).toBe(0);
    const reloaded = await fixture.uow.run((scope) => scope.transactions.findById(refund.id), readOnly);
    expect(reloaded?.nextReferenceAttemptAt?.getTime()).toBe(wakeAt.getTime());

    await fixture.uow.run(async (scope) => {
      const pending = await scope.transactions.findById(refund.id, { forUpdate: true });
      if (pending === null) throw new Error('refund not found');
      pending.reject(FailureCode.ReferenceNotFound, new Date(), pending.resultBalance);
      await scope.transactions.update(pending);
    });
  });
});

describe('ledger summary and reconciliation', () => {
  test('summarize rebuilds the balance with exact sums and an intact chain', async () => {
    const wallet = await openWallet('100.00');
    await fixture.apply(wallet.id, { kind: WagerTransactionKind.Bet, amount: '30.10' });
    await fixture.apply(wallet.id, { kind: WagerTransactionKind.Win, amount: '50.05' });
    const summary = await fixture.uow.run((scope) => scope.ledger.summarize(wallet.id), {
      isolation: 'repeatable-read',
      readOnly: true,
    });
    expect(summary).toEqual({
      entries: 3,
      totalCredits: '150.05',
      totalDebits: '30.10',
      lastVersion: 3,
      lastBalanceAfter: '119.95',
      chainBreaks: 0,
      versionGaps: 0,
    });
    const report = await reconcile.execute(wallet.id);
    expect(report).toMatchObject({ consistent: true, checkedEntries: 3, walletVersion: 3, issues: [] });
    expect(report.difference.toString()).toBe('0.00');
  });

  test('a wallet opened with zero starts its ledger at version 2', async () => {
    const wallet = await openWallet('0.00');
    const summarize = () => fixture.uow.run((scope) => scope.ledger.summarize(wallet.id), readOnly);
    expect(await summarize()).toEqual({
      entries: 0,
      totalCredits: '0.00',
      totalDebits: '0.00',
      lastVersion: null,
      lastBalanceAfter: null,
      chainBreaks: 0,
      versionGaps: 0,
    });
    await fixture.apply(wallet.id, { kind: WagerTransactionKind.Win, amount: '10.00' });
    expect(await summarize()).toMatchObject({ entries: 1, totalCredits: '10.00', lastVersion: 2, chainBreaks: 0, versionGaps: 0 });
  });

  test('summarize exposes chain breaks and version gaps; reconciliation reports them and fixes nothing', async () => {
    const wallet = await openWallet('100.00', { corrupted: true });
    const transactionId = fixture.ids.next();
    await asSuperuserWithoutTriggers(async (tx) => {
      await tx`
        INSERT INTO wager_transactions (
          id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id,
          game_id, kind, amount, currency, status, created_at, updated_at, processed_at)
        VALUES (${transactionId}, ${fixture.providerId}, ${`win-${transactionId}`}, ${`key-${transactionId}`},
          ${fixtureHash(transactionId)}, ${wallet.id}, ${wallet.playerId}, 'round-1', 'game-1', 'WIN', 10.00, 'BRL',
          'PROCESSED', now(), now(), now())`;
      // Version 2 is missing and the entry does not start where version 1 ended (100.00).
      await tx`
        INSERT INTO wallet_ledger_entries (
          id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, wallet_version, created_at)
        VALUES (${fixture.ids.next()}, ${wallet.id}, ${transactionId}, 'CREDIT', 10.00, 'BRL', 105.00, 115.00, 3, now())`;
      await tx`UPDATE wallets SET balance = 115.00, version = 3 WHERE id = ${wallet.id}`;
    });

    const summary = await fixture.uow.run((scope) => scope.ledger.summarize(wallet.id), readOnly);
    expect(summary).toEqual({
      entries: 2,
      totalCredits: '110.00',
      totalDebits: '0.00',
      lastVersion: 3,
      lastBalanceAfter: '115.00',
      chainBreaks: 1,
      versionGaps: 1,
    });

    const report = await reconcile.execute(wallet.id);
    expect(report.consistent).toBe(false);
    expect([...report.issues]).toEqual(['BALANCE_MISMATCH', 'LEDGER_CHAIN_BROKEN', 'LEDGER_VERSION_GAP']);
    expect(report.storedBalance.toString()).toBe('115.00');
    expect(report.calculatedBalance.toString()).toBe('110.00');
    expect(report.difference.toString()).toBe('5.00');

    const persisted = await new MikroOrmReconciliationRepository(fixture.orm.em.fork()).findById(report.id);
    expect(persisted).toEqual({ ...report, issues: [...report.issues] });
    const untouched = await fixture.uow.run((scope) => scope.wallets.findById(wallet.id), readOnly);
    expect({ balance: untouched?.balance.toString(), version: untouched?.version }).toEqual({ balance: '115.00', version: 3 });
  });

  test('a negative difference is persisted and read back exactly', async () => {
    const wallet = await openWallet('100.00', { corrupted: true });
    await asSuperuserWithoutTriggers(async (tx) => {
      await tx`UPDATE wallets SET balance = 90.00 WHERE id = ${wallet.id}`;
    });

    const report = await reconcile.execute(wallet.id);
    expect(report.consistent).toBe(false);
    expect([...report.issues]).toEqual(['BALANCE_MISMATCH', 'LAST_ENTRY_BALANCE_MISMATCH']);
    expect(report.difference.toString()).toBe('-10.00');

    const [row] = await withAdminSql(
      (sql) => sql<{ difference: string; calculated: string; issues: string[] }[]>`
        SELECT difference::text AS difference, calculated_balance::text AS calculated, issues
          FROM wallet_reconciliations WHERE id = ${report.id}`,
    );
    expect(row).toEqual({ difference: '-10.00', calculated: '100.00', issues: ['BALANCE_MISMATCH', 'LAST_ENTRY_BALANCE_MISMATCH'] });
    const persisted = await new MikroOrmReconciliationRepository(fixture.orm.em.fork()).findById(report.id);
    expect(persisted?.difference.isNegative()).toBe(true);
    expect(persisted?.difference.equals(report.difference)).toBe(true);
  });
});
