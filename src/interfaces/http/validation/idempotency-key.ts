import { type ExecutionContext, createParamDecorator } from '@nestjs/common';
import { idempotencyKeySchema } from '../../contracts/wager-transaction-request';
import { IdempotencyKeyRequiredError, RequestValidationError } from '../errors/http-errors';
import { type HttpRequest, headerValue } from '../http-types';

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/** Missing or empty → 400 IDEMPOTENCY_KEY_REQUIRED; malformed → 400 VALIDATION_ERROR. */
export function parseIdempotencyKey(value: string | undefined): string {
  if (value === undefined || value === '') throw new IdempotencyKeyRequiredError();
  const result = idempotencyKeySchema.safeParse(value);
  if (result.success) return result.data;
  throw new RequestValidationError(
    result.error.issues.map((issue) => ({ path: IDEMPOTENCY_KEY_HEADER, message: issue.message })),
  );
}

/**
 * The validated `Idempotency-Key` header. Validation runs while the argument is
 * extracted, before any pipe, so a missing key is always reported ahead of body
 * validation errors.
 */
export const IdempotencyKey = createParamDecorator((_data: unknown, context: ExecutionContext): string =>
  parseIdempotencyKey(headerValue(context.switchToHttp().getRequest<HttpRequest>().headers['idempotency-key'])),
);
