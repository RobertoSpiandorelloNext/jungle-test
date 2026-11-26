import { describe, expect, test } from 'bun:test';
import { canonicalHash, canonicalJson, sha256Hex } from '../../../src/shared/canonical-json';
import { brl } from '../../support/fakes';

describe('canonicalJson', () => {
  test('is independent of key insertion order', () => {
    expect(canonicalJson({ b: 1, a: 2, c: { z: true, y: false } })).toBe(
      canonicalJson({ c: { y: false, z: true }, a: 2, b: 1 }),
    );
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  test('sorts nested objects, including objects inside arrays', () => {
    expect(canonicalJson({ list: [{ b: 1, a: 1 }, { d: 1, c: 1 }] })).toBe('{"list":[{"a":1,"b":1},{"c":1,"d":1}]}');
  });

  test('keeps array order', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
  });

  test('sorts keys by UTF-16 code units, as RFC 8785 requires', () => {
    // U+1F600 is encoded as the surrogate pair D83D DE00, which sorts before U+FB00.
    const value = { 'ﬀ': 1, '\u{1F600}': 2, a: 3, B: 4, _: 5 };

    expect(canonicalJson(value)).toBe('{"B":4,"_":5,"a":3,"\u{1F600}":2,"ﬀ":1}');
  });

  test('emits no insignificant whitespace', () => {
    expect(canonicalJson({ a: [1, { b: 'x y' }] })).toBe('{"a":[1,{"b":"x y"}]}');
  });

  test('omits undefined members, as JSON.stringify does', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
  });

  test('serializes null members as JSON null (RFC 8785)', () => {
    expect(canonicalJson({ a: null })).toBe('{"a":null}');
  });

  test('serializes undefined array items as null, as JSON.stringify does', () => {
    expect(canonicalJson([1, undefined, 2])).toBe('[1,null,2]');
  });

  test('serializes the holes of a sparse array as null, always producing valid JSON', () => {
    const sparse = new Array<unknown>(3);
    sparse[1] = 'x';

    const json = canonicalJson(sparse);

    expect(json).toBe(JSON.stringify(sparse));
    expect(json).toBe('[null,"x",null]');
    expect(JSON.parse(json)).toEqual([null, 'x', null]);
  });

  test('escapes strings exactly like JSON.stringify', () => {
    const tricky = 'quote " backslash \\ newline \n tab \t unicode é';

    expect(canonicalJson({ s: tricky })).toBe(`{"s":${JSON.stringify(tricky)}}`);
  });

  test('serializes finite numbers and booleans', () => {
    expect(canonicalJson({ n: 1.5, i: -2, z: 0, t: true, f: false })).toBe('{"f":false,"i":-2,"n":1.5,"t":true,"z":0}');
  });

  test.each([[Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]])(
    'refuses the non-finite number %p',
    (value) => {
      expect(() => canonicalJson({ value })).toThrow(TypeError);
    },
  );

  test.each([
    ['bigint', 1n],
    ['function', () => 1],
    ['symbol', Symbol('s')],
    ['undefined', undefined],
  ])('refuses values of type %s', (_label, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });

  test('serializes values through toJSON (Money as MoneyProps, Date as ISO string)', () => {
    expect(canonicalJson({ money: brl('25.00') })).toBe('{"money":{"amount":"25.00","currency":"BRL"}}');
    expect(canonicalJson({ at: new Date('2026-07-29T15:00:00.000Z') })).toBe('{"at":"2026-07-29T15:00:00.000Z"}');
  });
});

describe('sha256Hex', () => {
  test('matches the published test vectors', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  test('hashes the UTF-8 bytes of the input', () => {
    expect(sha256Hex('é')).toBe(new Bun.CryptoHasher('sha256').update(new TextEncoder().encode('é')).digest('hex'));
  });
});

describe('canonicalHash', () => {
  test('is the lowercase hex SHA-256 of the canonical JSON', () => {
    const value = { b: [1, 2], a: 'x' };

    expect(canonicalHash(value)).toBe(sha256Hex('{"a":"x","b":[1,2]}'));
    expect(canonicalHash(value)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('gives the same hash for the same content in any key order', () => {
    expect(canonicalHash({ x: 1, y: { b: 2, a: 1 } })).toBe(canonicalHash({ y: { a: 1, b: 2 }, x: 1 }));
  });
});
