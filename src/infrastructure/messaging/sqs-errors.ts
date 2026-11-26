/*
 * Helpers to inspect errors raised by the AWS SDK. SDK errors are classified by
 * `name` (the modeled exception name, e.g. `QueueDoesNotExist`), never by class,
 * because emulators and transport failures produce plain errors too.
 */

const MAX_DESCRIPTION_LENGTH = 500;

/** Receipt handles that expired or belong to an already deleted message. */
const STALE_RECEIPT_ERRORS = new Set(['ReceiptHandleIsInvalid', 'MessageNotInflight']);

interface ErrorShape {
  readonly name?: unknown;
  readonly message?: unknown;
  readonly code?: unknown;
  readonly errors?: unknown;
}

export function errorName(error: unknown): string {
  const name = (error as ErrorShape | null | undefined)?.name;
  return typeof name === 'string' && name.length > 0 ? name : 'Error';
}

/** `AbortError`: the request was cancelled through its AbortSignal (shutdown or timeout). */
export function isAbortError(error: unknown): boolean {
  return errorName(error) === 'AbortError';
}

/** The receipt handle no longer identifies an in-flight message (deleted or redelivered). */
export function isStaleReceiptError(error: unknown): boolean {
  const name = errorName(error);
  if (STALE_RECEIPT_ERRORS.has(name)) return true;
  const message = (error as ErrorShape | null | undefined)?.message;
  return name.startsWith('InvalidParameterValue') && typeof message === 'string' && message.includes('ReceiptHandle');
}

/**
 * One-line description for logs and outbox `last_error`: name, error code and
 * message. Connection failures surface as an `AggregateError` with an empty
 * message, so the first nested error is used instead.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error) && (typeof error !== 'object' || error === null)) {
    return truncate(String(error));
  }
  const shape = error as ErrorShape;
  const name = errorName(error);
  const code = typeof shape.code === 'string' && shape.code !== name ? shape.code : undefined;
  let message = typeof shape.message === 'string' ? shape.message : '';
  if (message.length === 0 && Array.isArray(shape.errors)) {
    const nested = shape.errors.find((item: unknown) => item instanceof Error && item.message.length > 0) as
      | Error
      | undefined;
    message = nested?.message ?? '';
  }
  const label = code === undefined ? name : `${name} [${code}]`;
  return truncate(message.length > 0 ? `${label}: ${message}` : label);
}

function truncate(text: string): string {
  return text.length > MAX_DESCRIPTION_LENGTH ? `${text.slice(0, MAX_DESCRIPTION_LENGTH - 3)}...` : text;
}
