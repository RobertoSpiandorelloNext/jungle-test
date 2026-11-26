import { describe, expect, test } from 'bun:test';
import { type Money } from '../../../../src/domain/money/money';
import { DomainError } from '../../../../src/domain/shared/domain-error';
import {
  type CreateLedgerEntryProps,
  InvalidLedgerEntryError,
  LedgerDirection,
  oppositeDirection,
  WalletLedgerEntry,
} from '../../../../src/domain/wallet/wallet-ledger-entry';
import { brl, cents, instant, thrownBy, usd, WALLET_ID } from '../../../support/fakes';

const CREATED_AT = instant('2026-07-29T15:00:00.000Z');

function props(overrides: Partial<CreateLedgerEntryProps> = {}): CreateLedgerEntryProps {
  return {
    id: '0192f299-0000-7000-8000-000000000001',
    walletId: WALLET_ID,
    transactionId: '0192f29a-0000-7000-8000-000000000001',
    direction: LedgerDirection.Debit,
    money: brl('25.00'),
    balanceBefore: brl('1000.00'),
    balanceAfter: brl('975.00'),
    walletVersion: 2,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function invalid(overrides: Partial<CreateLedgerEntryProps>): string {
  return thrownBy(() => WalletLedgerEntry.create(props(overrides)), InvalidLedgerEntryError).message;
}

describe('WalletLedgerEntry', () => {
  describe('create', () => {
    test('builds a balanced DEBIT entry', () => {
      const entry = WalletLedgerEntry.create(props());

      expect(entry.direction).toBe(LedgerDirection.Debit);
      expect(entry.money.toString()).toBe('25.00');
      expect(entry.balanceBefore.toString()).toBe('1000.00');
      expect(entry.balanceAfter.toString()).toBe('975.00');
      expect(entry.walletVersion).toBe(2);
      expect(entry.isBalanced()).toBe(true);
    });

    test('builds a balanced CREDIT entry', () => {
      const entry = WalletLedgerEntry.create(
        props({ direction: LedgerDirection.Credit, balanceBefore: brl('975.00'), balanceAfter: brl('1000.00') }),
      );

      expect(entry.isBalanced()).toBe(true);
    });

    test.each([
      ['a DEBIT whose balanceAfter is not balanceBefore - amount', props({ balanceAfter: brl('976.00') })],
      [
        'a CREDIT whose balanceAfter is not balanceBefore + amount',
        props({ direction: LedgerDirection.Credit, balanceBefore: brl('5.00'), balanceAfter: brl('16.00') }),
      ],
      ['a DEBIT recorded with CREDIT arithmetic', props({ balanceBefore: brl('975.00'), balanceAfter: brl('1000.00') })],
    ])('rejects %s', (_label, input) => {
      expect(thrownBy(() => WalletLedgerEntry.create(input), InvalidLedgerEntryError).message).toBe(
        'Invalid ledger entry: balanceBefore ± amount must equal balanceAfter',
      );
    });

    test.each([
      ['zero', brl('0.00')],
      ['negative', cents(-2500n)],
    ])('rejects a %s movement amount', (_label, money: Money) => {
      expect(invalid({ money })).toBe('Invalid ledger entry: movement amount must be positive');
    });

    test('rejects mixed currencies', () => {
      expect(invalid({ money: usd('25.00') })).toBe(
        'Invalid ledger entry: movement and balances must share the same currency',
      );
      expect(invalid({ balanceAfter: usd('975.00') })).toBe(
        'Invalid ledger entry: movement and balances must share the same currency',
      );
    });

    test('refuses a CREDIT whose result would leave the supported range', () => {
      const max = brl('999999999999999999.99');
      const overflowing = props({ direction: LedgerDirection.Credit, money: brl('0.01'), balanceBefore: max, balanceAfter: max });

      expect(() => WalletLedgerEntry.create(overflowing)).toThrow(DomainError);
    });

    test('rejects negative balances', () => {
      expect(invalid({ balanceBefore: brl('10.00'), balanceAfter: cents(-1500n) })).toBe(
        'Invalid ledger entry: balances must never be negative',
      );
    });

    test.each([[0], [-1], [1.5], [Number.NaN], [Number.MAX_SAFE_INTEGER + 1]])(
      'rejects the wallet version %p',
      (walletVersion) => {
        expect(invalid({ walletVersion })).toBe('Invalid ledger entry: walletVersion must be a positive integer');
      },
    );

    test('rejects an unknown direction', () => {
      const direction = 'SIDEWAYS' as unknown as LedgerDirection;

      expect(invalid({ direction })).toBe('Invalid ledger entry: unknown direction SIDEWAYS');
    });

    test('copies createdAt so later changes to the input date do not leak in', () => {
      const createdAt = new Date(CREATED_AT.getTime());
      const entry = WalletLedgerEntry.create(props({ createdAt }));

      createdAt.setUTCFullYear(2000);

      expect(entry.createdAt).toEqual(CREATED_AT);
    });

    test('carries a stable error code', () => {
      const error = thrownBy(() => WalletLedgerEntry.create(props({ walletVersion: 0 })), InvalidLedgerEntryError);

      expect(error.code).toBe('INVALID_LEDGER_ENTRY');
    });
  });

  describe('immutability', () => {
    test('instances are frozen and have no way to change', () => {
      const entry = WalletLedgerEntry.create(props());

      expect(Object.isFrozen(entry)).toBe(true);
      expect(Reflect.set(entry, 'balanceAfter', brl('0.00'))).toBe(false);
      expect(() => Object.assign(entry, { walletVersion: 9 })).toThrow(TypeError);
      expect(entry.balanceAfter.toString()).toBe('975.00');
      expect(entry.walletVersion).toBe(2);
    });
  });

  describe('signedAmount', () => {
    test('is positive for credits and negative for debits', () => {
      const debit = WalletLedgerEntry.create(props());
      const credit = WalletLedgerEntry.create(
        props({ direction: LedgerDirection.Credit, balanceBefore: brl('975.00'), balanceAfter: brl('1000.00') }),
      );

      expect(debit.signedAmount().toString()).toBe('-25.00');
      expect(credit.signedAmount().toString()).toBe('25.00');
    });
  });

  describe('rehydrate', () => {
    test('trusts persisted state: an unbalanced row is rebuilt as is (and reported by isBalanced)', () => {
      const entry = WalletLedgerEntry.rehydrate(props({ balanceAfter: brl('1.00') }));

      expect(entry.balanceAfter.toString()).toBe('1.00');
      expect(entry.isBalanced()).toBe(false);
      expect(Object.isFrozen(entry)).toBe(true);
    });
  });

  test('oppositeDirection swaps DEBIT and CREDIT', () => {
    expect(oppositeDirection(LedgerDirection.Debit)).toBe(LedgerDirection.Credit);
    expect(oppositeDirection(LedgerDirection.Credit)).toBe(LedgerDirection.Debit);
  });
});
