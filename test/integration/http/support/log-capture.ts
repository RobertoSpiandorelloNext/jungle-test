import type { DestinationStream } from 'pino';

export type LogRecord = Readonly<Record<string, unknown>>;

/** In-memory pino destination: one JSON line per write. */
export class LogCapture implements DestinationStream {
  private readonly lines: string[] = [];

  write(line: string): void {
    this.lines.push(line);
  }

  get records(): LogRecord[] {
    return this.lines.map((line) => JSON.parse(line) as LogRecord);
  }

  /** Raw output, to assert that something was never logged. */
  text(): string {
    return this.lines.join('');
  }

  find(predicate: (record: LogRecord) => boolean): LogRecord | undefined {
    return this.records.find(predicate);
  }

  filter(predicate: (record: LogRecord) => boolean): LogRecord[] {
    return this.records.filter(predicate);
  }

  clear(): void {
    this.lines.length = 0;
  }
}

/** Polls until `probe` returns a value (access logs are written when the response ends). */
export async function eventually<T>(probe: () => T | undefined, timeoutMs = 2_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (performance.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await Bun.sleep(5);
  }
}
