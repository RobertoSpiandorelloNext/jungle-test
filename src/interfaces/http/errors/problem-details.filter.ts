import { type ArgumentsHost, Catch, type ExceptionFilter, Inject } from '@nestjs/common';
import { APP_LOGGER, type AppLogger } from '../../../application/ports/logger';
import { LIFECYCLE_STATE, type LifecycleState } from '../../../shared/lifecycle';
import { closeConnectionWhileDraining } from '../context/draining-connection.interceptor';
import type { HttpRequestContext } from '../context/http-request-context';
import { HttpRequestTracker } from '../context/http-request-tracker';
import type { HttpRequest, HttpResponse } from '../http-types';
import {
  type MappedProblem,
  PROBLEM_CONTENT_TYPE,
  type ProblemDetails,
  mapErrorToProblem,
  toProblemDetails,
} from './problem-details';

/**
 * Global exception filter: every error, including the router's 404 and body
 * parser failures, is answered with `application/problem+json` (see
 * mapErrorToProblem). Unexpected failures are logged with their stack; the
 * client only gets a generic message and the correlation id.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  constructor(
    @Inject(HttpRequestTracker) private readonly tracker: HttpRequestTracker,
    @Inject(APP_LOGGER) private readonly logger: AppLogger,
    @Inject(LIFECYCLE_STATE) private readonly lifecycle: LifecycleState,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<HttpRequest>();
    const response = http.getResponse<HttpResponse>();
    const context = this.tracker.begin(request, response);

    const problem = mapErrorToProblem(exception);
    context.recordProblem(problem.code);
    this.report(problem, exception, context);
    this.send(response, problem, toProblemDetails(problem, context.correlationId));
  }

  private report(problem: MappedProblem, exception: unknown, context: HttpRequestContext): void {
    const fields = { ...context.logFields(), status: problem.status, code: problem.code };
    if (problem.severity === 'server') {
      this.logger.error({ ...fields, err: exception }, 'request failed unexpectedly');
    } else if (problem.severity === 'transient') {
      this.logger.warn(
        { ...fields, reason: exception instanceof Error ? exception.message : String(exception) },
        'request failed with a transient error',
      );
    }
  }

  private send(response: HttpResponse, problem: MappedProblem, body: ProblemDetails): void {
    if (response.headersSent) {
      // Too late for a problem document: at least do not leave the client hanging.
      if (!response.writableEnded) response.end();
      return;
    }
    const payload = JSON.stringify(body);
    response.statusCode = problem.status;
    for (const [name, value] of Object.entries(problem.headers)) {
      response.setHeader(name, value);
    }
    closeConnectionWhileDraining(response, this.lifecycle);
    response.setHeader('Content-Type', PROBLEM_CONTENT_TYPE);
    response.setHeader('Content-Length', Buffer.byteLength(payload));
    response.setHeader('Cache-Control', 'no-store');
    response.end(payload);
  }
}
