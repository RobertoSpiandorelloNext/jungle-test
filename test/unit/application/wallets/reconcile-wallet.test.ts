import { beforeEach, describe, expect, test } from 'bun:test';
import { WalletNotFoundError } from '../../../../src/application/errors';
import { WagerTransactionKind } from '../../../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../../../src/domain/wallet/wallet';
import { LedgerDirection, WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry';
import {
  ApplicationHarness,
  brl,
  httpCommand,
  OTHER_PLAYER_ID,
  OTHER_WALLET_ID,
  rejectionOf,
  UNKNOWN_ID,
} from '../../../support/fakes';

let h: ApplicationHarness;
let wallet: Wallet;

beforeEach(async () => {
  h = new ApplicationHarness();
  wallet = await h.openWallet('1000.00');
});

let entrySequence = 0;

/** Ledger row written behind the application's back (as a manual INSERT would). */
function seededEntry(
  direction: LedgerDirection,
  amount: string,
  before: string,
  after: string,
  walletVersion: number,
): WalletLedgerEntry {
  entrySequence += 1;
  const suffix = entrySequence.toString(16).padStart(12, '0');
  return WalletLedgerEntry.rehydrate({
    id: `0192f2b0-0000-7000-8000-${suffix}`,
    walletId: OTHER_WALLET_ID,
    transactionId: `0192f2b1-0000-7000-8000-${suffix}`,
    direction,
    money: brl(amount),
    balanceBefore: brl(before),
    balanceAfter: brl(after),
    walletVersion,
    createdAt: h.clock.now(),
  });
}

/** A second wallet whose stored state and ledger are seeded directly. */
function seedWallet(balance: string, version: number, entries: readonly WalletLedgerEntry[]): void {
  h.db.seedWallet(
    Wallet.rehydrate({
      id: OTHER_WALLET_ID,
      playerId: OTHER_PLAYER_ID,
      currency: 'BRL',
      balance: brl(balance),
      version,
      createdAt: h.clock.now(),
      updatedAt: h.clock.now(),
    }),
  );
  for (const entry of entries) h.db.seedLedgerEntry(entry);
}

describe('ReconcileWalletUseCase', () => {
  test('reports a consistent wallet after balance movements', async () => {
    const submit = h.submitWagerTransaction;
    await submit.execute(httpCommand({ walletId: wallet.id, externalTransactionId: 'bet-1', amount: '25.00' }));
    await submit.execute(
      httpCommand({ walletId: wallet.id, kind: WagerTransactionKind.Win, externalTransactionId: 'win-1', amount: '50.00' }),
    );
    await submit.execute(
      httpCommand({ walletId: wallet.id, kind: WagerTransactionKind.Loss, externalTransactionId: 'loss-1', amount: '0.00' }),
    );
    h.clock.advance(1_000);

    const report = await h.reconcileWallet.execute(wallet.id);

    expect(report.walletId).toBe(wallet.id);
    expect(report.storedBalance.toJSON()).toEqual({ amount: '1025.00', currency: 'BRL' });
    expect(report.calculatedBalance.toJSON()).toEqual({ amount: '1025.00', currency: 'BRL' });
    expect(report.difference.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(report.consistent).toBe(true);
    expect(report.checkedEntries).toBe(3);
    expect(report.walletVersion).toBe(3);
    expect(report.issues).toEqual([]);
    expect(report.checkedAt).toEqual(h.clock.now());
    expect(h.db.reconciliationReports()).toEqual([report]);
    expect(h.metrics.count('reconciliation', { consistent: true })).toBe(1);
    expect(h.logger.find('wallet reconciled')?.fields).toMatchObject({ walletId: wallet.id, reconciliationId: report.id });
  });

  test('reads one REPEATABLE READ snapshot and saves the report in a separate transaction', async () => {
    const runsBefore = h.uow.runs.length;

    await h.reconcileWallet.execute(wallet.id);

    expect(h.uow.runs.slice(runsBefore).map((run) => run.options)).toEqual([
      { isolation: 'repeatable-read', readOnly: true },
      {},
    ]);
  });

  test('a movement committed while it reads is no false divergence: wallet and ledger come from one snapshot', async () => {
    const otherInstance = h.anotherInstance();
    h.uow.intercept('ledger.summarize', async () => {
      // Another instance debits the wallet after this reconciliation read the wallet row.
      await otherInstance.submitWagerTransaction.execute(
        httpCommand({ walletId: wallet.id, externalTransactionId: 'bet-meanwhile', amount: '25.00' }),
      );
    });

    const report = await h.reconcileWallet.execute(wallet.id);

    expect(report.consistent).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.storedBalance.toString()).toBe('1000.00');
    expect(report.checkedEntries).toBe(1);
    expect(h.db.requireWallet(wallet.id).balance.toString()).toBe('975.00');
    expect(h.db.ledgerConsistencyIssues(wallet.id)).toEqual([]);
  });

  test('a wallet opened with zero and without entries is consistent', async () => {
    const empty = await h.openWallet('0.00', { playerId: OTHER_PLAYER_ID });

    const report = await h.reconcileWallet.execute(empty.id);

    expect(report.consistent).toBe(true);
    expect(report.checkedEntries).toBe(0);
    expect(report.calculatedBalance.toString()).toBe('0.00');
  });

  test('flags a stored balance that disagrees with the ledger: logged, counted, persisted and never corrected', async () => {
    h.db.tamperWallet(wallet.id, { balance: brl('990.00') });

    const report = await h.reconcileWallet.execute(wallet.id);

    expect(report.consistent).toBe(false);
    expect(report.storedBalance.toString()).toBe('990.00');
    expect(report.calculatedBalance.toString()).toBe('1000.00');
    expect(report.difference.toString()).toBe('-10.00');
    expect(report.issues).toEqual(['BALANCE_MISMATCH', 'LAST_ENTRY_BALANCE_MISMATCH']);
    expect(h.metrics.count('reconciliation', { consistent: false })).toBe(1);
    const logged = h.logger.find('wallet reconciliation found divergences');
    expect(logged?.level).toBe('error');
    expect(logged?.fields).toMatchObject({ walletId: wallet.id, issues: ['BALANCE_MISMATCH', 'LAST_ENTRY_BALANCE_MISMATCH'] });
    expect(h.db.reconciliationReports()[0]?.consistent).toBe(false);
    expect(h.db.requireWallet(wallet.id).balance.toString()).toBe('990.00');
  });

  test('flags a broken ledger chain', async () => {
    seedWallet('50.00', 3, [
      seededEntry(LedgerDirection.Credit, '100.00', '0.00', '100.00', 1),
      seededEntry(LedgerDirection.Debit, '30.00', '100.00', '70.00', 2),
      seededEntry(LedgerDirection.Debit, '10.00', '60.00', '50.00', 3),
    ]);

    const report = await h.reconcileWallet.execute(OTHER_WALLET_ID);

    expect(report.consistent).toBe(false);
    expect(report.issues).toEqual(['BALANCE_MISMATCH', 'LEDGER_CHAIN_BROKEN']);
    expect(report.calculatedBalance.toString()).toBe('60.00');
  });

  test('flags a gap in the ledger versions', async () => {
    seedWallet('70.00', 3, [
      seededEntry(LedgerDirection.Credit, '100.00', '0.00', '100.00', 1),
      seededEntry(LedgerDirection.Debit, '30.00', '100.00', '70.00', 3),
    ]);

    const report = await h.reconcileWallet.execute(OTHER_WALLET_ID);

    expect(report.issues).toEqual(['LEDGER_VERSION_GAP']);
    expect(report.difference.isZero()).toBe(true);
  });

  test('flags a wallet version that differs from the last ledger entry', async () => {
    h.db.tamperWallet(wallet.id, { version: 5 });

    const report = await h.reconcileWallet.execute(wallet.id);

    expect(report.issues).toEqual(['WALLET_VERSION_MISMATCH']);
    expect(report.walletVersion).toBe(5);
  });

  test('flags a wallet without entries that is not at version 1 with a zero balance', async () => {
    seedWallet('0.00', 2, []);

    const report = await h.reconcileWallet.execute(OTHER_WALLET_ID);

    expect(report.issues).toEqual(['WALLET_VERSION_MISMATCH']);
  });

  test('reports a negative calculated balance exactly, without clamping', async () => {
    // A debit that does not start from zero although nothing was ever credited.
    seedWallet('0.00', 2, [seededEntry(LedgerDirection.Debit, '10.00', '10.00', '0.00', 2)]);

    const report = await h.reconcileWallet.execute(OTHER_WALLET_ID);

    expect(report.calculatedBalance.toString()).toBe('-10.00');
    expect(report.difference.toString()).toBe('10.00');
    expect(report.issues).toEqual(['BALANCE_MISMATCH', 'LEDGER_CHAIN_BROKEN']);
  });

  test('flags a first entry that skips versions', async () => {
    seedWallet('100.00', 3, [seededEntry(LedgerDirection.Credit, '100.00', '0.00', '100.00', 3)]);

    const report = await h.reconcileWallet.execute(OTHER_WALLET_ID);

    expect(report.issues).toEqual(['LEDGER_VERSION_GAP']);
  });

  test('fails with WalletNotFoundError for an unknown wallet and records nothing', async () => {
    const error = await rejectionOf(h.reconcileWallet.execute(UNKNOWN_ID), WalletNotFoundError);

    expect(error.walletId).toBe(UNKNOWN_ID);
    expect(h.db.reconciliationReports()).toEqual([]);
    expect(h.metrics.count('reconciliation')).toBe(0);
  });
});
