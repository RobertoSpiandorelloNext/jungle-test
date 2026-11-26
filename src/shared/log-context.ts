import { AsyncLocalStorage } from 'node:async_hooks';

/** Identifiers attached to every log line emitted while handling one request or message. */
export interface LogContext {
  correlationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
}

const storage = new AsyncLocalStorage<LogContext>();

export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  return storage.run({ ...context }, fn);
}

export function currentLogContext(): Readonly<LogContext> | undefined {
  return storage.getStore();
}

/** Adds identifiers discovered while processing (e.g. the transaction id once created). */
export function enrichLogContext(fields: Partial<LogContext>): void {
  const store = storage.getStore();
  if (store === undefined) return;
  for (const [key, value] of Object.entries(fields) as Array<[keyof LogContext, string | undefined]>) {
    if (value !== undefined) store[key] = value;
  }
}
