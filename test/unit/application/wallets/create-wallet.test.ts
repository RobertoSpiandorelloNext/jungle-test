import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { WalletAlreadyExistsError } from '../../../../src/application/errors';
import { openingPayloadHash } from '../../../../src/application/wagering/payload-hash';
import {
  INTERNAL_PROVIDER_ID,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../../src/domain/wagering/wager-transaction';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry';
import { ApplicationHarness, brl, OTHER_PLAYER_ID, PLAYER_ID, rejectionOf, usd } from '../../../support/fakes';

let h: ApplicationHarness;

beforeEach(() => {
  h = new ApplicationHarness();
});

// The final invariant of every test: each wallet balance equals the balance rebuilt from its ledger.
afterEach(() => {
  expect(h.db.ledgerIssuesByWallet()).toEqual({});
});

describe('CreateWalletUseCase', () => {
  test('books a positive initial balance as an OPENING transaction with its CREDIT entry, in one transaction', async () => {
    const wallet = await h.createWallet.execute({
      playerId: PLAYER_ID,
      initialBalance: brl('1000.00'),
      correlationId: 'corr-create',
    });

    expect(wallet.playerId).toBe(PLAYER_ID);
    expect(wallet.currency).toBe('BRL');
    expect(wallet.balance.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(wallet.version).toBe(1);
    expect(h.db.requireWallet(wallet.id).toState()).toEqual(wallet.toState());

    const opening = h.db.requireTransaction(INTERNAL_PROVIDER_ID, `opening:${wallet.id}`);
    expect(opening.kind).toBe(WagerTransactionKind.Opening);
    expect(opening.status).toBe(WagerTransactionStatus.Processed);
    expect(opening.money.toString()).toBe('1000.00');
    expect(opening.resultBalance?.toString()).toBe('1000.00');
    expect(opening.processedAt).toEqual(h.clock.now());
    expect(opening.correlationId).toBe('corr-create');
    expect(opening.payloadHash).toBe(openingPayloadHash(wallet.id, PLAYER_ID, { amount: '1000.00', currency: 'BRL' }));

    const entries = h.db.ledgerEntries(wallet.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.transactionId).toBe(opening.id);
    expect(entries[0]?.direction).toBe(LedgerDirection.Credit);
    expect(entries[0]?.balanceBefore.toString()).toBe('0.00');
    expect(entries[0]?.balanceAfter.toString()).toBe('1000.00');
    expect(entries[0]?.walletVersion).toBe(1);

    expect(h.uow.runs.map((run) => run.outcome)).toEqual(['committed']);
    expect(h.db.ledgerConsistencyIssues(wallet.id)).toEqual([]);
  });

  test('emits WalletOpened, WagerTransactionProcessed and WalletBalanceChanged with the command correlation id', async () => {
    const wallet = await h.createWallet.execute({
      playerId: PLAYER_ID,
      initialBalance: brl('1000.00'),
      correlationId: 'corr-create',
    });

    const events = h.db.events();
    expect(events.map((event) => event.eventType)).toEqual([
      'WalletOpened',
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    expect(events.every((event) => event.partitionKey === wallet.id)).toBe(true);
    expect(events.every((event) => event.envelope['correlationId'] === 'corr-create')).toBe(true);
    expect(events.every((event) => !('causationId' in event.envelope))).toBe(true);
    expect(events[0]?.data).toEqual({
      walletId: wallet.id,
      playerId: PLAYER_ID,
      currency: 'BRL',
      initialBalance: { amount: '1000.00', currency: 'BRL' },
      walletVersion: 1,
      openedAt: h.clock.now().toISOString(),
    });
    expect(events[2]?.data).toMatchObject({ direction: 'CREDIT', walletVersion: 1, balanceAfter: { amount: '1000.00' } });
  });

  test('opens a wallet with a zero balance without OPENING transaction or ledger entry', async () => {
    const wallet = await h.createWallet.execute({ playerId: PLAYER_ID, initialBalance: brl('0.00'), correlationId: 'c' });

    expect(wallet.balance.toString()).toBe('0.00');
    expect(wallet.version).toBe(1);
    expect(h.db.allTransactions()).toHaveLength(0);
    expect(h.db.ledgerEntries(wallet.id)).toHaveLength(0);
    expect(h.db.outboxEventTypes()).toEqual(['WalletOpened']);
    expect(h.db.ledgerConsistencyIssues(wallet.id)).toEqual([]);
  });

  test('rejects a second wallet for the same player and currency as a conflict, persisting nothing', async () => {
    await h.createWallet.execute({ playerId: PLAYER_ID, initialBalance: brl('10.00'), correlationId: 'c1' });

    const error = await rejectionOf(
      h.createWallet.execute({ playerId: PLAYER_ID, initialBalance: brl('20.00'), correlationId: 'c2' }),
      WalletAlreadyExistsError,
    );

    expect(error.code).toBe('WALLET_ALREADY_EXISTS');
    expect(error.retryable).toBe(false);
    expect(error.playerId).toBe(PLAYER_ID);
    expect(error.currency).toBe('BRL');
    expect(h.db.allTransactions()).toHaveLength(1);
    expect(h.db.outboxMessages()).toHaveLength(3);
    expect(h.uow.lastRun?.outcome).toBe('rolled-back');
  });

  test('lets a player hold one wallet per currency', async () => {
    const brlWallet = await h.createWallet.execute({ playerId: PLAYER_ID, initialBalance: brl('10.00'), correlationId: 'c1' });
    const usdWallet = await h.createWallet.execute({ playerId: PLAYER_ID, initialBalance: usd('5.00'), correlationId: 'c2' });
    const otherPlayer = await h.createWallet.execute({
      playerId: OTHER_PLAYER_ID,
      initialBalance: brl('1.00'),
      correlationId: 'c3',
    });

    expect(new Set([brlWallet.id, usdWallet.id, otherPlayer.id]).size).toBe(3);
    expect(usdWallet.currency).toBe('USD');
    expect(h.db.ledgerConsistencyIssues(usdWallet.id)).toEqual([]);
  });

  test('a freshly opened wallet reconciles as consistent', async () => {
    const wallet = await h.createWallet.execute({ playerId: PLAYER_ID, initialBalance: brl('1000.00'), correlationId: 'c' });

    const report = await h.reconcileWallet.execute(wallet.id);

    expect(report.consistent).toBe(true);
    expect(report.checkedEntries).toBe(1);
  });

  test('logs the opening with the wallet id only', async () => {
    const wallet = await h.createWallet.execute({ playerId: PLAYER_ID, initialBalance: brl('1000.00'), correlationId: 'c' });

    expect(h.logger.records).toEqual([{ level: 'info', message: 'wallet opened', fields: { walletId: wallet.id } }]);
  });
});
