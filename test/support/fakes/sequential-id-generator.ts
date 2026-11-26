import { type IdGenerator } from '../../../src/shared/ids';

const PREFIX_PATTERN = /^[0-9a-f]{8}$/;

/**
 * Deterministic, UUID-shaped ids (version nibble 7, RFC 4122 variant) that sort in
 * the order they are handed out, like UUIDv7: `<prefix>-0000-7000-8000-<counter in 12 hex digits>`.
 * They are valid input for PostgreSQL `uuid` columns.
 */
export class SequentialIdGenerator implements IdGenerator {
  private counter = 0;
  private readonly handedOut: string[] = [];

  constructor(private readonly prefix = '00000000') {
    if (!PREFIX_PATTERN.test(prefix)) {
      throw new RangeError('The prefix must be 8 lower-case hexadecimal digits');
    }
  }

  /** The id returned by the n-th call (1-based) of a generator with this prefix. */
  static format(prefix: string, n: number): string {
    return `${prefix}-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
  }

  next(): string {
    this.counter += 1;
    const id = SequentialIdGenerator.format(this.prefix, this.counter);
    this.handedOut.push(id);
    return id;
  }

  /** Every id handed out so far, in order. */
  get issued(): readonly string[] {
    return this.handedOut;
  }
}
