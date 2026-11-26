export const ID_GENERATOR = Symbol('IdGenerator');

export interface IdGenerator {
  /** Returns a new UUID (version 7: time-ordered, index friendly). */
  next(): string;
}

export class UuidV7Generator implements IdGenerator {
  next(): string {
    return Bun.randomUUIDv7();
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}
