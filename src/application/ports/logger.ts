export const APP_LOGGER = Symbol('AppLogger');

/**
 * Structured logger. Fields are merged into the JSON record; contextual ids
 * (correlationId, messageId, transactionId, walletId, providerId) are added by
 * the implementation. Never pass request bodies or monetary amounts.
 */
export interface AppLogger {
  debug(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export const NOOP_LOGGER: AppLogger = Object.freeze({
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
});
