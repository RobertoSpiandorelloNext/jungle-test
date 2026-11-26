import { PermanentInfrastructureError } from '../../../application/errors';
import { Money } from '../../../domain/money/money';

/*
 * Conversions of column values read from the database. The schema constraints
 * guarantee these values, so a failure here means the stored data is corrupt:
 * it surfaces as a PermanentInfrastructureError (never as a validation error
 * that could be mistaken for bad client input).
 */

/** numeric(p,2) text as produced by PostgreSQL: optional minus sign, no leading zeros, two decimals. */
const SIGNED_DECIMAL = /^(-?)(0|[1-9][0-9]*)\.([0-9]{2})$/;

function corrupt(column: string, cause?: unknown): PermanentInfrastructureError {
  return new PermanentInfrastructureError(`Column ${column} holds a value the domain cannot represent`, { cause });
}

/** Non-negative amount column (balances, transaction and ledger amounts). */
export function moneyFromColumn(amount: string, currency: string, column: string): Money {
  try {
    return Money.from({ amount, currency });
  } catch (error) {
    throw corrupt(column, error);
  }
}

/**
 * Amount column that may legitimately be negative (reconciliation results).
 * `Money.from` is the contract parser and rejects signs, so the value is rebuilt
 * from minor units instead.
 */
export function signedMoneyFromColumn(amount: string, currency: string, column: string): Money {
  const match = SIGNED_DECIMAL.exec(amount);
  if (match === null) throw corrupt(column);
  const [, sign = '', units = '0', cents = '00'] = match;
  const minor = BigInt(units) * 100n + BigInt(cents);
  try {
    return Money.fromMinorUnits(sign === '-' ? -minor : minor, currency);
  } catch (error) {
    throw corrupt(column, error);
  }
}

/** Narrows a text column to one of the allowed values of a string enum. */
export function enumFromColumn<T extends string>(allowed: readonly T[], value: string, column: string): T {
  if (isOneOf(allowed, value)) return value;
  throw corrupt(column);
}

function isOneOf<T extends string>(allowed: readonly T[], value: string): value is T {
  return (allowed as readonly string[]).includes(value);
}

/** SQL NULL to an absent optional domain value. */
export function optional<T>(value: T | null): T | undefined {
  return value ?? undefined;
}

/** Absent optional domain value to SQL NULL. */
export function nullable<T>(value: T | undefined): T | null {
  return value ?? null;
}
