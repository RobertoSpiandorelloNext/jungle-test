import { Money } from '../money/money';
import { DomainError, InvariantViolationError } from '../shared/domain-error';
import { LedgerDirection, oppositeDirection } from '../wallet/wallet-ledger-entry';
import { FailureCode, FAILURE_CODES } from './failure-code';

export enum WagerTransactionKind {
  /** Internal: opening credit of a wallet. Never accepted from API or queue. */
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  /** Accepted, not applied yet. */
  Pending = 'PENDING',
  /** Waiting for the referenced transaction to arrive. */
  PendingReference = 'PENDING_REFERENCE',
  /** Applied (terminal). */
  Processed = 'PROCESSED',
  /** Business rule violation (terminal). */
  Rejected = 'REJECTED',
  /** Permanent infrastructure failure (terminal, auditable). */
  Failed = 'FAILED',
}

/** Kinds a provider may submit through HTTP or SQS. */
export const SUBMITTABLE_KINDS = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
] as const;
export type SubmittableKind = (typeof SUBMITTABLE_KINDS)[number];

/** Provider id reserved for internal transactions; it cannot match the public providerId format. */
export const INTERNAL_PROVIDER_ID = '__internal__';

const TERMINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

/** Which kinds each operation may reference. Absent key = no reference accepted. */
const REFERENCEABLE_KINDS: Readonly<Partial<Record<WagerTransactionKind, readonly WagerTransactionKind[]>>> = {
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Refund,
  ],
};

export type WagerTransactionValidationCode =
  | 'KIND_NOT_ALLOWED'
  | 'REFERENCE_REQUIRED'
  | 'REFERENCE_NOT_ALLOWED'
  | 'SELF_REFERENCE'
  | 'INVALID_AMOUNT';

export class InvalidWagerTransactionError extends DomainError {
  constructor(
    override readonly code: WagerTransactionValidationCode,
    message: string,
  ) {
    super(message);
  }
}

export class InvalidTransactionStateError extends DomainError {
  override readonly code = 'INVALID_TRANSACTION_STATE';

  constructor(transactionId: string, from: WagerTransactionStatus, action: string) {
    super(`Transaction ${transactionId} cannot ${action} from status ${from}`);
  }
}

export interface CreateWagerTransactionProps {
  readonly id: string;
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: WagerTransactionKind;
  readonly money: Money;
  readonly referenceExternalTransactionId?: string;
  readonly correlationId?: string;
  readonly createdAt: Date;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  readonly status: WagerTransactionStatus;
  readonly referenceTransactionId?: string;
  readonly failureCode?: FailureCode;
  readonly processedAt?: Date;
  /** Balance observed when the outcome was decided; returned verbatim on replay. */
  readonly resultBalance?: Money;
  readonly referenceAttempts: number;
  readonly nextReferenceAttemptAt?: Date;
  readonly updatedAt: Date;
}

export interface OpeningTransactionProps {
  readonly id: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly money: Money;
  readonly payloadHash: string;
  readonly at: Date;
  readonly correlationId?: string;
}

/**
 * A provider operation (or the internal opening credit) and its processing state.
 *
 * Transitions (anything else throws InvalidTransactionStateError):
 *   PENDING           -> PROCESSED | PENDING_REFERENCE | REJECTED | FAILED
 *   PENDING_REFERENCE -> PROCESSED | PENDING_REFERENCE (new attempt) | REJECTED | FAILED
 *   PROCESSED, REJECTED, FAILED are terminal.
 */
export class WagerTransaction {
  private constructor(
    readonly id: string,
    readonly providerId: string,
    readonly externalTransactionId: string,
    readonly idempotencyKey: string,
    readonly payloadHash: string,
    readonly walletId: string,
    readonly playerId: string,
    readonly roundId: string,
    readonly gameId: string,
    readonly kind: WagerTransactionKind,
    readonly money: Money,
    /** Id at the provider, not the internal id. */
    readonly referenceExternalTransactionId: string | undefined,
    readonly correlationId: string | undefined,
    readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _updatedAt: Date,
    private _referenceAttempts: number,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _processedAt?: Date,
    private _resultBalance?: Money,
    private _nextReferenceAttemptAt?: Date,
  ) {}

  /** New provider transaction in PENDING. Validates the reference requirement per kind. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    const { kind, money } = props;
    if (kind === WagerTransactionKind.Opening || !SUBMITTABLE_KINDS.includes(kind as SubmittableKind)) {
      throw new InvalidWagerTransactionError('KIND_NOT_ALLOWED', `Kind ${String(kind)} cannot be submitted`);
    }
    const reference = props.referenceExternalTransactionId;
    if (reference?.length === 0) {
      throw new InvalidWagerTransactionError('REFERENCE_REQUIRED', 'referenceExternalTransactionId must not be empty');
    }
    const requiresReference = kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
    if (requiresReference && (reference === undefined || reference.length === 0)) {
      throw new InvalidWagerTransactionError('REFERENCE_REQUIRED', `${kind} requires referenceExternalTransactionId`);
    }
    if (reference !== undefined && REFERENCEABLE_KINDS[kind] === undefined) {
      throw new InvalidWagerTransactionError('REFERENCE_NOT_ALLOWED', `${kind} must not reference another transaction`);
    }
    if (reference !== undefined && reference === props.externalTransactionId) {
      throw new InvalidWagerTransactionError('SELF_REFERENCE', 'A transaction cannot reference itself');
    }
    const amountIsValid = kind === WagerTransactionKind.Loss ? !money.isNegative() : money.isPositive();
    if (!amountIsValid) {
      throw new InvalidWagerTransactionError(
        'INVALID_AMOUNT',
        kind === WagerTransactionKind.Loss ? 'LOSS amount must not be negative' : `${kind} amount must be positive`,
      );
    }
    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      kind,
      money,
      reference,
      props.correlationId,
      props.createdAt,
      WagerTransactionStatus.Pending,
      props.createdAt,
      0,
    );
  }

  /** Internal OPENING credit, created already PROCESSED in the wallet-creation transaction. */
  static opening(props: OpeningTransactionProps): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new InvariantViolationError('OPENING transactions require a positive amount');
    }
    const externalId = `opening:${props.walletId}`;
    return new WagerTransaction(
      props.id,
      INTERNAL_PROVIDER_ID,
      externalId,
      externalId,
      props.payloadHash,
      props.walletId,
      props.playerId,
      'opening',
      'wallet-opening',
      WagerTransactionKind.Opening,
      props.money,
      undefined,
      props.correlationId,
      props.at,
      WagerTransactionStatus.Processed,
      props.at,
      0,
      undefined,
      undefined,
      props.at,
      props.money,
      undefined,
    );
  }

  /** Reconstruction from persistence: no transition rule is re-validated. */
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.correlationId,
      state.createdAt,
      state.status,
      state.updatedAt,
      state.referenceAttempts,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
      state.resultBalance,
      state.nextReferenceAttemptAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  get resultBalance(): Money | undefined {
    return this._resultBalance;
  }

  get referenceAttempts(): number {
    return this._referenceAttempts;
  }

  get nextReferenceAttemptAt(): Date | undefined {
    return this._nextReferenceAttemptAt;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  // ---- transitions -------------------------------------------------------

  markProcessed(referenceTransactionId: string | undefined, at: Date, resultBalance: Money): void {
    this.assertNotTerminal('be processed');
    if (this.requiresReference() && referenceTransactionId === undefined) {
      throw new InvariantViolationError(`${this.kind} can only be processed with a resolved reference`);
    }
    if (referenceTransactionId !== undefined && this.referenceExternalTransactionId === undefined) {
      throw new InvariantViolationError('cannot resolve a reference the transaction does not carry');
    }
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
    this._resultBalance = resultBalance;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  markPendingReference(nextAttemptAt: Date, observedBalance: Money, at: Date): void {
    if (this._status !== WagerTransactionStatus.Pending) {
      throw new InvalidTransactionStateError(this.id, this._status, 'wait for its reference');
    }
    if (this.referenceExternalTransactionId === undefined) {
      throw new InvariantViolationError('only transactions with a reference can wait for it');
    }
    this._status = WagerTransactionStatus.PendingReference;
    this._nextReferenceAttemptAt = nextAttemptAt;
    this._resultBalance = observedBalance;
    this._updatedAt = at;
  }

  /** A scheduled resolution attempt found no reference yet; schedule the next one. */
  registerReferenceAttempt(at: Date, nextAttemptAt: Date): void {
    if (this._status !== WagerTransactionStatus.PendingReference) {
      throw new InvalidTransactionStateError(this.id, this._status, 'register a reference attempt');
    }
    this._referenceAttempts += 1;
    this._nextReferenceAttemptAt = nextAttemptAt;
    this._updatedAt = at;
  }

  reject(code: FailureCode, at: Date, observedBalance?: Money): void {
    this.assertNotTerminal('be rejected');
    if (FAILURE_CODES[code].status !== 'REJECTED') {
      throw new InvariantViolationError(`${code} is not a business rejection code`);
    }
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._resultBalance = observedBalance ?? this._resultBalance;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  fail(code: FailureCode, at: Date): void {
    this.assertNotTerminal('fail');
    if (FAILURE_CODES[code].status !== 'FAILED') {
      throw new InvariantViolationError(`${code} is not an infrastructure failure code`);
    }
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  // ---- domain queries ----------------------------------------------------

  isTerminal(): boolean {
    return TERMINAL_STATUSES.has(this._status);
  }

  isPendingReference(): boolean {
    return this._status === WagerTransactionStatus.PendingReference;
  }

  /** LOSS records an outcome without moving money. */
  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  hasReference(): boolean {
    return this.referenceExternalTransactionId !== undefined;
  }

  isReversal(): boolean {
    return this.requiresReference();
  }

  /** Kinds this transaction may reference (empty when it cannot reference anything). */
  referenceableKinds(): readonly WagerTransactionKind[] {
    return REFERENCEABLE_KINDS[this.kind] ?? [];
  }

  /** BET, WIN and REFUND can be referenced by other transactions. */
  canBeReferenced(): boolean {
    return (
      this.kind === WagerTransactionKind.Bet ||
      this.kind === WagerTransactionKind.Win ||
      this.kind === WagerTransactionKind.Refund
    );
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
      case WagerTransactionKind.Opening:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback:
        if (reference === undefined) {
          throw new InvariantViolationError('ROLLBACK direction depends on the referenced transaction');
        }
        return oppositeDirection(reference.ledgerDirectionFor());
      case WagerTransactionKind.Loss:
        throw new InvariantViolationError('LOSS does not move the balance');
    }
  }

  toState(): WagerTransactionState {
    return {
      id: this.id,
      providerId: this.providerId,
      externalTransactionId: this.externalTransactionId,
      idempotencyKey: this.idempotencyKey,
      payloadHash: this.payloadHash,
      walletId: this.walletId,
      playerId: this.playerId,
      roundId: this.roundId,
      gameId: this.gameId,
      kind: this.kind,
      money: this.money,
      referenceExternalTransactionId: this.referenceExternalTransactionId,
      correlationId: this.correlationId,
      createdAt: this.createdAt,
      status: this._status,
      referenceTransactionId: this._referenceTransactionId,
      failureCode: this._failureCode,
      processedAt: this._processedAt,
      resultBalance: this._resultBalance,
      referenceAttempts: this._referenceAttempts,
      nextReferenceAttemptAt: this._nextReferenceAttemptAt,
      updatedAt: this._updatedAt,
    };
  }

  private assertNotTerminal(action: string): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(this.id, this._status, action);
    }
  }
}
