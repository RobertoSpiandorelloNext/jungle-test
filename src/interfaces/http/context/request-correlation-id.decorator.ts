import { type ExecutionContext, createParamDecorator } from '@nestjs/common';
import { currentLogContext } from '../../../shared/log-context';
import { httpRequestContextOf } from './http-request-context';

/** Correlation id of the current request (resolved by RequestContextMiddleware). */
export const RequestCorrelationId = createParamDecorator((_data: unknown, context: ExecutionContext): string => {
  const request = context.switchToHttp().getRequest<object>();
  const correlationId = httpRequestContextOf(request)?.correlationId ?? currentLogContext()?.correlationId;
  if (correlationId === undefined) {
    throw new Error('No request context: RequestContextMiddleware must run before the route handlers');
  }
  return correlationId;
});
