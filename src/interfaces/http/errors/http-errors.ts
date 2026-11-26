/** One problem found while validating a request (`path` is relative to the validated part). */
export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

/**
 * Errors detected by the HTTP layer itself, before any use case runs. Each one
 * knows its status and stable code; the problem+json filter renders them.
 */
export abstract class HttpRequestError extends Error {
  abstract readonly status: number;
  abstract readonly code: string;
  abstract readonly title: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }

  /** Extra response headers (e.g. WWW-Authenticate). */
  get headers(): Readonly<Record<string, string>> {
    return {};
  }
}

export class RequestValidationError extends HttpRequestError {
  override readonly status = 400;
  override readonly code = 'VALIDATION_ERROR';
  override readonly title = 'Invalid request';

  constructor(readonly issues: readonly ValidationIssue[]) {
    super('The request is invalid; see "errors" for details.');
  }
}

export class IdempotencyKeyRequiredError extends HttpRequestError {
  override readonly status = 400;
  override readonly code = 'IDEMPOTENCY_KEY_REQUIRED';
  override readonly title = 'Idempotency key required';

  constructor() {
    super('The Idempotency-Key header is required, e.g. "<providerId>:<externalTransactionId>".');
  }
}

export class UnsupportedMediaTypeError extends HttpRequestError {
  override readonly status = 415;
  override readonly code = 'UNSUPPORTED_MEDIA_TYPE';
  override readonly title = 'Unsupported media type';

  constructor() {
    super('Request bodies must be sent as application/json.');
  }
}

/** RFC 6750: `missing` when no credentials were sent, `invalid` when they were refused. */
export type AuthenticationFailure = 'missing' | 'invalid';

export class AuthenticationRequiredError extends HttpRequestError {
  override readonly status = 401;
  override readonly code = 'UNAUTHENTICATED';
  override readonly title = 'Authentication required';

  constructor(readonly failure: AuthenticationFailure) {
    super(
      failure === 'missing'
        ? 'A bearer token issued to the provider is required.'
        : 'The bearer token is invalid or expired.',
    );
  }

  override get headers(): Readonly<Record<string, string>> {
    const challenge = 'Bearer realm="wagering-processor"';
    return { 'WWW-Authenticate': this.failure === 'missing' ? challenge : `${challenge}, error="invalid_token"` };
  }
}

export class ProviderMismatchError extends HttpRequestError {
  override readonly status = 403;
  override readonly code = 'PROVIDER_MISMATCH';
  override readonly title = 'Provider mismatch';

  constructor() {
    super('The authenticated provider cannot act on behalf of another provider.');
  }
}
