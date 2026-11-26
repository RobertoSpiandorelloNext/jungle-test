import { describe, expect, test } from 'bun:test';
import { DomainError, InvariantViolationError } from '../../../../src/domain/shared/domain-error';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import {
  type CreateWagerTransactionProps,
  INTERNAL_PROVIDER_ID,
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
  SUBMITTABLE_KINDS,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
  type WagerTransactionValidationCode,
} from '../../../../src/domain/wagering/wager-transaction';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry';
import {
  aWagerTransaction,
  brl,
  cents,
  instant,
  PLAYER_ID,
  SAMPLE_PAYLOAD_HASH,
  thrownBy,
  WALLET_ID,
} from '../../../support/fakes';

const { Bet, Win, Loss, Refund, Rollback, Opening } = WagerTransactionKind;
const { Pending, PendingReference, Processed, Rejected, Failed } = WagerTransactionStatus;

const CREATED_AT = instant('2026-07-29T15:00:00.000Z');
const NEXT_ATTEMPT = instant('2026-07-29T15:00:01.000Z');
const LATER = instant('2026-07-29T15:01:00.000Z');
const REFERENCE_ID = '0192f298-0000-7000-8000-0000000000aa';

function bet(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  return aWagerTransaction({ kind: Bet, externalTransactionId: 'bet-1', ...overrides });
}

function referencing(kind: WagerTransactionKind, overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  return aWagerTransaction({
    kind,
    externalTransactionId: `${kind.toLowerCase()}-1`,
    referenceExternalTransactionId: 'bet-1',
    ...overrides,
  });
}

function pendingReference(kind: WagerTransactionKind = Refund): WagerTransaction {
  const tx = referencing(kind);
  tx.markPendingReference(NEXT_ATTEMPT, brl('1000.00'), CREATED_AT);
  return tx;
}

function processedBet(): WagerTransaction {
  const tx = bet();
  tx.markProcessed(undefined, LATER, brl('975.00'));
  return tx;
}

function rejectedBet(): WagerTransaction {
  const tx = bet();
  tx.reject(FailureCode.InsufficientFunds, LATER, brl('10.00'));
  return tx;
}

function failedRefund(): WagerTransaction {
  const tx = pendingReference();
  tx.fail(FailureCode.ProcessingFailed, LATER);
  return tx;
}

function opening(): WagerTransaction {
  return WagerTransaction.opening({
    id: REFERENCE_ID,
    walletId: WALLET_ID,
    playerId: PLAYER_ID,
    money: brl('1000.00'),
    payloadHash: SAMPLE_PAYLOAD_HASH,
    at: CREATED_AT,
    correlationId: 'corr-opening',
  });
}

function validationCode(overrides: Partial<CreateWagerTransactionProps>): WagerTransactionValidationCode {
  return thrownBy(() => aWagerTransaction(overrides), InvalidWagerTransactionError).code;
}

describe('WagerTransaction', () => {
  describe('create', () => {
    test('starts PENDING with no outcome, no schedule and zero reference attempts', () => {
      const tx = aWagerTransaction();

      expect(tx.status).toBe(Pending);
      expect(tx.kind).toBe(Bet);
      expect(tx.money.toString()).toBe('25.00');
      expect(tx.referenceAttempts).toBe(0);
      expect(tx.updatedAt).toEqual(tx.createdAt);
      expect(tx.isTerminal()).toBe(false);
      expect(tx.processedAt).toBeUndefined();
      expect(tx.failureCode).toBeUndefined();
      expect(tx.resultBalance).toBeUndefined();
      expect(tx.referenceTransactionId).toBeUndefined();
      expect(tx.nextReferenceAttemptAt).toBeUndefined();
    });

    test('refuses the internal OPENING kind', () => {
      expect(validationCode({ kind: Opening })).toBe('KIND_NOT_ALLOWED');
    });

    test('refuses an unknown kind', () => {
      expect(validationCode({ kind: 'JACKPOT' as unknown as WagerTransactionKind })).toBe('KIND_NOT_ALLOWED');
    });

    test.each([[Refund], [Rollback]])('%s requires referenceExternalTransactionId', (kind) => {
      expect(validationCode({ kind, externalTransactionId: 'reversal-1' })).toBe('REFERENCE_REQUIRED');
      expect(validationCode({ kind, externalTransactionId: 'reversal-1', referenceExternalTransactionId: '' })).toBe(
        'REFERENCE_REQUIRED',
      );
    });

    test('BET must not carry a reference', () => {
      expect(validationCode({ kind: Bet, referenceExternalTransactionId: 'bet-0' })).toBe('REFERENCE_NOT_ALLOWED');
    });

    test.each(SUBMITTABLE_KINDS.map((kind) => [kind] as const))(
      '%s refuses an empty reference (it could never be resolved)',
      (kind) => {
        expect(validationCode({ kind, externalTransactionId: 'tx-1', referenceExternalTransactionId: '' })).toBe(
          'REFERENCE_REQUIRED',
        );
      },
    );

    test.each([[Win], [Loss], [Refund], [Rollback]])('%s cannot reference itself', (kind) => {
      expect(validationCode({ kind, externalTransactionId: 'tx-1', referenceExternalTransactionId: 'tx-1' })).toBe(
        'SELF_REFERENCE',
      );
    });

    test.each([[Bet], [Win], [Refund], [Rollback]])('%s requires a positive amount', (kind) => {
      const reference = kind === Bet ? undefined : 'bet-1';
      expect(validationCode({ kind, money: brl('0.00'), referenceExternalTransactionId: reference })).toBe(
        'INVALID_AMOUNT',
      );
      expect(validationCode({ kind, money: cents(-1n), referenceExternalTransactionId: reference })).toBe(
        'INVALID_AMOUNT',
      );
    });

    test('LOSS accepts 0.00 but not a negative amount', () => {
      expect(aWagerTransaction({ kind: Loss, money: brl('0.00') }).money.isZero()).toBe(true);
      expect(validationCode({ kind: Loss, money: cents(-1n) })).toBe('INVALID_AMOUNT');
    });

    test('WIN and LOSS may reference a BET or stand alone', () => {
      for (const kind of [Win, Loss]) {
        expect(referencing(kind).referenceExternalTransactionId).toBe('bet-1');
        expect(aWagerTransaction({ kind }).hasReference()).toBe(false);
      }
    });

    test('checks the reference requirement before the amount', () => {
      expect(validationCode({ kind: Refund, money: brl('0.00') })).toBe('REFERENCE_REQUIRED');
    });

    test('validation errors are domain errors with a machine-readable code', () => {
      const error = thrownBy(() => aWagerTransaction({ kind: Opening }), InvalidWagerTransactionError);

      expect(error).toBeInstanceOf(DomainError);
      expect(error.name).toBe('InvalidWagerTransactionError');
    });

    test('every submittable kind can be created', () => {
      for (const kind of SUBMITTABLE_KINDS) {
        const reference = kind === Bet ? undefined : 'bet-1';
        expect(aWagerTransaction({ kind, referenceExternalTransactionId: reference }).kind).toBe(kind);
      }
      expect(SUBMITTABLE_KINDS).not.toContain(Opening);
    });
  });

  describe('opening factory', () => {
    test('creates the internal OPENING credit already PROCESSED', () => {
      const tx = opening();

      expect(tx.kind).toBe(Opening);
      expect(tx.status).toBe(Processed);
      expect(tx.providerId).toBe(INTERNAL_PROVIDER_ID);
      expect(tx.externalTransactionId).toBe(`opening:${WALLET_ID}`);
      expect(tx.idempotencyKey).toBe(`opening:${WALLET_ID}`);
      expect(tx.roundId).toBe('opening');
      expect(tx.gameId).toBe('wallet-opening');
      expect(tx.walletId).toBe(WALLET_ID);
      expect(tx.playerId).toBe(PLAYER_ID);
      expect(tx.resultBalance?.toString()).toBe('1000.00');
      expect(tx.processedAt).toEqual(CREATED_AT);
      expect(tx.createdAt).toEqual(CREATED_AT);
      expect(tx.correlationId).toBe('corr-opening');
      expect(tx.isTerminal()).toBe(true);
      expect(tx.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    });

    test('requires a positive amount', () => {
      expect(() =>
        WagerTransaction.opening({
          id: REFERENCE_ID,
          walletId: WALLET_ID,
          playerId: PLAYER_ID,
          money: brl('0.00'),
          payloadHash: SAMPLE_PAYLOAD_HASH,
          at: CREATED_AT,
        }),
      ).toThrow(InvariantViolationError);
    });
  });

  describe('valid transitions', () => {
    test('PENDING -> PROCESSED records the outcome and the observed balance', () => {
      const tx = bet();

      tx.markProcessed(undefined, LATER, brl('975.00'));

      expect(tx.status).toBe(Processed);
      expect(tx.processedAt).toEqual(LATER);
      expect(tx.updatedAt).toEqual(LATER);
      expect(tx.resultBalance?.toString()).toBe('975.00');
      expect(tx.referenceTransactionId).toBeUndefined();
      expect(tx.isTerminal()).toBe(true);
    });

    test('PENDING -> PROCESSED stores the resolved reference', () => {
      const tx = referencing(Refund);

      tx.markProcessed(REFERENCE_ID, LATER, brl('1000.00'));

      expect(tx.referenceTransactionId).toBe(REFERENCE_ID);
    });

    test('PENDING -> PENDING_REFERENCE schedules the first attempt without counting it', () => {
      const tx = referencing(Rollback);

      tx.markPendingReference(NEXT_ATTEMPT, brl('1000.00'), CREATED_AT);

      expect(tx.status).toBe(PendingReference);
      expect(tx.isPendingReference()).toBe(true);
      expect(tx.nextReferenceAttemptAt).toEqual(NEXT_ATTEMPT);
      expect(tx.resultBalance?.toString()).toBe('1000.00');
      expect(tx.referenceAttempts).toBe(0);
      expect(tx.isTerminal()).toBe(false);
    });

    test('PENDING -> REJECTED keeps the failure code and the balance observed at that moment', () => {
      const tx = bet();

      tx.reject(FailureCode.InsufficientFunds, LATER, brl('10.00'));

      expect(tx.status).toBe(Rejected);
      expect(tx.failureCode).toBe(FailureCode.InsufficientFunds);
      expect(tx.resultBalance?.toString()).toBe('10.00');
      expect(tx.updatedAt).toEqual(LATER);
      expect(tx.processedAt).toBeUndefined();
      expect(tx.isTerminal()).toBe(true);
    });

    test('PENDING -> FAILED keeps the infrastructure failure code', () => {
      const tx = bet();

      tx.fail(FailureCode.ProcessingFailed, LATER);

      expect(tx.status).toBe(Failed);
      expect(tx.failureCode).toBe(FailureCode.ProcessingFailed);
      expect(tx.isTerminal()).toBe(true);
    });

    test('PENDING_REFERENCE -> PENDING_REFERENCE counts each scheduled attempt', () => {
      const tx = pendingReference();
      const second = instant('2026-07-29T15:00:03.000Z');

      tx.registerReferenceAttempt(NEXT_ATTEMPT, second);
      expect(tx.referenceAttempts).toBe(1);
      expect(tx.nextReferenceAttemptAt).toEqual(second);
      expect(tx.updatedAt).toEqual(NEXT_ATTEMPT);

      tx.registerReferenceAttempt(second, LATER);
      expect(tx.referenceAttempts).toBe(2);
      expect(tx.status).toBe(PendingReference);
    });

    test('PENDING_REFERENCE -> PROCESSED clears the schedule', () => {
      const tx = pendingReference();

      tx.markProcessed(REFERENCE_ID, LATER, brl('1025.00'));

      expect(tx.status).toBe(Processed);
      expect(tx.nextReferenceAttemptAt).toBeUndefined();
      expect(tx.referenceTransactionId).toBe(REFERENCE_ID);
    });

    test('PENDING_REFERENCE -> REJECTED clears the schedule and keeps the last observed balance', () => {
      const tx = pendingReference();

      tx.reject(FailureCode.ReferenceNotFound, LATER);

      expect(tx.status).toBe(Rejected);
      expect(tx.failureCode).toBe(FailureCode.ReferenceNotFound);
      expect(tx.nextReferenceAttemptAt).toBeUndefined();
      expect(tx.resultBalance?.toString()).toBe('1000.00');
    });

    test('PENDING_REFERENCE -> FAILED clears the schedule', () => {
      const tx = pendingReference();

      tx.fail(FailureCode.ProcessingFailed, LATER);

      expect(tx.status).toBe(Failed);
      expect(tx.nextReferenceAttemptAt).toBeUndefined();
    });
  });

  describe('invalid transitions', () => {
    const TERMINAL: readonly (readonly [string, () => WagerTransaction])[] = [
      ['PROCESSED', processedBet],
      ['REJECTED', rejectedBet],
      ['FAILED', failedRefund],
      ['PROCESSED (OPENING)', opening],
    ];
    const ACTIONS: readonly (readonly [string, (tx: WagerTransaction) => void])[] = [
      ['markProcessed', (tx) => tx.markProcessed(tx.requiresReference() ? REFERENCE_ID : undefined, LATER, brl('1.00'))],
      ['markPendingReference', (tx) => tx.markPendingReference(NEXT_ATTEMPT, brl('1.00'), LATER)],
      ['registerReferenceAttempt', (tx) => tx.registerReferenceAttempt(LATER, NEXT_ATTEMPT)],
      ['reject', (tx) => tx.reject(FailureCode.InsufficientFunds, LATER, brl('1.00'))],
      ['fail', (tx) => tx.fail(FailureCode.ProcessingFailed, LATER)],
    ];
    const combinations = TERMINAL.flatMap(([status, make]) =>
      ACTIONS.map(([action, run]) => [status, action, make, run] as const),
    );

    test.each(combinations)('a %s transaction cannot %s (terminal states are final)', (_status, _action, make, run) => {
      const tx = make();
      const before = tx.toState();

      const error = thrownBy(() => run(tx), InvalidTransactionStateError);

      expect(error.code).toBe('INVALID_TRANSACTION_STATE');
      expect(error.message).toContain(`from status ${before.status}`);
      expect(tx.toState()).toEqual(before);
    });

    test('a PENDING transaction cannot register a reference attempt', () => {
      expect(() => referencing(Refund).registerReferenceAttempt(LATER, NEXT_ATTEMPT)).toThrow(
        InvalidTransactionStateError,
      );
    });

    test('a PENDING_REFERENCE transaction cannot be put back to wait (only PENDING can)', () => {
      expect(() => pendingReference().markPendingReference(NEXT_ATTEMPT, brl('1.00'), LATER)).toThrow(
        InvalidTransactionStateError,
      );
    });

    test('a transaction without a reference cannot wait for one', () => {
      expect(() => bet().markPendingReference(NEXT_ATTEMPT, brl('1.00'), LATER)).toThrow(InvariantViolationError);
    });

    test('a reversal cannot be processed without its resolved reference', () => {
      const tx = referencing(Rollback);

      expect(() => tx.markProcessed(undefined, LATER, brl('1.00'))).toThrow(InvariantViolationError);
      expect(tx.status).toBe(Pending);
    });

    test('a transaction without a reference cannot be processed with one', () => {
      expect(() => bet().markProcessed(REFERENCE_ID, LATER, brl('1.00'))).toThrow(InvariantViolationError);
    });

    test('reject only accepts business codes and fail only infrastructure codes', () => {
      const tx = bet();

      expect(() => tx.reject(FailureCode.ProcessingFailed, LATER)).toThrow(InvariantViolationError);
      expect(() => tx.fail(FailureCode.InsufficientFunds, LATER)).toThrow(InvariantViolationError);
      expect(tx.status).toBe(Pending);
      expect(tx.failureCode).toBeUndefined();
    });
  });

  describe('domain queries', () => {
    test.each([
      [Bet, { affectsBalance: true, requiresReference: false, isReversal: false, canBeReferenced: true, referenceable: [] }],
      [Win, { affectsBalance: true, requiresReference: false, isReversal: false, canBeReferenced: true, referenceable: [Bet] }],
      [Loss, { affectsBalance: false, requiresReference: false, isReversal: false, canBeReferenced: false, referenceable: [Bet] }],
      [Refund, { affectsBalance: true, requiresReference: true, isReversal: true, canBeReferenced: true, referenceable: [Bet] }],
      [
        Rollback,
        { affectsBalance: true, requiresReference: true, isReversal: true, canBeReferenced: false, referenceable: [Bet, Win, Refund] },
      ],
    ])('%s', (kind, expected) => {
      const tx = kind === Bet ? bet() : referencing(kind);

      expect({
        affectsBalance: tx.affectsBalance(),
        requiresReference: tx.requiresReference(),
        isReversal: tx.isReversal(),
        canBeReferenced: tx.canBeReferenced(),
        referenceable: [...tx.referenceableKinds()],
      }).toEqual(expected);
    });

    test('OPENING moves the balance but is neither referenceable nor a reversal', () => {
      const tx = opening();

      expect(tx.affectsBalance()).toBe(true);
      expect(tx.requiresReference()).toBe(false);
      expect(tx.canBeReferenced()).toBe(false);
      expect(tx.referenceableKinds()).toEqual([]);
    });

    test('isTerminal is true exactly for PROCESSED, REJECTED and FAILED', () => {
      expect(bet().isTerminal()).toBe(false);
      expect(pendingReference().isTerminal()).toBe(false);
      expect(processedBet().isTerminal()).toBe(true);
      expect(rejectedBet().isTerminal()).toBe(true);
      expect(failedRefund().isTerminal()).toBe(true);
    });

    test('matchesPayload compares the stored payload hash', () => {
      const tx = bet({ payloadHash: 'b'.repeat(64) });

      expect(tx.matchesPayload('b'.repeat(64))).toBe(true);
      expect(tx.matchesPayload('c'.repeat(64))).toBe(false);
    });
  });

  describe('ledgerDirectionFor', () => {
    test.each([
      ['BET debits', bet(), LedgerDirection.Debit],
      ['WIN credits', referencing(Win), LedgerDirection.Credit],
      ['REFUND credits', referencing(Refund), LedgerDirection.Credit],
      ['OPENING credits', opening(), LedgerDirection.Credit],
    ])('%s', (_label, tx, direction) => {
      expect(tx.ledgerDirectionFor()).toBe(direction);
    });

    test.each([
      ['a BET is a CREDIT', bet(), LedgerDirection.Credit],
      ['a WIN is a DEBIT', referencing(Win), LedgerDirection.Debit],
      ['a REFUND is a DEBIT', referencing(Refund), LedgerDirection.Debit],
    ])('ROLLBACK of %s', (_label, reference, direction) => {
      expect(referencing(Rollback).ledgerDirectionFor(reference)).toBe(direction);
    });

    test('ROLLBACK needs the referenced transaction to know its direction', () => {
      expect(() => referencing(Rollback).ledgerDirectionFor()).toThrow(InvariantViolationError);
    });

    test('LOSS never moves the balance', () => {
      expect(() => referencing(Loss).ledgerDirectionFor()).toThrow(InvariantViolationError);
      expect(() => referencing(Rollback).ledgerDirectionFor(referencing(Loss))).toThrow(InvariantViolationError);
    });
  });

  describe('rehydrate and toState', () => {
    test('round-trips every field', () => {
      const tx = pendingReference(Rollback);
      tx.registerReferenceAttempt(NEXT_ATTEMPT, LATER);

      const copy = WagerTransaction.rehydrate(tx.toState());

      expect(copy.toState()).toEqual(tx.toState());
      expect(copy.referenceAttempts).toBe(1);
      expect(copy.status).toBe(PendingReference);
    });

    test('trusts persisted state without re-validating transition rules', () => {
      const state = { ...bet().toState(), status: Processed, processedAt: undefined };

      const tx = WagerTransaction.rehydrate(state);

      expect(tx.status).toBe(Processed);
      expect(tx.processedAt).toBeUndefined();
    });
  });
});
