import { type CallHandler, type ExecutionContext, Inject, Injectable, type NestInterceptor } from '@nestjs/common';
import { type Observable, tap } from 'rxjs';
import { LIFECYCLE_STATE, type LifecycleState } from '../../../shared/lifecycle';
import type { HttpResponse } from '../http-types';

/**
 * Once the instance starts draining, every response asks the client to close
 * its connection (`Connection: close`, RFC 9112 section 9.6). Keep-alive clients
 * and proxies (e.g. an nginx upstream pool) then stop reusing connections to an
 * instance that is about to stop listening, and closing the HTTP server does not
 * wait for those connections to reach their keep-alive timeout. Readiness (503)
 * tells load balancers to stop routing; this tells clients that already hold a
 * connection. Checked when the response is written, so requests that were
 * already in flight when draining started are covered too.
 */
export function closeConnectionWhileDraining(response: HttpResponse, lifecycle: LifecycleState): void {
  if (lifecycle.isDraining() && !response.headersSent) {
    response.setHeader('Connection', 'close');
  }
}

/** Applies closeConnectionWhileDraining to handler responses; ProblemDetailsFilter covers errors. */
@Injectable()
export class DrainingConnectionInterceptor implements NestInterceptor {
  constructor(@Inject(LIFECYCLE_STATE) private readonly lifecycle: LifecycleState) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const response = context.switchToHttp().getResponse<HttpResponse>();
    return next.handle().pipe(tap(() => closeConnectionWhileDraining(response, this.lifecycle)));
  }
}
