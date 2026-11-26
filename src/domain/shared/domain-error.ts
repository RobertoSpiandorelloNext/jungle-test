/**
 * Base class for errors raised by domain rules.
 *
 * Every domain error carries a stable, machine-readable `code` so outer layers
 * (HTTP, SQS consumer) can map it without parsing messages.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * Raised when code tries to break an invariant that callers are expected to
 * guarantee. It signals a programming error, never a business outcome.
 */
export class InvariantViolationError extends DomainError {
  override readonly code = 'INVARIANT_VIOLATION';

  constructor(message: string) {
    super(message);
  }
}
