/*
 * Values the real persistence adapters inline in SQL (LIMIT, intervals,
 * `SET LOCAL lock_timeout`) must be whole numbers. Like
 * src/infrastructure/persistence/repositories/arguments.ts, anything else is
 * reported as the programming error it is, with the same RangeError message.
 */

export function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, received ${String(value)}`);
  }
  return value;
}

export function requireNonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, received ${String(value)}`);
  }
  return value;
}
