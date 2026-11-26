import { expect } from 'bun:test';

/**
 * Asserts that `value` only contains what a stable, versionable JSON payload may
 * carry: strings, finite numbers, booleans, null, arrays and plain objects
 * (no Money, Date, bigint or class instances).
 */
export function expectJsonSafe(value: unknown, path = 'data'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    expect(Number.isFinite(value)).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => expectJsonSafe(item, `${path}[${index}]`));
    return;
  }
  if (typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error(`${path} is not a plain object`);
    }
    for (const [key, nested] of Object.entries(value)) expectJsonSafe(nested, `${path}.${key}`);
    return;
  }
  throw new Error(`${path} is not JSON-safe (${typeof value})`);
}
