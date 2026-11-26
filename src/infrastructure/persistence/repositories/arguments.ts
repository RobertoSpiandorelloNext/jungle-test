/**
 * Guards values that end up inlined in SQL (LIMIT, intervals). A non-integer
 * would otherwise produce invalid SQL, so it is reported as the programming
 * error it is.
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
