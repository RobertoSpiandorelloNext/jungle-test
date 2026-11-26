import type { AppLogger } from '../../../../src/application/ports/logger';

export interface LoggedEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly fields: Record<string, unknown>;
  readonly message: string;
}

/** AppLogger that keeps entries in memory for assertions. */
export class RecordingLogger implements AppLogger {
  readonly entries: LoggedEntry[] = [];

  debug(fields: Record<string, unknown>, message: string): void {
    this.entries.push({ level: 'debug', fields, message });
  }

  info(fields: Record<string, unknown>, message: string): void {
    this.entries.push({ level: 'info', fields, message });
  }

  warn(fields: Record<string, unknown>, message: string): void {
    this.entries.push({ level: 'warn', fields, message });
  }

  error(fields: Record<string, unknown>, message: string): void {
    this.entries.push({ level: 'error', fields, message });
  }

  reasons(): unknown[] {
    return this.entries.map((entry) => entry.fields['reason']).filter((reason) => reason !== undefined);
  }

  clear(): void {
    this.entries.length = 0;
  }
}
