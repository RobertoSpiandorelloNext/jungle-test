import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import { currentLogContext, runWithLogContext } from '../../../shared/log-context';
import type { HttpRequest, HttpResponse } from '../http-types';
import { HttpRequestTracker } from './http-request-tracker';

/**
 * First middleware of every route: correlation id, response headers and access
 * log (see HttpRequestTracker), then runs the rest of the request inside an
 * async log context so every log line it produces carries the correlation id.
 */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware<HttpRequest, HttpResponse> {
  constructor(@Inject(HttpRequestTracker) private readonly tracker: HttpRequestTracker) {}

  use(request: HttpRequest, response: HttpResponse, next: (error?: unknown) => void): void {
    const context = this.tracker.begin(request, response);
    runWithLogContext({ correlationId: context.correlationId }, () => {
      context.bindLogContext(currentLogContext());
      next();
    });
  }
}
