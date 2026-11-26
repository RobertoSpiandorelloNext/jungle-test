import type { Logger } from 'pino';
import type { AppLogger } from '../../application/ports/logger';

/**
 * AppLogger port backed by pino. `fields` become top-level JSON members; the
 * request/message identifiers are added by the root logger's context mixin.
 */
export class PinoAppLogger implements AppLogger {
  constructor(private readonly logger: Logger) {}

  debug(fields: Record<string, unknown>, message: string): void {
    this.logger.debug(fields, message);
  }

  info(fields: Record<string, unknown>, message: string): void {
    this.logger.info(fields, message);
  }

  warn(fields: Record<string, unknown>, message: string): void {
    this.logger.warn(fields, message);
  }

  error(fields: Record<string, unknown>, message: string): void {
    this.logger.error(fields, message);
  }
}
