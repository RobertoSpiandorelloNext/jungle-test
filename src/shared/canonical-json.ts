import { createHash } from 'node:crypto';

/**
 * Deterministic JSON serialization (RFC 8785 style):
 * - object members sorted by key, comparing UTF-16 code units;
 * - no insignificant whitespace;
 * - members whose value is `undefined` are omitted (as JSON.stringify does);
 * - strings escaped by JSON.stringify; only finite numbers are accepted;
 * - values exposing `toJSON()` (e.g. Money) are serialized through it.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite numbers are not allowed');
      return JSON.stringify(value);
    case 'object':
      return serializeObject(value);
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

function serializeObject(value: object): string {
  const withToJson = value as { toJSON?: () => unknown };
  if (typeof withToJson.toJSON === 'function') {
    return canonicalJson(withToJson.toJSON());
  }
  if (Array.isArray(value)) {
    // Array.from visits holes of sparse arrays (as undefined), which serialize as null.
    return `[${Array.from(value, (item: unknown) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${members.join(',')}}`;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** SHA-256 (lowercase hex) of the canonical JSON of `value`. */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
