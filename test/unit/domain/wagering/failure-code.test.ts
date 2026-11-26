import { describe, expect, test } from 'bun:test';
import {
  FAILURE_CODES,
  FailureCode,
  isFailureCode,
  isRejectionCode,
} from '../../../../src/domain/wagering/failure-code';

const ALL_CODES: readonly FailureCode[] = Object.values(FailureCode);
const ALL_CODE_NAMES: readonly string[] = ALL_CODES;

describe('FailureCode', () => {
  test('is the documented, stable taxonomy (renaming a code breaks providers)', () => {
    expect([...ALL_CODE_NAMES].sort()).toEqual(
      [
        'BALANCE_LIMIT_EXCEEDED',
        'CURRENCY_MISMATCH',
        'INSUFFICIENT_FUNDS',
        'PLAYER_WALLET_MISMATCH',
        'PROCESSING_FAILED',
        'REFERENCE_ALREADY_REVERSED',
        'REFERENCE_AMOUNT_MISMATCH',
        'REFERENCE_CURRENCY_MISMATCH',
        'REFERENCE_KIND_NOT_ALLOWED',
        'REFERENCE_NOT_FOUND',
        'REFERENCE_NOT_PROCESSED',
        'REFERENCE_PLAYER_MISMATCH',
        'REFERENCE_ROUND_MISMATCH',
        'REFERENCE_WALLET_MISMATCH',
        'REVERSAL_INSUFFICIENT_FUNDS',
      ].sort(),
    );
  });

  test('every code has complete metadata', () => {
    expect(Object.keys(FAILURE_CODES).sort()).toEqual([...ALL_CODE_NAMES].sort());
    for (const code of ALL_CODES) {
      const info = FAILURE_CODES[code];
      expect(['funds', 'ownership', 'reference', 'limit', 'infrastructure']).toContain(info.category);
      expect(['REJECTED', 'FAILED']).toContain(info.status);
      expect(['ABANDON', 'FIX_AND_RESUBMIT', 'MANUAL_REVIEW']).toContain(info.providerAction);
      expect(info.description.trim().length).toBeGreaterThan(10);
    }
  });

  test('only PROCESSING_FAILED is an infrastructure failure; everything else is a business rejection', () => {
    const failed = ALL_CODES.filter((code) => FAILURE_CODES[code].status === 'FAILED');

    expect(failed).toEqual([FailureCode.ProcessingFailed]);
    expect(FAILURE_CODES[FailureCode.ProcessingFailed].category).toBe('infrastructure');
    for (const code of ALL_CODES) {
      expect(isRejectionCode(code)).toBe(code !== FailureCode.ProcessingFailed);
    }
  });

  test('every REFERENCE_* code belongs to the reference category', () => {
    for (const code of ALL_CODES.filter((candidate) => candidate.startsWith('REFERENCE_'))) {
      expect(FAILURE_CODES[code].category).toBe('reference');
    }
  });

  test('a reversal without funds is operationally different from a bet without funds', () => {
    const bet = FAILURE_CODES[FailureCode.InsufficientFunds];
    const reversal = FAILURE_CODES[FailureCode.ReversalInsufficientFunds];

    expect(FailureCode.ReversalInsufficientFunds).not.toBe(FailureCode.InsufficientFunds);
    expect(reversal.providerAction).not.toBe(bet.providerAction);
    expect(reversal.description).not.toBe(bet.description);
  });

  test('isFailureCode recognizes codes and nothing inherited from Object.prototype', () => {
    expect(isFailureCode('INSUFFICIENT_FUNDS')).toBe(true);
    expect(isFailureCode('PROCESSING_FAILED')).toBe(true);
    expect(isFailureCode('insufficient_funds')).toBe(false);
    expect(isFailureCode('toString')).toBe(false);
    expect(isFailureCode('__proto__')).toBe(false);
    expect(isFailureCode('')).toBe(false);
  });

  test('the metadata table cannot be extended or replaced at runtime', () => {
    expect(Object.isFrozen(FAILURE_CODES)).toBe(true);
    expect(Reflect.set(FAILURE_CODES, FailureCode.InsufficientFunds, FAILURE_CODES[FailureCode.ProcessingFailed])).toBe(
      false,
    );
  });
});
