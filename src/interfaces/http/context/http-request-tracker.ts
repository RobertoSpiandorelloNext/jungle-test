import { Inject, Injectable } from '@nestjs/common';
import { APP_LOGGER, type AppLogger } from '../../../application/ports/logger';
import { APP_CONFIG, type AppConfig } from '../../../config/app-config';
import { HttpServerMetrics, UNMATCHED_ROUTE } from '../../../infrastructure/observability/http-server-metrics';
import { ID_GENERATOR, type IdGenerator } from '../../../shared/ids';
import { type HttpRequest, type HttpResponse, headerValue } from '../http-types';
import { HttpRequestContext, attachHttpRequestContext, httpRequestContextOf } from './http-request-context';

export const CORRELATION_ID_HEADER = 'X-Correlation-Id';
export const INSTANCE_ID_HEADER = 'X-Instance-Id';

/** Accepted client correlation ids: visible ASCII, at most 128 characters (the stored column size). */
const CORRELATION_ID = /^[\x21-\x7E]{1,128}$/;
/** Liveness/readiness probes and scrapes are logged at debug level to keep the logs readable. */
const PROBE_ROUTES: ReadonlySet<string> = new Set(['/health/live', '/health/ready', '/metrics']);
const MAX_LOGGED_PATH_LENGTH = 256;

/**
 * Starts tracking a request: resolves its correlation id (client-supplied or
 * a new UUIDv7), echoes it with the instance id in the response headers, and
 * writes exactly one access log line (method, route, status, duration; never
 * bodies) plus the latency metric when the response ends.
 */
@Injectable()
export class HttpRequestTracker {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(APP_LOGGER) private readonly logger: AppLogger,
    @Inject(HttpServerMetrics) private readonly metrics: HttpServerMetrics,
  ) {}

  /**
   * Idempotent: the exception filter calls it too, for requests that failed
   * before the middleware ran (e.g. a body the JSON parser refused).
   */
  begin(request: HttpRequest, response: HttpResponse): HttpRequestContext {
    const existing = httpRequestContextOf(request);
    if (existing !== undefined) return existing;

    const context = new HttpRequestContext(this.correlationIdOf(request), performance.now());
    attachHttpRequestContext(request, context);
    if (!response.headersSent) {
      response.setHeader(CORRELATION_ID_HEADER, context.correlationId);
      response.setHeader(INSTANCE_ID_HEADER, this.config.instanceId);
    }
    this.reportCompletion(request, response, context);
    return context;
  }

  private correlationIdOf(request: HttpRequest): string {
    const received = headerValue(request.headers['x-correlation-id']);
    return received !== undefined && CORRELATION_ID.test(received) ? received : this.ids.next();
  }

  private reportCompletion(request: HttpRequest, response: HttpResponse, context: HttpRequestContext): void {
    let reported = false;
    const report = (): void => {
      if (reported) return;
      reported = true;
      const durationMs = performance.now() - context.startedAt;
      const method = request.method ?? 'UNKNOWN';
      const route = routeTemplate(request);
      const status = response.statusCode;
      this.metrics.observeRequest({ method, route: route ?? UNMATCHED_ROUTE, status }, durationMs / 1000);

      const fields: Record<string, unknown> = {
        ...context.logFields(),
        method,
        route,
        path: requestPath(request),
        status,
        durationMs: Math.round(durationMs * 100) / 100,
      };
      if (context.problemCode !== undefined) fields['code'] = context.problemCode;
      if (!response.writableFinished) fields['aborted'] = true;

      if (route !== null && PROBE_ROUTES.has(route)) {
        this.logger.debug(fields, 'http request');
      } else if (status >= 500) {
        this.logger.warn(fields, 'http request');
      } else {
        this.logger.info(fields, 'http request');
      }
    };
    response.once('finish', report);
    // `close` without `finish`: the client went away before the response ended.
    response.once('close', report);
  }
}

function routeTemplate(request: HttpRequest): string | null {
  const path = request.route?.path;
  return typeof path === 'string' ? path : null;
}

function requestPath(request: HttpRequest): string {
  const url = request.originalUrl ?? request.url ?? '';
  const queryStart = url.indexOf('?');
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  return path.length > MAX_LOGGED_PATH_LENGTH ? `${path.slice(0, MAX_LOGGED_PATH_LENGTH)}...` : path;
}
