import type { LoggerService } from '@nestjs/common';
import type { Level, Logger } from 'pino';

/** A stack frame line ("\n    at fn (file:line:col)"); no backtracking across lines. */
const STACK_TRACE = /\n[ \t]+at /;

/**
 * Routes NestJS framework logs (bootstrap, route mapping, unhandled errors) to
 * pino, so the process emits one JSON log stream (install it with
 * `app.useLogger(app.get(NestPinoLogger))`).
 *
 * Nest calls `log(message, ...params)` with its context (usually a class name)
 * as the last string argument, and `error(message, stack?, context?)`; a logger
 * without a context calls `error(message, stack)`. The context becomes the
 * `context` field, a stack trace the `stack` field, and an object message is
 * merged as structured fields, pino style.
 */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.write('info', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.write('error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.write('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.write('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.write('trace', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.write('fatal', message, optionalParams);
  }

  private write(level: Level, message: unknown, optionalParams: readonly unknown[]): void {
    if (!this.logger.isLevelEnabled(level)) return;

    const params = [...optionalParams];
    const fields: Record<string, unknown> = {};
    const last = params.at(-1);
    if (typeof last === 'string' && !STACK_TRACE.test(last)) {
      fields['context'] = last;
      params.pop();
    }
    const stack = params.findIndex((param) => typeof param === 'string' && STACK_TRACE.test(param));
    if (stack >= 0) {
      fields['stack'] = params[stack];
      params.splice(stack, 1);
    }
    const extra = params.filter((param) => param !== undefined);
    if (extra.length > 0) fields['params'] = extra;

    if (message instanceof Error) {
      this.logger[level]({ ...fields, err: message }, message.message);
    } else if (typeof message === 'object' && message !== null) {
      this.logger[level]({ ...(message as Record<string, unknown>), ...fields });
    } else {
      this.logger[level](fields, String(message));
    }
  }
}
