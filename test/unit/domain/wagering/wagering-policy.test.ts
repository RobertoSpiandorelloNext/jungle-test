import { describe, expect, test } from 'bun:test';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import {
  type CreateWagerTransactionProps,
  WagerTransaction,
  WagerTransactionKind,
} from '../../../../src/domain/wagering/wager-transaction';
import {
  evaluateWagerTransaction,
  type ReferenceLookup,
  type WageringDecision,
} from '../../../../src/domain/wagering/wagering-policy';
import { type Wallet } from '../../../../src/domain/wallet/wallet';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry';
import {
  aWagerTransaction,
  aWallet,
  brl,
  instant,
  OTHER_PLAYER_ID,
  OTHER_WALLET_ID,
  SAMPLE_PAYLOAD_HASH,
  usd,
  WALLET_ID,
  PLAYER_ID,
} from '../../../support/fakes';

const { Bet, Win, Loss, Refund, Rollback } = WagerTransactionKind;
const NOW = instant('2026-07-29T15:00:00.000Z');
const MAX_AMOUNT = '999999999999999999.99';

let sequence = 0;
function nextId(): string {
  sequence += 1;
  return `0192f298-0000-7000-8000-${sequence.toString(16).padStart(12, '0')}`;
}

function walletWith(balance: string): Wallet {
  return aWallet({ balance: brl(balance) });
}

function make(kind: WagerTransactionKind, overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  const id = nextId();
  return aWagerTransaction({ id, kind, externalTransactionId: `${kind.toLowerCase()}-${id.slice(-6)}`, ...overrides });
}

/** A referencing transaction pointing at `reference` (same wallet, player, round and amount by default). */
function against(
  kind: WagerTransactionKind,
  reference: WagerTransaction,
  overrides: Partial<CreateWagerTransactionProps> = {},
): WagerTransaction {
  return make(kind, { referenceExternalTransactionId: reference.externalTransactionId, money: reference.money, ...overrides });
}

function settled(tx: WagerTransaction, balance = '100.00'): WagerTransaction {
  tx.markProcessed(tx.requiresReference() ? nextId() : undefined, NOW, brl(balance));
  return tx;
}

function found(transaction: WagerTransaction, alreadyReversed = false): ReferenceLookup {
  return { found: true, transaction, alreadyReversed };
}

function apply(direction: LedgerDirection, reference?: WagerTransaction): WageringDecision {
  return reference === undefined
    ? { type: 'apply', direction }
    : { type: 'apply', direction, referenceTransactionId: reference.id };
}

function reject(code: FailureCode): WageringDecision {
  return { type: 'reject', code };
}

describe('evaluateWagerTransaction', () => {
  describe('ownership', () => {
    test('rejects a wallet that belongs to another player', () => {
      const tx = make(Bet, { playerId: OTHER_PLAYER_ID });

      expect(evaluateWagerTransaction(tx, walletWith('100.00'))).toStrictEqual(reject(FailureCode.PlayerWalletMismatch));
    });

    test('rejects a currency conflict between the operation and the wallet', () => {
      const tx = make(Bet, { money: usd('10.00') });

      expect(evaluateWagerTransaction(tx, walletWith('100.00'))).toStrictEqual(reject(FailureCode.CurrencyMismatch));
    });

    test('checks the player before the currency', () => {
      const tx = make(Win, { playerId: OTHER_PLAYER_ID, money: usd('10.00') });

      expect(evaluateWagerTransaction(tx, walletWith('100.00'))).toStrictEqual(reject(FailureCode.PlayerWalletMismatch));
    });

    test('checks ownership before waiting for a missing reference', () => {
      const tx = make(Refund, { referenceExternalTransactionId: 'bet-missing', money: usd('10.00') });

      expect(evaluateWagerTransaction(tx, walletWith('100.00'), { found: false })).toStrictEqual(
        reject(FailureCode.CurrencyMismatch),
      );
    });
  });

  describe('BET', () => {
    test('debits when the balance covers the stake', () => {
      expect(evaluateWagerTransaction(make(Bet, { money: brl('25.00') }), walletWith('100.00'))).toStrictEqual(
        apply(LedgerDirection.Debit),
      );
    });

    test('may stake the whole balance', () => {
      expect(evaluateWagerTransaction(make(Bet, { money: brl('100.00') }), walletWith('100.00'))).toStrictEqual(
        apply(LedgerDirection.Debit),
      );
    });

    test('rejects a bet without funds with INSUFFICIENT_FUNDS', () => {
      expect(evaluateWagerTransaction(make(Bet, { money: brl('100.01') }), walletWith('100.00'))).toStrictEqual(
        reject(FailureCode.InsufficientFunds),
      );
    });
  });

  describe('WIN', () => {
    test('credits a payout without a reference', () => {
      expect(evaluateWagerTransaction(make(Win), walletWith('0.00'))).toStrictEqual(apply(LedgerDirection.Credit));
    });

    test('credits a payout that references the processed BET of the same round', () => {
      const betTx = settled(make(Bet));
      const win = against(Win, betTx, { money: brl('300.00') });

      expect(evaluateWagerTransaction(win, walletWith('0.00'), found(betTx))).toStrictEqual(
        apply(LedgerDirection.Credit, betTx),
      );
    });

    test('rejects a credit beyond the supported balance with BALANCE_LIMIT_EXCEEDED', () => {
      expect(evaluateWagerTransaction(make(Win, { money: brl('0.01') }), walletWith(MAX_AMOUNT))).toStrictEqual(
        reject(FailureCode.BalanceLimitExceeded),
      );
    });

    test('rejects a payout on a BET that was already refunded or rolled back (cancelled round)', () => {
      const betTx = settled(make(Bet));
      const win = against(Win, betTx, { money: brl('300.00') });

      expect(evaluateWagerTransaction(win, walletWith('100.00'), found(betTx, true))).toStrictEqual(
        reject(FailureCode.ReferenceAlreadyReversed),
      );
    });
  });

  describe('LOSS', () => {
    test('records the outcome without moving the balance', () => {
      expect(evaluateWagerTransaction(make(Loss, { money: brl('0.00') }), walletWith('100.00'))).toStrictEqual({
        type: 'record',
      });
    });

    test('records with the resolved BET reference', () => {
      const betTx = settled(make(Bet));
      const loss = against(Loss, betTx, { money: brl('0.00') });

      expect(evaluateWagerTransaction(loss, walletWith('75.00'), found(betTx))).toStrictEqual({
        type: 'record',
        referenceTransactionId: betTx.id,
      });
    });

    test('rejects settling a BET that was already refunded or rolled back', () => {
      const betTx = settled(make(Bet));
      const loss = against(Loss, betTx, { money: brl('0.00') });

      expect(evaluateWagerTransaction(loss, walletWith('75.00'), found(betTx, true))).toStrictEqual(
        reject(FailureCode.ReferenceAlreadyReversed),
      );
    });

    test('never checks funds, because it moves nothing', () => {
      expect(evaluateWagerTransaction(make(Loss, { money: brl('50.00') }), walletWith('0.00'))).toStrictEqual({
        type: 'record',
      });
    });
  });

  describe('REFUND', () => {
    test('credits back the stake of a processed BET', () => {
      const betTx = settled(make(Bet));

      expect(evaluateWagerTransaction(against(Refund, betTx), walletWith('75.00'), found(betTx))).toStrictEqual(
        apply(LedgerDirection.Credit, betTx),
      );
    });

    test('rejects a partial refund with REFERENCE_AMOUNT_MISMATCH', () => {
      const betTx = settled(make(Bet, { money: brl('25.00') }));
      const refund = against(Refund, betTx, { money: brl('10.00') });

      expect(evaluateWagerTransaction(refund, walletWith('75.00'), found(betTx))).toStrictEqual(
        reject(FailureCode.ReferenceAmountMismatch),
      );
    });

    test('rejects a second reversal of the same BET with REFERENCE_ALREADY_REVERSED', () => {
      const betTx = settled(make(Bet));

      expect(evaluateWagerTransaction(against(Refund, betTx), walletWith('100.00'), found(betTx, true))).toStrictEqual(
        reject(FailureCode.ReferenceAlreadyReversed),
      );
    });

    test('rejects a refund that would exceed the supported balance', () => {
      const betTx = settled(make(Bet, { money: brl('0.01') }));

      expect(evaluateWagerTransaction(against(Refund, betTx), walletWith(MAX_AMOUNT), found(betTx))).toStrictEqual(
        reject(FailureCode.BalanceLimitExceeded),
      );
    });
  });

  describe('ROLLBACK', () => {
    test('of a BET credits the stake back', () => {
      const betTx = settled(make(Bet));

      expect(evaluateWagerTransaction(against(Rollback, betTx), walletWith('75.00'), found(betTx))).toStrictEqual(
        apply(LedgerDirection.Credit, betTx),
      );
    });

    test('of a WIN debits the payout', () => {
      const win = settled(make(Win, { money: brl('40.00') }));

      expect(evaluateWagerTransaction(against(Rollback, win), walletWith('40.00'), found(win))).toStrictEqual(
        apply(LedgerDirection.Debit, win),
      );
    });

    test('of a REFUND debits the refunded stake', () => {
      const refund = settled(make(Refund, { referenceExternalTransactionId: 'bet-0', money: brl('25.00') }));

      expect(evaluateWagerTransaction(against(Rollback, refund), walletWith('30.00'), found(refund))).toStrictEqual(
        apply(LedgerDirection.Debit, refund),
      );
    });

    test.each([
      ['WIN', () => settled(make(Win, { money: brl('40.00') }))],
      ['REFUND', () => settled(make(Refund, { referenceExternalTransactionId: 'bet-0', money: brl('40.00') }))],
    ])(
      'of a %s rejects a reversal that would make the balance negative with REVERSAL_INSUFFICIENT_FUNDS',
      (_kind, reference) => {
        const referenced = reference();

        expect(
          evaluateWagerTransaction(against(Rollback, referenced), walletWith('39.99'), found(referenced)),
        ).toStrictEqual(reject(FailureCode.ReversalInsufficientFunds));
      },
    );

    test('distinguishes a reversal without funds from a bet without funds', () => {
      const win = settled(make(Win, { money: brl('40.00') }));
      const wallet = walletWith('10.00');

      const reversal = evaluateWagerTransaction(against(Rollback, win), wallet, found(win));
      const betDecision = evaluateWagerTransaction(make(Bet, { money: brl('40.00') }), wallet);

      expect(reversal).toStrictEqual(reject(FailureCode.ReversalInsufficientFunds));
      expect(betDecision).toStrictEqual(reject(FailureCode.InsufficientFunds));
      expect(FailureCode.ReversalInsufficientFunds).not.toBe(FailureCode.InsufficientFunds);
    });

    test('a BET already refunded cannot be rolled back (at most one reversal in total)', () => {
      const betTx = settled(make(Bet));

      expect(evaluateWagerTransaction(against(Rollback, betTx), walletWith('100.00'), found(betTx, true))).toStrictEqual(
        reject(FailureCode.ReferenceAlreadyReversed),
      );
    });

    test('rejects a partial rollback with REFERENCE_AMOUNT_MISMATCH', () => {
      const win = settled(make(Win, { money: brl('40.00') }));

      expect(
        evaluateWagerTransaction(against(Rollback, win, { money: brl('39.99') }), walletWith('100.00'), found(win)),
      ).toStrictEqual(reject(FailureCode.ReferenceAmountMismatch));
    });
  });

  describe('reference resolution', () => {
    test.each([
      ['no lookup was made', undefined],
      ['the lookup found nothing', { found: false } as const],
    ])('awaits a missing reference when %s', (_label, lookup) => {
      const refund = make(Refund, { referenceExternalTransactionId: 'bet-not-arrived' });

      expect(evaluateWagerTransaction(refund, walletWith('100.00'), lookup)).toStrictEqual({
        type: 'await-reference',
        reason: 'missing',
      });
    });

    test('awaits a WIN reference that has not arrived yet', () => {
      const win = make(Win, { referenceExternalTransactionId: 'bet-not-arrived' });

      expect(evaluateWagerTransaction(win, walletWith('100.00'), { found: false })).toStrictEqual({
        type: 'await-reference',
        reason: 'missing',
      });
    });

    test('awaits a reference that is still PENDING', () => {
      const betTx = make(Bet);

      expect(evaluateWagerTransaction(against(Refund, betTx), walletWith('100.00'), found(betTx))).toStrictEqual({
        type: 'await-reference',
        reason: 'unsettled',
      });
    });

    test('awaits a reference that is itself waiting for its own reference', () => {
      const refund = make(Refund, { referenceExternalTransactionId: 'bet-not-arrived' });
      refund.markPendingReference(NOW, brl('100.00'), NOW);

      expect(evaluateWagerTransaction(against(Rollback, refund), walletWith('100.00'), found(refund))).toStrictEqual({
        type: 'await-reference',
        reason: 'unsettled',
      });
    });

    test.each([
      ['REJECTED', (tx: WagerTransaction) => tx.reject(FailureCode.InsufficientFunds, NOW, brl('0.00'))],
      ['FAILED', (tx: WagerTransaction) => tx.fail(FailureCode.ProcessingFailed, NOW)],
    ])('rejects with REFERENCE_NOT_PROCESSED when the reference is %s', (_status, settle) => {
      const betTx = make(Bet);
      settle(betTx);

      expect(evaluateWagerTransaction(against(Refund, betTx), walletWith('100.00'), found(betTx))).toStrictEqual(
        reject(FailureCode.ReferenceNotProcessed),
      );
    });

    test.each([
      [Win, Win],
      [Win, Loss],
      [Win, Refund],
      [Loss, Win],
      [Loss, Loss],
      [Refund, Win],
      [Refund, Refund],
      [Refund, Loss],
      [Rollback, Loss],
      [Rollback, Rollback],
    ])('rejects a %s that references a %s with REFERENCE_KIND_NOT_ALLOWED', (kind, referencedKind) => {
      const referenceOverrides: Partial<CreateWagerTransactionProps> =
        referencedKind === Refund || referencedKind === Rollback ? { referenceExternalTransactionId: 'bet-0' } : {};
      const referenced = settled(make(referencedKind, referenceOverrides));

      expect(
        evaluateWagerTransaction(against(kind, referenced), walletWith('1000.00'), found(referenced)),
      ).toStrictEqual(reject(FailureCode.ReferenceKindNotAllowed));
    });

    test('rejects a reference to the internal OPENING transaction', () => {
      const openingTx = WagerTransaction.opening({
        id: nextId(),
        walletId: WALLET_ID,
        playerId: PLAYER_ID,
        money: brl('1000.00'),
        payloadHash: SAMPLE_PAYLOAD_HASH,
        at: NOW,
      });

      expect(
        evaluateWagerTransaction(against(Rollback, openingTx), walletWith('1000.00'), found(openingTx)),
      ).toStrictEqual(reject(FailureCode.ReferenceKindNotAllowed));
    });

    test.each([
      ['wallet', { walletId: OTHER_WALLET_ID }, FailureCode.ReferenceWalletMismatch],
      ['player', { playerId: OTHER_PLAYER_ID }, FailureCode.ReferencePlayerMismatch],
      ['currency', { money: usd('25.00') }, FailureCode.ReferenceCurrencyMismatch],
      ['round', { roundId: 'round-other' }, FailureCode.ReferenceRoundMismatch],
    ])('rejects a reference that belongs to another %s', (_label, referenceOverrides, code) => {
      const betTx = settled(make(Bet, referenceOverrides));
      const refund = make(Refund, { referenceExternalTransactionId: betTx.externalTransactionId, money: brl('25.00') });

      expect(evaluateWagerTransaction(refund, walletWith('100.00'), found(betTx))).toStrictEqual(reject(code));
    });

    test('checks the reference kind before the reference ownership', () => {
      const win = settled(make(Win, { walletId: OTHER_WALLET_ID }));

      expect(evaluateWagerTransaction(against(Refund, win), walletWith('100.00'), found(win))).toStrictEqual(
        reject(FailureCode.ReferenceKindNotAllowed),
      );
    });

    test('checks wallet, player, currency and round in that order', () => {
      const betTx = settled(
        make(Bet, { walletId: OTHER_WALLET_ID, playerId: OTHER_PLAYER_ID, money: usd('25.00'), roundId: 'round-other' }),
      );
      const refund = make(Refund, { referenceExternalTransactionId: betTx.externalTransactionId });

      expect(evaluateWagerTransaction(refund, walletWith('100.00'), found(betTx))).toStrictEqual(
        reject(FailureCode.ReferenceWalletMismatch),
      );
    });

    test('rejects a mismatched reference even while it is still unsettled', () => {
      const betTx = make(Bet, { roundId: 'round-other' });

      expect(evaluateWagerTransaction(against(Refund, betTx), walletWith('100.00'), found(betTx))).toStrictEqual(
        reject(FailureCode.ReferenceRoundMismatch),
      );
    });

    test('checks the reference status before the reversal amount', () => {
      const betTx = make(Bet);
      betTx.reject(FailureCode.InsufficientFunds, NOW, brl('0.00'));

      expect(
        evaluateWagerTransaction(against(Refund, betTx, { money: brl('1.00') }), walletWith('100.00'), found(betTx)),
      ).toStrictEqual(reject(FailureCode.ReferenceNotProcessed));
    });

    test('checks the reversal amount before an earlier reversal', () => {
      const betTx = settled(make(Bet));

      expect(
        evaluateWagerTransaction(against(Refund, betTx, { money: brl('1.00') }), walletWith('100.00'), found(betTx, true)),
      ).toStrictEqual(reject(FailureCode.ReferenceAmountMismatch));
    });
  });

  test('never applies an internal OPENING transaction', () => {
    const openingTx = WagerTransaction.opening({
      id: nextId(),
      walletId: WALLET_ID,
      playerId: PLAYER_ID,
      money: brl('10.00'),
      payloadHash: SAMPLE_PAYLOAD_HASH,
      at: NOW,
    });

    expect(evaluateWagerTransaction(openingTx, walletWith('0.00')).type).toBe('reject');
  });

  test('is pure: neither the wallet nor the transactions change', () => {
    const wallet = walletWith('100.00');
    const betTx = settled(make(Bet));
    const refund = against(Refund, betTx);
    const before = [wallet.toState(), betTx.toState(), refund.toState()];

    evaluateWagerTransaction(refund, wallet, found(betTx));
    evaluateWagerTransaction(make(Bet, { money: brl('60.00') }), wallet);

    expect([wallet.toState(), betTx.toState(), refund.toState()]).toEqual(before);
  });
});
