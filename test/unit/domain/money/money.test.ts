import { describe, expect, test } from 'bun:test';
import {
  CurrencyMismatchError,
  InvalidMoneyError,
  Money,
  MoneyOverflowError,
  type MoneyProps,
} from '../../../../src/domain/money/money';
import { DomainError } from '../../../../src/domain/shared/domain-error';
import { brl, cents, thrownBy, usd } from '../../../support/fakes';

const MAX_MINOR = 10n ** 20n - 1n;
const MAX_AMOUNT = '999999999999999999.99';

function parse(amount: string, currency = 'BRL'): Money {
  return Money.from({ amount, currency });
}

/** Feeds values the type system would refuse, as a decoded JSON body could carry them. */
function parseUntyped(props: unknown): Money {
  return Money.from(props as MoneyProps);
}

function invalidReason(action: () => unknown): string {
  return thrownBy(action, InvalidMoneyError).reason;
}

describe('Money', () => {
  describe('from (contract parser)', () => {
    test.each([
      ['0.00', 0n],
      ['0.01', 1n],
      ['0.10', 10n],
      ['25.00', 2500n],
      ['1000.00', 100_000n],
      ['100000000000000000.00', 10n ** 19n],
      [MAX_AMOUNT, MAX_MINOR],
    ])('accepts the canonical decimal string %p', (amount, minor) => {
      const money = parse(amount);

      expect(money.minorUnits).toBe(minor);
      expect(money.currency).toBe('BRL');
      expect(money.toString()).toBe(amount);
    });

    test.each([
      ['NaN', 'amount must be a finite decimal'],
      ['nan', 'amount must be a finite decimal'],
      ['Infinity', 'amount must be a finite decimal'],
      ['-Infinity', 'amount must not be negative'],
      ['+Infinity', 'amount must not carry a sign'],
      ['1e3', 'scientific notation is not accepted'],
      ['2.5E2', 'scientific notation is not accepted'],
      ['1.00e2', 'scientific notation is not accepted'],
      ['1e-2', 'scientific notation is not accepted'],
      ['', 'amount must not be empty'],
      ['10.005', 'amount must have at most 2 decimal places'],
      ['0.001', 'amount must have at most 2 decimal places'],
      ['25.000', 'amount must have at most 2 decimal places'],
      ['-25.00', 'amount must not be negative'],
      ['-0.01', 'amount must not be negative'],
      ['-0.00', 'amount must not be negative'],
      ['+25.00', 'amount must not carry a sign'],
      ['10', 'amount must have exactly 2 decimal places (fixed scale)'],
      ['10.5', 'amount must have exactly 2 decimal places (fixed scale)'],
      ['0.5', 'amount must have exactly 2 decimal places (fixed scale)'],
      ['010.00', 'amount must not have leading zeros'],
      ['00.00', 'amount must not have leading zeros'],
      [' 25.00', 'amount must not contain whitespace'],
      ['25.00 ', 'amount must not contain whitespace'],
      ['25.00\n', 'amount must not contain whitespace'],
      ['\t25.00', 'amount must not contain whitespace'],
      ['1234567890123456789.00', 'amount exceeds 18 integer digits'],
      ['.50', 'amount must be a decimal string such as "25.00"'],
      ['25.', 'amount must be a decimal string such as "25.00"'],
      ['25,00', 'amount must be a decimal string such as "25.00"'],
      ['1,000.00', 'amount must be a decimal string such as "25.00"'],
      ['2 5.00', 'amount must be a decimal string such as "25.00"'],
      ['0x10.00', 'amount must be a decimal string such as "25.00"'],
      ['R$25.00', 'amount must be a decimal string such as "25.00"'],
    ])('rejects the amount %p: %s', (amount, reason) => {
      expect(invalidReason(() => parse(amount))).toBe(reason);
    });

    test.each([
      ['a number', 25],
      ['NaN as a number', Number.NaN],
      ['Infinity as a number', Number.POSITIVE_INFINITY],
      ['a bigint', 2500n],
      ['null', null],
      ['undefined', undefined],
      ['an object', { value: '25.00' }],
    ])('rejects an amount that is not a string (%s)', (_label, amount) => {
      expect(invalidReason(() => parseUntyped({ amount, currency: 'BRL' }))).toBe('amount must be a decimal string');
    });

    test.each([['brl'], ['BR'], ['BRLL'], [''], [' BRL'], ['BR1'], ['R$']])(
      'rejects the invalid currency %p',
      (currency) => {
        expect(invalidReason(() => parse('25.00', currency))).toBe(
          'currency must be an ISO-4217 alpha-3 code in upper case',
        );
      },
    );

    test('rejects a currency that is not a string', () => {
      expect(invalidReason(() => parseUntyped({ amount: '25.00', currency: 986 }))).toBe(
        'currency must be an ISO-4217 alpha-3 code in upper case',
      );
      expect(invalidReason(() => parseUntyped({ amount: '25.00' }))).toBe(
        'currency must be an ISO-4217 alpha-3 code in upper case',
      );
    });

    test.each([
      ['null', null],
      ['undefined', undefined],
      ['a bare string', '25.00'],
      ['a number', 25],
    ])('rejects props that are not an object (%s)', (_label, props) => {
      expect(invalidReason(() => parseUntyped(props))).toBe('money must be an object with amount and currency');
    });

    test('raises a domain error with a stable code and the reason in the message', () => {
      const error = thrownBy(() => parse('10.005'), InvalidMoneyError);

      expect(error).toBeInstanceOf(DomainError);
      expect(error.code).toBe('INVALID_MONEY');
      expect(error.name).toBe('InvalidMoneyError');
      expect(error.message).toBe('Invalid money: amount must have at most 2 decimal places');
    });

    test('never rounds: more than two decimals is an error, not a rounded value', () => {
      for (const amount of ['0.005', '0.004', '10.999', '0.015']) {
        expect(() => parse(amount)).toThrow(InvalidMoneyError);
      }
    });

    test('round-trips through toJSON for every non-negative value', () => {
      for (const amount of ['0.00', '0.07', '42.10', MAX_AMOUNT]) {
        const money = parse(amount, 'USD');

        expect(Money.from(money.toJSON()).equals(money)).toBe(true);
      }
    });
  });

  describe('zero and fromMinorUnits', () => {
    test('zero is 0.00 in the given currency', () => {
      const zero = Money.zero('USD');

      expect(zero.toString()).toBe('0.00');
      expect(zero.currency).toBe('USD');
      expect(zero.isZero()).toBe(true);
    });

    test('zero validates the currency', () => {
      expect(() => Money.zero('usd')).toThrow(InvalidMoneyError);
    });

    test('fromMinorUnits accepts negative values within the numeric(20,2) range', () => {
      expect(cents(-500n).toString()).toBe('-5.00');
      expect(cents(MAX_MINOR).toString()).toBe(MAX_AMOUNT);
      expect(cents(-MAX_MINOR).toString()).toBe(`-${MAX_AMOUNT}`);
    });

    test('fromMinorUnits rejects values outside the numeric(20,2) range', () => {
      expect(() => cents(MAX_MINOR + 1n)).toThrow(MoneyOverflowError);
      expect(() => cents(-MAX_MINOR - 1n)).toThrow(MoneyOverflowError);
    });

    test('fromMinorUnits validates the currency', () => {
      expect(() => Money.fromMinorUnits(100n, 'Real')).toThrow(InvalidMoneyError);
    });
  });

  describe('exact arithmetic', () => {
    test('adds without floating point error: 0.10 + 0.20 = 0.30', () => {
      expect(brl('0.10').add(brl('0.20')).toString()).toBe('0.30');
    });

    test('ten times 0.10 is exactly 1.00', () => {
      let total = Money.zero('BRL');
      for (let i = 0; i < 10; i += 1) total = total.add(brl('0.10'));

      expect(total.equals(brl('1.00'))).toBe(true);
    });

    test('keeps every digit of the largest supported amount', () => {
      const max = brl(MAX_AMOUNT);

      expect(max.toString()).toBe(MAX_AMOUNT);
      expect(max.subtract(brl('0.01')).toString()).toBe('999999999999999999.98');
      expect(brl('123456789012345678.91').add(brl('0.09')).toString()).toBe('123456789012345679.00');
    });

    test('subtracts into negative values with a leading minus sign', () => {
      expect(brl('5.00').subtract(brl('10.00')).toString()).toBe('-5.00');
      expect(brl('0.00').subtract(brl('0.01')).toString()).toBe('-0.01');
    });

    test('negates in both directions and never produces "-0.00"', () => {
      expect(brl('25.00').negate().toString()).toBe('-25.00');
      expect(cents(-2500n).negate().equals(brl('25.00'))).toBe(true);
      expect(brl('0.00').negate().toString()).toBe('0.00');
      expect(brl('0.00').negate().isNegative()).toBe(false);
    });

    test('raises MoneyOverflowError when a result leaves the numeric(20,2) range', () => {
      const error = thrownBy(() => brl(MAX_AMOUNT).add(brl('0.01')), MoneyOverflowError);

      expect(error.code).toBe('MONEY_OVERFLOW');
      expect(() => cents(-MAX_MINOR).subtract(brl('0.01'))).toThrow(MoneyOverflowError);
    });

    test('returns new instances and leaves the operands untouched', () => {
      const a = brl('10.00');
      const b = brl('2.50');

      const sum = a.add(b);
      const difference = a.subtract(b);
      const negated = a.negate();

      expect(sum).not.toBe(a);
      expect(difference).not.toBe(a);
      expect(negated).not.toBe(a);
      expect(a.toString()).toBe('10.00');
      expect(b.toString()).toBe('2.50');
      expect([sum.toString(), difference.toString(), negated.toString()]).toEqual(['12.50', '7.50', '-10.00']);
    });
  });

  describe('predicates and comparisons', () => {
    test.each([
      ['0.00', true, false, false],
      ['0.01', false, true, false],
    ])('%p: isZero=%p isPositive=%p isNegative=%p', (amount, zero, positive, negative) => {
      const money = brl(amount);

      expect(money.isZero()).toBe(zero);
      expect(money.isPositive()).toBe(positive);
      expect(money.isNegative()).toBe(negative);
    });

    test('a negative value is negative, not zero and not positive', () => {
      const money = cents(-1n);

      expect([money.isZero(), money.isPositive(), money.isNegative()]).toEqual([false, false, true]);
    });

    test('compares values of the same currency', () => {
      expect(brl('9.99').isLessThan(brl('10.00'))).toBe(true);
      expect(brl('10.00').isLessThan(brl('10.00'))).toBe(false);
      expect(brl('10.01').isGreaterThan(brl('10.00'))).toBe(true);
      expect(brl('10.00').isGreaterThan(brl('10.00'))).toBe(false);
      expect(cents(-100n).isLessThan(brl('0.00'))).toBe(true);
    });

    test('equals means same currency and same amount, and never throws', () => {
      expect(brl('10.00').equals(brl('10.00'))).toBe(true);
      expect(brl('10.00').equals(brl('10.01'))).toBe(false);
      expect(brl('10.00').equals(usd('10.00'))).toBe(false);
    });

    test('hasCurrency checks the currency code', () => {
      expect(brl('1.00').hasCurrency('BRL')).toBe(true);
      expect(brl('1.00').hasCurrency('USD')).toBe(false);
    });
  });

  describe('currency conflicts', () => {
    test.each([
      ['add', (a: Money, b: Money) => a.add(b)],
      ['subtract', (a: Money, b: Money) => a.subtract(b)],
      ['isLessThan', (a: Money, b: Money) => a.isLessThan(b)],
      ['isGreaterThan', (a: Money, b: Money) => a.isGreaterThan(b)],
    ])('rejects a currency conflict in %s', (_operation, operate) => {
      const error = thrownBy(() => operate(brl('10.00'), usd('10.00')), CurrencyMismatchError);

      expect(error).toBeInstanceOf(DomainError);
      expect(error.code).toBe('CURRENCY_MISMATCH');
      expect(error.expected).toBe('BRL');
      expect(error.actual).toBe('USD');
    });
  });

  describe('serialization', () => {
    test.each([
      [0n, '0.00'],
      [5n, '0.05'],
      [-5n, '-0.05'],
      [100n, '1.00'],
      [-500n, '-5.00'],
      [123_456n, '1234.56'],
    ])('formats %p minor units as %p with exactly two decimals', (minor, expected) => {
      expect(cents(minor).toString()).toBe(expected);
    });

    test('toJSON returns MoneyProps with the canonical amount string', () => {
      expect(brl('25.00').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
      expect(cents(-500n, 'USD').toJSON()).toEqual({ amount: '-5.00', currency: 'USD' });
    });

    test('serializes to the contract format through JSON.stringify', () => {
      expect(JSON.stringify({ money: brl('25.00') })).toBe('{"money":{"amount":"25.00","currency":"BRL"}}');
    });
  });

  describe('immutability', () => {
    test('instances are frozen', () => {
      const money = brl('25.00');

      expect(Object.isFrozen(money)).toBe(true);
      expect(Reflect.set(money, 'currency', 'USD')).toBe(false);
      expect(() => Object.assign(money, { currency: 'USD' })).toThrow(TypeError);
      expect(money.currency).toBe('BRL');
      expect(money.toString()).toBe('25.00');
    });
  });
});
