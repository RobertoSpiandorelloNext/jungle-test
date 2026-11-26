import { type MikroORM } from '@mikro-orm/postgresql';
import { type DependencyHealthCheck, type HealthStatus } from '../../application/ports/health-check';
import { describeDatabaseFailure } from './database-errors';

export const DATABASE_HEALTH_CHECK_TIMEOUT_MS = 1_500;

class HealthCheckTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`no answer within ${timeoutMs} ms`);
    this.name = 'HealthCheckTimeoutError';
  }
}

/**
 * Readiness probe of PostgreSQL: `SELECT 1` through the application pool, so a
 * saturated pool is reported too. Never throws and answers within the timeout
 * even when the server does not respond.
 */
export class DatabaseHealthCheck implements DependencyHealthCheck {
  readonly name = 'postgres';

  constructor(
    private readonly orm: MikroORM,
    private readonly timeoutMs: number = DATABASE_HEALTH_CHECK_TIMEOUT_MS,
  ) {}

  async check(): Promise<HealthStatus> {
    const startedAt = performance.now();
    const elapsed = (): number => Math.round(performance.now() - startedAt);
    try {
      await withTimeout(this.orm.em.fork().execute('SELECT 1'), this.timeoutMs);
      return { up: true, latencyMs: elapsed() };
    } catch (error) {
      const description = error instanceof HealthCheckTimeoutError ? error.message : describeDatabaseFailure(error);
      return { up: false, latencyMs: elapsed(), error: description };
    }
  }
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HealthCheckTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
    // The query keeps running when the timeout wins; its outcome no longer matters.
    operation.catch(() => undefined);
  }
}
