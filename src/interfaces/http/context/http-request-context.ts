import type { LogContext } from '../../../shared/log-context';

/** Per-request state shared by the middleware, the handlers and the exception filter. */
export class HttpRequestContext {
  private liveLogContext: Readonly<LogContext> | undefined;
  private problem: string | undefined;

  constructor(
    readonly correlationId: string,
    /** `performance.now()` when the request was first seen. */
    readonly startedAt: number,
  ) {}

  /**
   * Keeps a reference to the request's async log context, which handlers enrich
   * (walletId, transactionId, ...) so the access log line carries the same ids.
   */
  bindLogContext(context: Readonly<LogContext> | undefined): void {
    this.liveLogContext = context;
  }

  recordProblem(code: string): void {
    this.problem = code;
  }

  /** Code of the problem document sent for this request, if any. */
  get problemCode(): string | undefined {
    return this.problem;
  }

  /** Identifiers for log lines written outside the request's async context. */
  logFields(): LogContext {
    return { ...this.liveLogContext, correlationId: this.correlationId };
  }
}

const contexts = new WeakMap<object, HttpRequestContext>();

export function httpRequestContextOf(request: object): HttpRequestContext | undefined {
  return contexts.get(request);
}

export function attachHttpRequestContext(request: object, context: HttpRequestContext): void {
  contexts.set(request, context);
}
