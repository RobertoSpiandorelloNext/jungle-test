import { type DestinationStream, type Logger, pino } from 'pino';
import { currentLogContext } from '../../shared/log-context';

export const SERVICE_NAME = 'wagering-processor';

export const REDACTION_CENSOR = '[REDACTED]';

/**
 * Credential-bearing fields that must never reach the logs, wherever a caller
 * happens to put them (Node lower-cases header names).
 */
const REDACTED_PATHS: readonly string[] = [
  'authorization',
  'cookie',
  'headers.authorization',
  'headers.cookie',
  'headers["set-cookie"]',
  '*.headers.authorization',
  '*.headers.cookie',
  '*.headers["set-cookie"]',
];

/** Written on every line from `base`. */
const BASE_FIELDS: readonly string[] = ['service', 'instanceId'];

export interface RootLoggerOptions {
  /** pino level name (`fatal` ... `trace`, or `silent`). */
  readonly level: string;
  readonly instanceId: string;
  /** Where JSON lines go; defaults to a synchronous stdout destination. */
  readonly destination?: DestinationStream | undefined;
}

/**
 * Process-wide JSON logger.
 *
 * Every line carries `service`, `instanceId`, an ISO-8601 `time`, the level as a
 * label, and the identifiers of the request or message being handled
 * (correlationId, messageId, transactionId, walletId, providerId), taken from the
 * async log context. Writes are synchronous so lines emitted right before a
 * crash or a fast exit are not lost.
 */
export function createRootLogger(options: RootLoggerOptions): Logger {
  return pino(
    {
      level: options.level,
      base: { service: SERVICE_NAME, instanceId: options.instanceId },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label: string) => ({ level: label }), log: withoutBaseFields },
      // pino merges the call's own fields INTO the object returned here, so it
      // must be a fresh copy: returning the live context would pollute it.
      mixin: () => ({ ...currentLogContext() }),
      redact: { paths: [...REDACTED_PATHS], censor: REDACTION_CENSOR },
    },
    options.destination ?? pino.destination({ dest: 1, sync: true }),
  );
}

/**
 * pino writes `base` ahead of the call's fields without de-duplicating them, and
 * strict JSON consumers (Elasticsearch, for one) reject documents with duplicate
 * keys. A `service` or `instanceId` passed by a caller is therefore dropped: the
 * process identity in `base` is the authoritative one.
 */
function withoutBaseFields(object: Record<string, unknown>): Record<string, unknown> {
  if (!BASE_FIELDS.some((field) => Object.hasOwn(object, field))) return object;
  return Object.fromEntries(Object.entries(object).filter(([key]) => !BASE_FIELDS.includes(key)));
}
