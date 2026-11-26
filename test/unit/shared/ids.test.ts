import { describe, expect, test } from 'bun:test';
import { isUuid, UuidV7Generator } from '../../../src/shared/ids';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('UuidV7Generator', () => {
  test('generates RFC 9562 version 7 UUIDs', () => {
    const ids = new UuidV7Generator();

    for (let i = 0; i < 100; i += 1) {
      expect(ids.next()).toMatch(UUID_V7);
    }
  });

  test('ids are unique and time-ordered (index friendly)', () => {
    const ids = new UuidV7Generator();
    const produced = Array.from({ length: 2_000 }, () => ids.next());

    expect(new Set(produced).size).toBe(produced.length);
    expect([...produced].sort()).toEqual(produced);
  });
});

describe('isUuid', () => {
  test.each([
    ['0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1'],
    ['0192F28F-5DC0-7D58-BDB2-814AD6A0F4A1'],
    ['00000000-0000-0000-0000-000000000000'],
  ])('accepts %p', (value) => {
    expect(isUuid(value)).toBe(true);
  });

  test.each([
    [''],
    ['0192f28f5dc07d58bdb2814ad6a0f4a1'],
    ['0192f28f-5dc0-7d58-bdb2-814ad6a0f4a'],
    ['0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1 '],
    ['{0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1}'],
    ['g192f28f-5dc0-7d58-bdb2-814ad6a0f4a1'],
  ])('rejects %p', (value) => {
    expect(isUuid(value)).toBe(false);
  });
});
