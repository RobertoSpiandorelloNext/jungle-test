import { type AppLogger } from '../../../src/application/ports/logger';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogRecord {
  readonly level: LogLevel;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** AppLogger double that keeps every structured record in memory. */
export class RecordingLogger implements AppLogger {
  readonly records: LogRecord[] = [];

  debug(fields: Record<string, unknown>, message: string): void {
    this.record('debug', fields, message);
  }

  info(fields: Record<string, unknown>, message: string): void {
    this.record('info', fields, message);
  }

  warn(fields: Record<string, unknown>, message: string): void {
    this.record('warn', fields, message);
  }

  error(fields: Record<string, unknown>, message: string): void {
    this.record('error', fields, message);
  }

  at(level: LogLevel): LogRecord[] {
    return this.records.filter((record) => record.level === level);
  }

  /** First record with exactly this message, if any. */
  find(message: string): LogRecord | undefined {
    return this.records.find((record) => record.message === message);
  }

  clear(): void {
    this.records.length = 0;
  }

  private record(level: LogLevel, fields: Record<string, unknown>, message: string): void {
    this.records.push({ level, message, fields: { ...fields } });
  }
}
