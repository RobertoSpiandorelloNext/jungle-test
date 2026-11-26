import { DriverException } from '@mikro-orm/core';
import {
  ApplicationError,
  PermanentInfrastructureError,
  TransientInfrastructureError,
  type TransientReason,
  UniqueViolationError,
} from '../../application/errors';
import { DomainError } from '../../domain/shared/domain-error';

/*
 * The single place where driver errors become application errors.
 *
 * Errors are classified by SQLSTATE (`code`) and constraint name, never by
 * class: MikroORM converts statement errors into DriverException subclasses,
 * but errors raised at COMMIT (deferred constraint triggers, serialization
 * failures) arrive as raw `pg` errors and lock timeouts as a plain
 * DriverException. Both carry the server fields, which is what matters here.
 */

/** SQLSTATE codes the persistence layer reacts to. */
export const SqlState = {
  RestrictViolation: '23001',
  NotNullViolation: '23502',
  ForeignKeyViolation: '23503',
  UniqueViolation: '23505',
  CheckViolation: '23514',
  SerializationFailure: '40001',
  DeadlockDetected: '40P01',
  TooManyConnections: '53300',
  LockNotAvailable: '55P03',
  QueryCanceled: '57014',
  AdminShutdown: '57P01',
  CrashShutdown: '57P02',
  CannotConnectNow: '57P03',
} as const;

/** Classes defined by PostgreSQL (appendix A); anything else is not a server SQLSTATE. */
const SQLSTATE_PATTERN = /^(0[0-9A-Z]|[2-5][0-9A-Z]|72|F0|HV|P0|XX)[0-9A-Z]{3}$/;

/** Socket-level failures reported by the runtime while connecting or talking to the server. */
const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EADDRNOTAVAIL',
  'ConnectionRefused',
  'ConnectionClosed',
  'ERR_SOCKET_CLOSED',
]);

/** Driver/pool failures that carry no code at all (`pg`, `pg-pool`, kysely). */
const CONNECTION_ERROR_MESSAGES = [
  /timeout exceeded when trying to connect/i,
  /connection terminated/i,
  /connection timeout/i,
  /query read timeout/i,
  /connection error and is not queryable/i,
  /client was closed and is not queryable/i,
  /cannot use a pool after calling end on the pool/i,
  /driver has already been destroyed/i,
];

const UNAVAILABLE_SQLSTATES = new Set<string>([
  SqlState.QueryCanceled,
  SqlState.AdminShutdown,
  SqlState.CrashShutdown,
  SqlState.CannotConnectNow,
  SqlState.TooManyConnections,
]);

const TRANSIENT_SQLSTATES: Readonly<Record<string, { reason: TransientReason; message: string }>> = {
  [SqlState.DeadlockDetected]: { reason: 'DEADLOCK', message: 'Deadlock detected; the transaction was rolled back' },
  [SqlState.SerializationFailure]: {
    reason: 'SERIALIZATION_FAILURE',
    message: 'Concurrent update prevented serialization; the transaction was rolled back',
  },
  [SqlState.LockNotAvailable]: { reason: 'LOCK_TIMEOUT', message: 'Timed out waiting for a row lock' },
};

/** Server and runtime details extracted from a driver error and its causes. */
export interface DatabaseErrorDetails {
  /** SQLSTATE sent by the server, e.g. `23505`. */
  readonly sqlState?: string | undefined;
  /** Constraint (or unique index) named by the server or by a trigger `RAISE ... CONSTRAINT`. */
  readonly constraint?: string | undefined;
  readonly table?: string | undefined;
  /** Runtime error code of a socket failure, e.g. `ECONNREFUSED`. */
  readonly systemCode?: string | undefined;
  readonly connectionFailure: boolean;
}

interface ErrorShape {
  readonly code?: unknown;
  readonly constraint?: unknown;
  readonly table?: unknown;
  readonly message?: unknown;
  readonly cause?: unknown;
  readonly errors?: unknown;
}

const MAX_INSPECTED_ERRORS = 8;

/**
 * Returns the database details of `error`, or `null` when it is not a database
 * or connection error (programming errors and application errors are left alone).
 */
export function inspectDatabaseError(error: unknown): DatabaseErrorDetails | null {
  const chain = errorChain(error);
  const server = findCode(chain, (code) => SQLSTATE_PATTERN.test(code));
  const socket = findCode(chain, (code) => CONNECTION_ERROR_CODES.has(code));
  const messageMatches = chain.some((item) => isConnectionMessage(item.message));
  const isDriverError = chain.some((item) => item instanceof DriverException);
  if (server === undefined && socket === undefined && !messageMatches && !isDriverError) return null;

  const sqlState = server?.code;
  return {
    sqlState,
    constraint: stringField(server?.source.constraint),
    table: stringField(server?.source.table),
    systemCode: socket?.code,
    connectionFailure:
      socket !== undefined ||
      messageMatches ||
      (sqlState !== undefined && (sqlState.startsWith('08') || UNAVAILABLE_SQLSTATES.has(sqlState))),
  };
}

/** Name of the unique constraint (or unique index) violated by `error`, if that is what happened. */
export function violatedUniqueConstraint(error: unknown): string | undefined {
  const details = inspectDatabaseError(error);
  return details?.sqlState === SqlState.UniqueViolation ? details.constraint : undefined;
}

/**
 * Maps a driver error to the application error taxonomy:
 * - 23505 → UniqueViolationError(constraint), resolved by callers that re-read;
 * - 40P01 / 40001 / 55P03 → TransientInfrastructureError (deadlock, serialization, lock timeout);
 * - connection failures, server shutdown, too many connections, statement timeout (57014)
 *   → TransientInfrastructureError('DATABASE_UNAVAILABLE');
 * - anything else (integrity violations raised by constraints or triggers, syntax
 *   errors...) → PermanentInfrastructureError: retrying cannot fix a bug.
 * ApplicationError/DomainError instances and non-database errors are returned untouched.
 */
export function translateDatabaseError(error: unknown): unknown {
  if (error instanceof ApplicationError || error instanceof DomainError) return error;
  const details = inspectDatabaseError(error);
  if (details === null) return error;
  return classify(details, error);
}

/** Short, value-free description for health checks and logs. */
export function describeDatabaseFailure(error: unknown): string {
  const details = inspectDatabaseError(error);
  if (details?.sqlState !== undefined) return `SQLSTATE ${details.sqlState}`;
  if (details?.systemCode !== undefined) return details.systemCode;
  if (error instanceof Error) return error.message.length > 0 ? truncate(error.message) : error.name;
  return truncate(String(error));
}

function classify(details: DatabaseErrorDetails, cause: unknown): ApplicationError {
  const { sqlState, constraint } = details;
  if (sqlState === SqlState.UniqueViolation) {
    return new UniqueViolationError(constraint ?? 'unknown', { cause });
  }
  const transient = sqlState === undefined ? undefined : TRANSIENT_SQLSTATES[sqlState];
  if (transient !== undefined) {
    return new TransientInfrastructureError(transient.reason, `${transient.message} (SQLSTATE ${sqlState})`, { cause });
  }
  if (details.connectionFailure) {
    const label = sqlState === undefined ? (details.systemCode ?? 'connection failure') : `SQLSTATE ${sqlState}`;
    return new TransientInfrastructureError('DATABASE_UNAVAILABLE', `Database unavailable (${label})`, { cause });
  }
  return new PermanentInfrastructureError(permanentMessage(details), { cause });
}

function permanentMessage({ sqlState, constraint, table }: DatabaseErrorDetails): string {
  const facts = [
    sqlState === undefined ? undefined : `SQLSTATE ${sqlState}`,
    constraint === undefined ? undefined : `constraint ${constraint}`,
    table === undefined ? undefined : `table ${table}`,
  ].filter((fact): fact is string => fact !== undefined);
  const subject = sqlState?.startsWith('23') === true ? 'Integrity constraint violated' : 'Database rejected the operation';
  return facts.length === 0 ? subject : `${subject} (${facts.join(', ')})`;
}

/** The error, its `cause` chain and the members of AggregateErrors, breadth first and bounded. */
function errorChain(error: unknown): ErrorShape[] {
  const chain: ErrorShape[] = [];
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0 && chain.length < MAX_INSPECTED_ERRORS) {
    const current = toErrorShape(pending.shift());
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    chain.push(current);
    pending.push(current.cause);
    if (Array.isArray(current.errors)) pending.push(...current.errors);
  }
  return chain;
}

function toErrorShape(value: unknown): ErrorShape | undefined {
  return typeof value === 'object' && value !== null ? value : undefined;
}

function findCode(
  chain: readonly ErrorShape[],
  accept: (code: string) => boolean,
): { readonly code: string; readonly source: ErrorShape } | undefined {
  for (const source of chain) {
    const { code } = source;
    if (typeof code === 'string' && accept(code)) return { code, source };
  }
  return undefined;
}

function isConnectionMessage(message: unknown): boolean {
  return typeof message === 'string' && CONNECTION_ERROR_MESSAGES.some((pattern) => pattern.test(message));
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function truncate(text: string): string {
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}
