import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, Money } from '../../../../src/domain/money/money';
import { InvariantViolationError } from '../../../../src/domain/shared/domain-error';
import {
  BalanceLimitExceededError,
  type BalanceMovement,
  InsufficientFundsError,
  NonPositiveAmountError,
  Wallet,
} from '../../../../src/domain/wallet/wallet';
import { LedgerDirection, type WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry';
import { aWallet, brl, cents, instant, PLAYER_ID, thrownBy, usd, WALLET_ID } from '../../../support/fakes';

const OPENED_AT = instant('2026-07-29T15:00:00.000Z');
const OPENING = { transactionId: '0192f298-0000-7000-8000-000000000001', entryId: '0192f298-0000-7000-8000-000000000002' };
const MAX_AMOUNT = '999999999999999999.99';

function open(initialBalance: Money): Wallet {
  return Wallet.open({ id: WALLET_ID, playerId: PLAYER_ID, initialBalance, openedAt: OPENED_AT, opening: OPENING }).wallet;
}

let movementSequence = 0;
function movement(money: Money, at = instant('2026-07-29T15:05:00.000Z')): BalanceMovement {
  movementSequence += 1;
  const suffix = movementSequence.toString(16).padStart(12, '0');
  return {
    entryId: `0192f299-0000-7000-8000-${suffix}`,
    transactionId: `0192f29a-0000-7000-8000-${suffix}`,
    money,
    at,
  };
}

function stateOf(wallet: Wallet): { balance: string; version: number; updatedAt: number } {
  return { balance: wallet.balance.toString(), version: wallet.version, updatedAt: wallet.updatedAt.getTime() };
}

/** Park-Miller generator: a reproducible pseudo-random sequence for the property-style test. */
function pseudoRandom(seed: number): () => number {
  let state = seed % 2_147_483_647;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state;
  };
}

describe('Wallet', () => {
  describe('open', () => {
    test('opens with a zero balance at version 1 and no opening entry', () => {
      const { wallet, openingEntry } = Wallet.open({
        id: WALLET_ID,
        playerId: PLAYER_ID,
        initialBalance: brl('0.00'),
        openedAt: OPENED_AT,
      });

      expect(openingEntry).toBeNull();
      expect(wallet.id).toBe(WALLET_ID);
      expect(wallet.playerId).toBe(PLAYER_ID);
      expect(wallet.currency).toBe('BRL');
      expect(wallet.balance.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
      expect(wallet.version).toBe(1);
      expect(wallet.createdAt).toEqual(OPENED_AT);
      expect(wallet.updatedAt).toEqual(OPENED_AT);
    });

    test('ignores the opening ids when the initial balance is zero', () => {
      const { openingEntry } = Wallet.open({
        id: WALLET_ID,
        playerId: PLAYER_ID,
        initialBalance: brl('0.00'),
        openedAt: OPENED_AT,
        opening: OPENING,
      });

      expect(openingEntry).toBeNull();
    });

    test('books a positive initial balance as a CREDIT entry from 0.00 at wallet version 1', () => {
      const { wallet, openingEntry } = Wallet.open({
        id: WALLET_ID,
        playerId: PLAYER_ID,
        initialBalance: brl('1000.00'),
        openedAt: OPENED_AT,
        opening: OPENING,
      });

      expect(wallet.balance.toString()).toBe('1000.00');
      expect(wallet.version).toBe(1);
      expect(openingEntry).not.toBeNull();
      expect(openingEntry?.id).toBe(OPENING.entryId);
      expect(openingEntry?.transactionId).toBe(OPENING.transactionId);
      expect(openingEntry?.walletId).toBe(WALLET_ID);
      expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
      expect(openingEntry?.money.toString()).toBe('1000.00');
      expect(openingEntry?.balanceBefore.toString()).toBe('0.00');
      expect(openingEntry?.balanceAfter.toString()).toBe('1000.00');
      expect(openingEntry?.walletVersion).toBe(1);
      expect(openingEntry?.createdAt).toEqual(OPENED_AT);
    });

    test('takes its fixed currency from the initial balance', () => {
      expect(open(usd('10.00')).currency).toBe('USD');
    });

    test('requires an opening transaction for a positive balance', () => {
      expect(() =>
        Wallet.open({ id: WALLET_ID, playerId: PLAYER_ID, initialBalance: brl('10.00'), openedAt: OPENED_AT }),
      ).toThrow(InvariantViolationError);
    });

    test('refuses a negative initial balance', () => {
      expect(() => open(cents(-1n))).toThrow(InvariantViolationError);
    });
  });

  describe('debit', () => {
    test('moves the balance down, bumps the version and returns the DEBIT entry', () => {
      const wallet = open(brl('100.00'));
      const move = movement(brl('25.00'));

      const entry = wallet.debit(move);

      expect(entry.direction).toBe(LedgerDirection.Debit);
      expect(entry.id).toBe(move.entryId);
      expect(entry.transactionId).toBe(move.transactionId);
      expect(entry.walletId).toBe(WALLET_ID);
      expect(entry.money.toString()).toBe('25.00');
      expect(entry.balanceBefore.toString()).toBe('100.00');
      expect(entry.balanceAfter.toString()).toBe('75.00');
      expect(entry.walletVersion).toBe(2);
      expect(entry.createdAt).toEqual(move.at);
      expect(stateOf(wallet)).toEqual({ balance: '75.00', version: 2, updatedAt: move.at.getTime() });
    });

    test('can take the balance exactly to zero, never below', () => {
      const wallet = open(brl('80.00'));

      wallet.debit(movement(brl('80.00')));

      expect(wallet.balance.toString()).toBe('0.00');
      expect(wallet.canDebit(brl('0.01'))).toBe(false);
    });

    test('rejects insufficient funds and leaves the wallet untouched', () => {
      const wallet = open(brl('100.00'));
      const before = stateOf(wallet);

      const error = thrownBy(() => wallet.debit(movement(brl('100.01'))), InsufficientFundsError);

      expect(error.code).toBe('INSUFFICIENT_FUNDS');
      expect(error.walletId).toBe(WALLET_ID);
      expect(stateOf(wallet)).toEqual(before);
    });

    test('rejects a currency conflict and leaves the wallet untouched', () => {
      const wallet = open(brl('100.00'));
      const before = stateOf(wallet);

      const error = thrownBy(() => wallet.debit(movement(usd('10.00'))), CurrencyMismatchError);

      expect(error.expected).toBe('BRL');
      expect(error.actual).toBe('USD');
      expect(stateOf(wallet)).toEqual(before);
    });

    test.each([
      ['zero', brl('0.00')],
      ['negative', cents(-100n)],
    ])('rejects a %s amount', (_label, money) => {
      const wallet = open(brl('100.00'));
      const before = stateOf(wallet);

      const error = thrownBy(() => wallet.debit(movement(money)), NonPositiveAmountError);

      expect(error.code).toBe('NON_POSITIVE_AMOUNT');
      expect(stateOf(wallet)).toEqual(before);
    });
  });

  describe('credit', () => {
    test('moves the balance up, bumps the version and returns the CREDIT entry', () => {
      const wallet = open(brl('100.00'));
      const move = movement(brl('50.25'));

      const entry = wallet.credit(move);

      expect(entry.direction).toBe(LedgerDirection.Credit);
      expect(entry.balanceBefore.toString()).toBe('100.00');
      expect(entry.balanceAfter.toString()).toBe('150.25');
      expect(entry.walletVersion).toBe(2);
      expect(stateOf(wallet)).toEqual({ balance: '150.25', version: 2, updatedAt: move.at.getTime() });
    });

    test('rejects a credit beyond the supported maximum and leaves the wallet untouched', () => {
      const wallet = aWallet({ balance: brl(MAX_AMOUNT) });
      const before = stateOf(wallet);

      const error = thrownBy(() => wallet.credit(movement(brl('0.01'))), BalanceLimitExceededError);

      expect(error.code).toBe('BALANCE_LIMIT_EXCEEDED');
      expect(error.walletId).toBe(WALLET_ID);
      expect(wallet.canCredit(brl('0.01'))).toBe(false);
      expect(stateOf(wallet)).toEqual(before);
    });

    test('rejects a currency conflict', () => {
      expect(() => open(brl('1.00')).credit(movement(usd('1.00')))).toThrow(CurrencyMismatchError);
    });

    test('rejects a zero amount', () => {
      expect(() => open(brl('1.00')).credit(movement(brl('0.00')))).toThrow(NonPositiveAmountError);
    });
  });

  describe('queries', () => {
    test('canDebit compares the amount with the balance', () => {
      const wallet = open(brl('50.00'));

      expect(wallet.canDebit(brl('49.99'))).toBe(true);
      expect(wallet.canDebit(brl('50.00'))).toBe(true);
      expect(wallet.canDebit(brl('50.01'))).toBe(false);
    });

    test('canCredit is false only when the result would overflow', () => {
      const wallet = aWallet({ balance: brl('999999999999999999.98') });

      expect(wallet.canCredit(brl('0.01'))).toBe(true);
      expect(wallet.canCredit(brl('0.02'))).toBe(false);
    });

    test('canDebit and canCredit reject a currency conflict instead of answering', () => {
      const wallet = open(brl('50.00'));

      expect(() => wallet.canDebit(usd('1.00'))).toThrow(CurrencyMismatchError);
      expect(() => wallet.canCredit(usd('1.00'))).toThrow(CurrencyMismatchError);
    });

    test('ownedBy and acceptsCurrency describe the owner and the fixed currency', () => {
      const wallet = open(brl('1.00'));

      expect(wallet.ownedBy(PLAYER_ID)).toBe(true);
      expect(wallet.ownedBy('0192f28f-5dc0-7d58-bdb2-000000000000')).toBe(false);
      expect(wallet.acceptsCurrency('BRL')).toBe(true);
      expect(wallet.acceptsCurrency('USD')).toBe(false);
    });

    test('apply dispatches on the ledger direction', () => {
      const wallet = open(brl('10.00'));

      expect(wallet.apply(LedgerDirection.Debit, movement(brl('4.00'))).direction).toBe(LedgerDirection.Debit);
      expect(wallet.apply(LedgerDirection.Credit, movement(brl('1.00'))).direction).toBe(LedgerDirection.Credit);
      expect(wallet.balance.toString()).toBe('7.00');
    });
  });

  describe('invariants', () => {
    test('the version increments only when the balance changes', () => {
      const wallet = open(brl('100.00'));

      wallet.debit(movement(brl('10.00')));
      expect(() => wallet.debit(movement(brl('1000.00')))).toThrow(InsufficientFundsError);
      expect(() => wallet.credit(movement(usd('1.00')))).toThrow(CurrencyMismatchError);
      expect(() => wallet.credit(movement(brl('0.00')))).toThrow(NonPositiveAmountError);
      wallet.credit(movement(brl('5.00')));

      expect(wallet.version).toBe(3);
      expect(wallet.balance.toString()).toBe('95.00');
    });

    test('the balance never goes negative and always equals the ledger it produced', () => {
      const wallet = open(brl('100.00'));
      const entries: WalletLedgerEntry[] = [];
      const random = pseudoRandom(20_260_729);
      let refusedDebits = 0;

      for (let step = 0; step < 500; step += 1) {
        const amount = cents(BigInt(random() % 9_000) + 1n);
        const isDebit = random() % 3 !== 0;
        if (isDebit && !wallet.canDebit(amount)) {
          expect(() => wallet.debit(movement(amount))).toThrow(InsufficientFundsError);
          refusedDebits += 1;
          continue;
        }
        entries.push(isDebit ? wallet.debit(movement(amount)) : wallet.credit(movement(amount)));
        expect(wallet.balance.isNegative()).toBe(false);
      }

      expect(refusedDebits).toBeGreaterThan(0);
      expect(entries.some((entry) => entry.direction === LedgerDirection.Debit)).toBe(true);
      const rebuilt = entries.reduce((total, entry) => total.add(entry.signedAmount()), brl('100.00'));
      expect(rebuilt.equals(wallet.balance)).toBe(true);
      expect(wallet.version).toBe(entries.length + 1);
      entries.forEach((entry, index) => {
        expect(entry.walletVersion).toBe(index + 2);
        const previous = entries[index - 1];
        if (previous !== undefined) expect(entry.balanceBefore.equals(previous.balanceAfter)).toBe(true);
      });
    });
  });

  describe('rehydrate and toState', () => {
    test('round-trips the persisted state', () => {
      const wallet = open(brl('12.34'));
      wallet.debit(movement(brl('2.34')));

      const copy = Wallet.rehydrate(wallet.toState());

      expect(copy.toState()).toEqual(wallet.toState());
      expect(copy.balance.toString()).toBe('10.00');
      expect(copy.version).toBe(2);
    });

    test('trusts persisted state without validating it', () => {
      const corrupted = aWallet({ balance: cents(-100n), version: 0 });

      expect(corrupted.balance.toString()).toBe('-1.00');
      expect(corrupted.version).toBe(0);
    });
  });
});
