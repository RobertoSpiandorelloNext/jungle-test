import { DomainError } from '../shared/domain-error';

/** Wire/persistence representation of a monetary amount. */
export interface MoneyProps {
  /** Decimal string with exactly two fraction digits, e.g. "25.00". */
  readonly amount: string;
  /** ISO-4217 alpha-3 code, e.g. "BRL". */
  readonly currency: string;
}

const MINOR_UNITS_PER_UNIT = 100n;
/** Largest magnitude representable by numeric(20,2): 999999999999999999.99. */
const MAX_MINOR_UNITS = 10n ** 20n - 1n;
/** Exactly two decimals, no sign, no leading zeros, at most 18 integer digits. */
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,17})\.([0-9]{2})$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

export class InvalidMoneyError extends DomainError {
  override readonly code = 'INVALID_MONEY';

  constructor(readonly reason: string) {
    super(`Invalid money: ${reason}`);
  }
}

export class CurrencyMismatchError extends DomainError {
  override readonly code = 'CURRENCY_MISMATCH';

  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`Currency mismatch: expected ${expected}, received ${actual}`);
  }
}

export class MoneyOverflowError extends DomainError {
  override readonly code = 'MONEY_OVERFLOW';

  constructor() {
    super('Monetary value exceeds the supported range (numeric(20,2))');
  }
}

/**
 * Immutable monetary value with a fixed scale of 2.
 *
 * The value is kept as an integer number of minor units (`bigint`), so every
 * operation is exact: there is no floating point and no rounding anywhere.
 * `Money.from` is the contract parser and only accepts non-negative canonical
 * decimal strings; negative values can only result from arithmetic
 * (e.g. a reconciliation difference) and serialize with a leading "-".
 */
export class Money {
  private constructor(
    private readonly minor: bigint,
    readonly currency: string,
  ) {
    Object.freeze(this);
  }

  static from(props: MoneyProps): Money {
    if (props === null || typeof props !== 'object') {
      throw new InvalidMoneyError('money must be an object with amount and currency');
    }
    const currency = Money.parseCurrency(props.currency);
    const { amount } = props;
    if (typeof amount !== 'string') {
      throw new InvalidMoneyError('amount must be a decimal string');
    }
    const match = AMOUNT_PATTERN.exec(amount);
    if (match === null) {
      throw new InvalidMoneyError(describeInvalidAmount(amount));
    }
    const [, integerPart = '0', fractionPart = '00'] = match;
    return new Money(BigInt(integerPart) * MINOR_UNITS_PER_UNIT + BigInt(fractionPart), currency);
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.parseCurrency(currency));
  }

  /** Builds a value from minor units (cents). Negative values are allowed. */
  static fromMinorUnits(minor: bigint, currency: string): Money {
    return new Money(Money.assertInRange(minor), Money.parseCurrency(currency));
  }

  get minorUnits(): bigint {
    return this.minor;
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(Money.assertInRange(this.minor + other.minor), this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(Money.assertInRange(this.minor - other.minor), this.currency);
  }

  negate(): Money {
    return new Money(-this.minor, this.currency);
  }

  isZero(): boolean {
    return this.minor === 0n;
  }

  isPositive(): boolean {
    return this.minor > 0n;
  }

  isNegative(): boolean {
    return this.minor < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minor < other.minor;
  }

  isGreaterThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minor > other.minor;
  }

  /** Value equality: same currency and same amount. Never throws. */
  equals(other: Money): boolean {
    return this.currency === other.currency && this.minor === other.minor;
  }

  hasCurrency(currency: string): boolean {
    return this.currency === currency;
  }

  toJSON(): MoneyProps {
    return { amount: this.toString(), currency: this.currency };
  }

  /** Canonical decimal string with exactly two fraction digits, e.g. "-5.00". */
  toString(): string {
    const negative = this.minor < 0n;
    const magnitude = negative ? -this.minor : this.minor;
    const units = magnitude / MINOR_UNITS_PER_UNIT;
    const cents = (magnitude % MINOR_UNITS_PER_UNIT).toString().padStart(2, '0');
    return `${negative ? '-' : ''}${units.toString()}.${cents}`;
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static parseCurrency(currency: unknown): string {
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new InvalidMoneyError('currency must be an ISO-4217 alpha-3 code in upper case');
    }
    return currency;
  }

  private static assertInRange(minor: bigint): bigint {
    if (minor > MAX_MINOR_UNITS || minor < -MAX_MINOR_UNITS) {
      throw new MoneyOverflowError();
    }
    return minor;
  }
}

function describeInvalidAmount(amount: string): string {
  if (amount.length === 0) return 'amount must not be empty';
  if (amount.trim() !== amount) return 'amount must not contain whitespace';
  if (/^[+-]/.test(amount)) {
    return amount.startsWith('-') ? 'amount must not be negative' : 'amount must not carry a sign';
  }
  if (/[eE]/.test(amount)) return 'scientific notation is not accepted';
  if (/^(NaN|Infinity)$/i.test(amount)) return 'amount must be a finite decimal';
  if (/^[0-9]+\.[0-9]{3,}$/.test(amount)) return 'amount must have at most 2 decimal places';
  if (/^[0-9]+(\.[0-9])?$/.test(amount)) return 'amount must have exactly 2 decimal places (fixed scale)';
  if (/^0[0-9]/.test(amount)) return 'amount must not have leading zeros';
  if (/^[0-9]{19,}\./.test(amount)) return 'amount exceeds 18 integer digits';
  return 'amount must be a decimal string such as "25.00"';
}
