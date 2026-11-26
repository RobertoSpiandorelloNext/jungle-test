import { PermanentInfrastructureError } from '../../../../src/application/errors';
import { WagerTransactionKind, WagerTransactionStatus } from '../../../../src/domain/wagering/wager-transaction';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry';
import { isUuid } from '../../../../src/shared/ids';
import {
  type InboxRow,
  isReversalKind,
  type LedgerRow,
  type OutboxRow,
  type ReconciliationRow,
  type TransactionRow,
  type WalletRow,
} from './rows';

/*
 * Schema rules of DESIGN §5/§16 enforced by the in-memory database, so the
 * application code is held to the same constraints as in PostgreSQL. Violations
 * surface the way the real unit of work translates them: a non-retryable
 * PermanentInfrastructureError carrying the constraint name.
 */

/** A CHECK, FOREIGN KEY or trigger rule of the schema was violated. */
export class ConstraintViolationError extends PermanentInfrastructureError {
  constructor(
    readonly constraint: string,
    message: string,
  ) {
    super(message);
  }
}

const CURRENCY = /^[A-Z]{3}$/;
const PAYLOAD_HASH = /^[0-9a-f]{64}$/;
const KINDS: ReadonlySet<string> = new Set(Object.values(WagerTransactionKind));
const STATUSES: ReadonlySet<string> = new Set(Object.values(WagerTransactionStatus));
const TERMINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

export function check(table: string, constraint: string, holds: boolean): void {
  if (!holds) {
    throw new ConstraintViolationError(constraint, `new row for relation "${table}" violates check constraint "${constraint}"`);
  }
}

export function foreignKey(table: string, constraint: string, holds: boolean): void {
  if (!holds) {
    throw new ConstraintViolationError(
      constraint,
      `insert or update on table "${table}" violates foreign key constraint "${constraint}"`,
    );
  }
}

export function trigger(constraint: string, holds: boolean, detail: string): void {
  if (!holds) {
    throw new ConstraintViolationError(constraint, `${constraint}: ${detail}`);
  }
}

/**
 * A malformed value for a `uuid` column makes PostgreSQL refuse the statement
 * (22P02), which the real unit of work reports as a permanent error. Reads by id
 * never get here: the real repositories answer "not found" for a malformed id
 * without querying (see `isUuid` in the in-memory repositories).
 */
export function uuidValue(table: string, column: string, value: string): void {
  if (!isUuid(value)) {
    throw new PermanentInfrastructureError(`invalid input syntax for type uuid: "${value}" (${table}.${column})`);
  }
}

function varchar(table: string, column: string, value: string, max: number): void {
  if (value.length > max) {
    throw new PermanentInfrastructureError(`value too long for type character varying(${max}) (${table}.${column})`);
  }
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function isTerminalStatus(status: WagerTransactionStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function assertWalletRow(row: WalletRow): void {
  const table = 'wallets';
  uuidValue(table, 'id', row.id);
  uuidValue(table, 'player_id', row.playerId);
  check(table, 'ck_wallets_currency', CURRENCY.test(row.currency));
  check(table, 'ck_wallets_balance_non_negative', !row.balance.isNegative());
  check(table, 'ck_wallets_version', positiveInteger(row.version));
  // The balance column has no currency of its own; a differing currency could not be stored.
  check(table, 'wallets_balance_currency_mapping', row.balance.hasCurrency(row.currency));
}

export function assertTransactionRow(row: TransactionRow): void {
  const table = 'wager_transactions';
  uuidValue(table, 'id', row.id);
  uuidValue(table, 'wallet_id', row.walletId);
  uuidValue(table, 'player_id', row.playerId);
  if (row.referenceTransactionId !== undefined) {
    uuidValue(table, 'reference_transaction_id', row.referenceTransactionId);
  }
  varchar(table, 'provider_id', row.providerId, 64);
  varchar(table, 'external_transaction_id', row.externalTransactionId, 128);
  varchar(table, 'idempotency_key', row.idempotencyKey, 255);
  varchar(table, 'round_id', row.roundId, 128);
  varchar(table, 'game_id', row.gameId, 128);
  if (row.referenceExternalTransactionId !== undefined) {
    varchar(table, 'reference_external_transaction_id', row.referenceExternalTransactionId, 128);
  }
  if (row.correlationId !== undefined) varchar(table, 'correlation_id', row.correlationId, 128);

  const reversal = isReversalKind(row.kind);
  const rejectedOrFailed =
    row.status === WagerTransactionStatus.Rejected || row.status === WagerTransactionStatus.Failed;
  check(table, 'ck_wager_tx_payload_hash', PAYLOAD_HASH.test(row.payloadHash));
  check(table, 'ck_wager_tx_kind', KINDS.has(row.kind));
  check(table, 'ck_wager_tx_currency', CURRENCY.test(row.money.currency));
  check(table, 'ck_wager_tx_status', STATUSES.has(row.status));
  check(table, 'ck_wager_tx_reference_attempts', Number.isSafeInteger(row.referenceAttempts) && row.referenceAttempts >= 0);
  check(
    table,
    'ck_wager_tx_amount',
    row.kind === WagerTransactionKind.Loss ? !row.money.isNegative() : row.money.isPositive(),
  );
  check(table, 'ck_wager_tx_reference_required', !reversal || row.referenceExternalTransactionId !== undefined);
  check(
    table,
    'ck_wager_tx_reference_forbidden',
    (row.kind !== WagerTransactionKind.Bet && row.kind !== WagerTransactionKind.Opening) ||
      (row.referenceExternalTransactionId === undefined && row.referenceTransactionId === undefined),
  );
  check(
    table,
    'ck_wager_tx_processed_reversal_resolved',
    row.status !== WagerTransactionStatus.Processed || !reversal || row.referenceTransactionId !== undefined,
  );
  check(table, 'ck_wager_tx_failure_code', rejectedOrFailed === (row.failureCode !== undefined));
  check(table, 'ck_wager_tx_processed_at', (row.status === WagerTransactionStatus.Processed) === (row.processedAt !== undefined));
  check(
    table,
    'ck_wager_tx_pending_schedule',
    (row.status === WagerTransactionStatus.PendingReference) === (row.nextReferenceAttemptAt !== undefined),
  );
  check(table, 'ck_wager_tx_no_self_reference', row.referenceTransactionId !== row.id);
  check(table, 'ck_wager_tx_result_balance', row.resultBalance === undefined || !row.resultBalance.isNegative());
}

const IMMUTABLE_TRANSACTION_COLUMNS: readonly (keyof TransactionRow)[] = [
  'providerId',
  'externalTransactionId',
  'idempotencyKey',
  'payloadHash',
  'walletId',
  'playerId',
  'roundId',
  'gameId',
  'kind',
  'referenceExternalTransactionId',
  'correlationId',
];

/**
 * `trg_wager_tx_guard`: terminal rows and business columns are immutable, there
 * is no way back from PENDING_REFERENCE to PENDING and attempts never decrease.
 */
export function assertTransactionUpdate(current: TransactionRow, next: TransactionRow): void {
  const constraint = 'wager_tx_state_guard';
  trigger(constraint, !isTerminalStatus(current.status), `transaction ${current.id} is ${current.status} and immutable`);
  for (const column of IMMUTABLE_TRANSACTION_COLUMNS) {
    trigger(constraint, current[column] === next[column], `column ${column} of transaction ${current.id} is immutable`);
  }
  trigger(constraint, current.money.equals(next.money), `the amount of transaction ${current.id} is immutable`);
  trigger(
    constraint,
    current.createdAt.getTime() === next.createdAt.getTime(),
    `created_at of transaction ${current.id} is immutable`,
  );
  trigger(
    constraint,
    !(current.status === WagerTransactionStatus.PendingReference && next.status === WagerTransactionStatus.Pending),
    `transaction ${current.id} cannot go back from PENDING_REFERENCE to PENDING`,
  );
  trigger(
    constraint,
    next.referenceAttempts >= current.referenceAttempts,
    `reference attempts of transaction ${current.id} cannot decrease`,
  );
}

/** `trg_wallets_identity_guard`: a wallet keeps its owner, currency and creation time; its version never decreases. */
export function assertWalletUpdate(current: WalletRow, next: WalletRow): void {
  const constraint = 'wallets_identity_guard';
  trigger(
    constraint,
    current.id === next.id &&
      current.playerId === next.playerId &&
      current.currency === next.currency &&
      current.createdAt.getTime() === next.createdAt.getTime(),
    `identity columns of wallet ${current.id} are immutable`,
  );
  trigger(constraint, next.version >= current.version, `version of wallet ${current.id} cannot decrease`);
}

export function assertLedgerRow(row: LedgerRow): void {
  const table = 'wallet_ledger_entries';
  uuidValue(table, 'id', row.id);
  uuidValue(table, 'wallet_id', row.walletId);
  uuidValue(table, 'transaction_id', row.transactionId);
  check(table, 'ck_ledger_direction', row.direction === LedgerDirection.Debit || row.direction === LedgerDirection.Credit);
  check(table, 'ck_ledger_amount_positive', row.money.isPositive());
  check(table, 'ck_ledger_balance_before_non_negative', !row.balanceBefore.isNegative());
  check(table, 'ck_ledger_balance_after_non_negative', !row.balanceAfter.isNegative());
  check(table, 'ck_ledger_wallet_version', positiveInteger(row.walletVersion));
  // One currency column describes the amount and both balances.
  check(
    table,
    'wallet_ledger_entries_currency_mapping',
    row.balanceBefore.hasCurrency(row.money.currency) && row.balanceAfter.hasCurrency(row.money.currency),
  );
  const expectedAfter =
    row.direction === LedgerDirection.Credit ? row.balanceBefore.add(row.money) : row.balanceBefore.subtract(row.money);
  check(table, 'ck_ledger_balanced', expectedAfter.equals(row.balanceAfter));
}

export function assertInboxRow(row: InboxRow): void {
  const table = 'inbox_messages';
  varchar(table, 'consumer_name', row.consumerName, 64);
  varchar(table, 'message_id', row.messageId, 128);
  varchar(table, 'payload_hash', row.payloadHash, 64);
}

export function assertOutboxRow(row: OutboxRow): void {
  const table = 'outbox_messages';
  uuidValue(table, 'id', row.id);
  varchar(table, 'aggregate_id', row.aggregateId, 64);
  varchar(table, 'partition_key', row.partitionKey, 128);
  varchar(table, 'event_type', row.eventType, 64);
  check(table, 'outbox_messages_event_version_integer', Number.isSafeInteger(row.eventVersion));
  check(table, 'ck_outbox_attempts', Number.isSafeInteger(row.attempts) && row.attempts >= 0);
  check(table, 'ck_outbox_schedule', row.publishedAt !== undefined || row.nextAttemptAt !== undefined);
  if (row.lastError !== undefined) varchar(table, 'last_error', row.lastError, 1000);
}

/**
 * `trg_outbox_guard` (`outbox_immutable`): the event is immutable, only its
 * delivery state changes; `published_at` is set once and never changes again,
 * and attempts never decrease.
 */
export function assertOutboxUpdate(current: OutboxRow, next: OutboxRow): void {
  const constraint = 'outbox_immutable';
  trigger(
    constraint,
    current.id === next.id &&
      current.aggregateId === next.aggregateId &&
      current.partitionKey === next.partitionKey &&
      current.eventType === next.eventType &&
      current.eventVersion === next.eventVersion &&
      current.occurredAt.getTime() === next.occurredAt.getTime() &&
      JSON.stringify(current.payload) === JSON.stringify(next.payload),
    `the event of outbox message ${current.id} is immutable`,
  );
  trigger(
    constraint,
    current.publishedAt === undefined || next.publishedAt?.getTime() === current.publishedAt.getTime(),
    `outbox message ${current.id} is already published`,
  );
  trigger(constraint, next.attempts >= current.attempts, `attempts of outbox message ${current.id} cannot decrease`);
}

export function assertReconciliationRow(row: ReconciliationRow): void {
  const table = 'wallet_reconciliations';
  uuidValue(table, 'id', row.id);
  uuidValue(table, 'wallet_id', row.walletId);
  check(
    table,
    'ck_reconciliation_difference',
    row.difference.equals(row.storedBalance.subtract(row.calculatedBalance)),
  );
}
