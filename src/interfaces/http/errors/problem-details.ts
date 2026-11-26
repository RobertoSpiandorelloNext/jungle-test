import { STATUS_CODES } from 'node:http';
import { HttpException } from '@nestjs/common';
import {
  ApplicationError,
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  InboxConflictError,
  InvalidCursorError,
  PermanentInfrastructureError,
  TransactionNotFoundError,
  type TransientReason,
  TransientInfrastructureError,
  WalletAlreadyExistsError,
  WalletNotFoundError,
} from '../../../application/errors';
import { MoneyOverflowError } from '../../../domain/money/money';
import { DomainError, InvariantViolationError } from '../../../domain/shared/domain-error';
import { InvalidTransactionStateError } from '../../../domain/wagering/wager-transaction';
import { InvalidLedgerEntryError } from '../../../domain/wallet/wallet-ledger-entry';
import { HttpRequestError, RequestValidationError, type ValidationIssue } from './http-errors';

/** RFC 9457 problem document, extended with a stable `code`, `retryable` and the `correlationId`. */
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly retryable: boolean;
  readonly correlationId: string;
  readonly errors?: readonly ValidationIssue[];
}

/**
 * `client`: the request must change (4xx). `transient`: the same request may
 * succeed later (503). `server`: unexpected failure (5xx), logged with details.
 */
export type ProblemSeverity = 'client' | 'transient' | 'server';

export interface MappedProblem {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail: string;
  readonly retryable: boolean;
  readonly severity: ProblemSeverity;
  readonly headers: Readonly<Record<string, string>>;
  readonly errors?: readonly ValidationIssue[];
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';

/** Seconds a client should wait before retrying a 503. */
const RETRY_AFTER_SECONDS = '1';

const INTERNAL_ERROR: MappedProblem = Object.freeze({
  status: 500,
  code: 'INTERNAL_ERROR',
  title: 'Internal server error',
  detail: 'An unexpected error occurred. Quote the correlationId when reporting it.',
  retryable: false,
  severity: 'server',
  headers: {},
});

const GENERIC_TRANSIENT_DETAIL = 'A temporary condition prevented this request; retry the same request later.';

const TRANSIENT_DETAILS: Readonly<Record<TransientReason, string>> = {
  LOCK_TIMEOUT: 'The wallet is busy with concurrent operations; retry the same request shortly.',
  DEADLOCK: 'A concurrent operation conflicted with this request; retry the same request.',
  SERIALIZATION_FAILURE: 'A concurrent operation conflicted with this request; retry the same request.',
  CONCURRENCY_CONFLICT: 'A concurrent operation conflicted with this request; retry the same request.',
  DATABASE_UNAVAILABLE: 'The database is temporarily unavailable; retry the same request later.',
  BROKER_UNAVAILABLE: 'The message broker is temporarily unavailable; retry the same request later.',
};

/** Domain errors that reveal a programming error rather than a bad request. */
const INTERNAL_DOMAIN_ERRORS = [
  InvariantViolationError,
  InvalidTransactionStateError,
  InvalidLedgerEntryError,
  MoneyOverflowError,
] as const;

/** Codes for framework exceptions (router 404, body parser 413, ...). */
const HTTP_EXCEPTION_CODES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'ROUTE_NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  406: 'NOT_ACCEPTABLE',
  408: 'REQUEST_TIMEOUT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'TOO_MANY_REQUESTS',
};

const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

/**
 * Single mapping from errors to HTTP problems, consistent across endpoints:
 * 400 invalid input, 401/403 authentication, 404 unknown resource, 409
 * identity conflicts, 503 (+ Retry-After) transient infrastructure, 500
 * anything unexpected. Internal details never reach the client.
 */
export function mapErrorToProblem(error: unknown): MappedProblem {
  if (error instanceof HttpRequestError) return fromHttpRequestError(error);
  if (error instanceof ApplicationError) return fromApplicationError(error);
  if (error instanceof DomainError) return fromDomainError(error);
  if (error instanceof HttpException) return fromHttpException(error);
  return INTERNAL_ERROR;
}

export function toProblemDetails(problem: MappedProblem, correlationId: string): ProblemDetails {
  return {
    type: problemType(problem.code),
    title: problem.title,
    status: problem.status,
    code: problem.code,
    detail: problem.detail,
    retryable: problem.retryable,
    correlationId,
    ...(problem.errors === undefined ? {} : { errors: problem.errors }),
  };
}

/** Stable, non-dereferenceable identifier of the problem type. */
export function problemType(code: string): string {
  return `urn:wagering:problem:${code.toLowerCase().replaceAll('_', '-')}`;
}

function fromHttpRequestError(error: HttpRequestError): MappedProblem {
  return {
    ...clientProblem(error.status, error.code, error.title, error.message),
    headers: error.headers,
    ...(error instanceof RequestValidationError ? { errors: error.issues } : {}),
  };
}

function fromApplicationError(error: ApplicationError): MappedProblem {
  if (error instanceof InvalidCursorError) {
    return clientProblem(400, error.code, 'Invalid pagination cursor', error.message);
  }
  if (error instanceof WalletNotFoundError) return clientProblem(404, error.code, 'Wallet not found', error.message);
  if (error instanceof TransactionNotFoundError) {
    return clientProblem(404, error.code, 'Transaction not found', error.message);
  }
  if (error instanceof IdempotencyConflictError) {
    return clientProblem(409, error.code, 'Idempotency key conflict', error.message);
  }
  if (error instanceof ExternalTransactionConflictError) {
    return clientProblem(409, error.code, 'External transaction conflict', error.message);
  }
  if (error instanceof WalletAlreadyExistsError) {
    return clientProblem(409, error.code, 'Wallet already exists', error.message);
  }
  if (error instanceof InboxConflictError) return clientProblem(409, error.code, 'Message conflict', error.message);
  if (error instanceof TransientInfrastructureError) return transientProblem(error.reason);
  if (error instanceof PermanentInfrastructureError) return INTERNAL_ERROR;
  // Any other application error: its own retryable flag decides.
  return error.retryable ? transientProblem(undefined) : INTERNAL_ERROR;
}

function fromDomainError(error: DomainError): MappedProblem {
  if (INTERNAL_DOMAIN_ERRORS.some((type) => error instanceof type)) return INTERNAL_ERROR;
  return clientProblem(400, error.code, 'Invalid request', error.message);
}

function fromHttpException(exception: HttpException): MappedProblem {
  const status = exception.getStatus();
  if (status >= 500) {
    return RETRYABLE_HTTP_STATUSES.has(status) ? { ...transientProblem(undefined), status } : { ...INTERNAL_ERROR, status };
  }
  if (status === 400 && bodyParserErrorType(exception.cause) === 'entity.parse.failed') {
    return clientProblem(400, 'MALFORMED_JSON', 'Malformed JSON body', 'The request body is not valid JSON.');
  }
  return {
    ...clientProblem(
      status,
      HTTP_EXCEPTION_CODES[status] ?? `HTTP_${status}`,
      STATUS_CODES[status] ?? 'Request error',
      httpExceptionDetail(exception),
    ),
    retryable: RETRYABLE_HTTP_STATUSES.has(status),
  };
}

function clientProblem(status: number, code: string, title: string, detail: string): MappedProblem {
  return { status, code, title, detail, retryable: false, severity: 'client', headers: {} };
}

function transientProblem(reason: TransientReason | undefined): MappedProblem {
  const lockTimeout = reason === 'LOCK_TIMEOUT';
  return {
    status: 503,
    code: lockTimeout ? 'LOCK_TIMEOUT' : 'SERVICE_UNAVAILABLE',
    title: lockTimeout ? 'Wallet busy' : 'Service temporarily unavailable',
    detail: reason === undefined ? GENERIC_TRANSIENT_DETAIL : TRANSIENT_DETAILS[reason],
    retryable: true,
    severity: 'transient',
    headers: { 'Retry-After': RETRY_AFTER_SECONDS },
  };
}

/** body-parser errors (kept by Nest as `cause`) carry a machine-readable `type`. */
function bodyParserErrorType(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null) return undefined;
  const { type } = cause as { type?: unknown };
  return typeof type === 'string' ? type : undefined;
}

function httpExceptionDetail(exception: HttpException): string {
  const response = exception.getResponse();
  if (typeof response === 'string') return response;
  const { message } = response as { message?: unknown };
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) return message.filter((item): item is string => typeof item === 'string').join('; ');
  return exception.message;
}
