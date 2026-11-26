import { randomUUID } from 'node:crypto';
import { type RunningService, startService } from '../../../../src/bootstrap';
import { type AppRole, loadConfig } from '../../../../src/config/app-config';
import type { MetricsRegistry } from '../../../../src/infrastructure/observability/metrics-registry';
import { METRICS_REGISTRY } from '../../../../src/infrastructure/observability/tokens';
import { ensureTestDatabase, testDatabaseUrl } from '../../../support/database';
import type { TestQueues } from '../../../support/sqs';
import { parseSamples, type Sample, sumSamples } from './metrics';

/*
 * The real application (src/bootstrap.ts startService) running inside the test
 * process, against the migrated test database and the queues of one test file.
 * Only the roles a test needs are enabled; timings are shortened through the
 * same environment variables an operator would use.
 *
 * Fault injection is always disabled here: its crash points kill the whole
 * process, which in-process is the test runner itself.
 *
 * Instances log nothing by default; E2E_LOG_LEVEL=warn (or info, debug) prints
 * their JSON logs. Relays and pending-reference workers act on every row of the
 * test database: run this suite on its own database (TEST_DATABASE_URL) when other
 * suites use the same one at the same time.
 */

export const ALL_ROLES: readonly AppRole[] = ['api', 'consumer', 'outbox-relay', 'pending-worker'];

/** Test-friendly defaults; every value can be overridden per service. */
const BASE_ENV: Readonly<Record<string, string>> = Object.freeze({
  NODE_ENV: 'test',
  LOG_LEVEL: process.env['E2E_LOG_LEVEL'] ?? 'silent',
  HOST: '127.0.0.1',
  PORT: '0',
  AUTH_MODE: 'none',
  FAULT_INJECTION: '',
  DB_POOL_MAX: '5',
  DB_LOCK_TIMEOUT_MS: '5000',
  DB_STATEMENT_TIMEOUT_MS: '15000',
  SQS_WAIT_TIME_SECONDS: '1',
  OUTBOX_POLL_INTERVAL_MS: '50',
  OUTBOX_BATCH_SIZE: '50',
  OUTBOX_RETRY_BASE_MS: '200',
  OUTBOX_RETRY_MAX_MS: '1000',
  PENDING_REFERENCE_POLL_INTERVAL_MS: '50',
  PENDING_REFERENCE_BATCH_SIZE: '50',
  PENDING_REFERENCE_MAX_ATTEMPTS: '50',
  PENDING_REFERENCE_BASE_DELAY_MS: '100',
  PENDING_REFERENCE_MAX_DELAY_MS: '400',
  PENDING_REFERENCE_LEASE_MS: '2000',
  METRICS_SAMPLE_INTERVAL_MS: '500',
  SHUTDOWN_GRACE_MS: '5000',
});

export interface E2eServiceOptions {
  /** Short label; the instance id (PostgreSQL application_name) is derived from it. */
  readonly name: string;
  readonly queues: TestQueues;
  readonly roles: readonly AppRole[];
  /** Environment overrides (e.g. DB_LOCK_TIMEOUT_MS). */
  readonly env?: Readonly<Record<string, string>>;
}

const running = new Set<E2eService>();

export class E2eService {
  private stopping: Promise<void> | undefined;

  private constructor(
    readonly instanceId: string,
    readonly roles: readonly AppRole[],
    private readonly service: RunningService,
  ) {}

  static async start(options: E2eServiceOptions): Promise<E2eService> {
    await ensureTestDatabase();
    const instanceId = `e2e-${options.name}-${randomUUID().slice(0, 8)}`;
    const config = loadConfig({
      ...process.env,
      ...BASE_ENV,
      DATABASE_URL: testDatabaseUrl(),
      ...options.queues.env,
      ...options.env,
      INSTANCE_ID: instanceId,
      APP_ROLES: options.roles.join(','),
    });
    const service = new E2eService(instanceId, options.roles, await startService(config));
    running.add(service);
    return service;
  }

  /** Base URL of the HTTP API (the `api` role must be enabled). */
  get url(): string {
    const { url } = this.service;
    if (url === undefined) throw new Error(`${this.instanceId} does not run the api role`);
    return url;
  }

  /** A provider of the running application container (class or injection token). */
  get<T>(token: string | symbol | Function): T {
    return this.service.app.get<T, T>(token);
  }

  /** Current samples of this instance's metrics registry (same data as GET /metrics). */
  async metrics(): Promise<Sample[]> {
    return parseSamples(await this.get<MetricsRegistry>(METRICS_REGISTRY).metrics());
  }

  /** Sum of the samples of `name` whose labels include `labels`. */
  async metric(name: string, labels: Readonly<Record<string, string>> = {}): Promise<number> {
    return sumSamples(await this.metrics(), name, labels);
  }

  /** Graceful shutdown (idempotent), as on SIGTERM. */
  stop(): Promise<void> {
    this.stopping ??= this.service.shutdown('test').finally(() => running.delete(this));
    return this.stopping;
  }
}

/** Gracefully stops every service still running; for afterAll hooks. */
export async function stopAllServices(): Promise<void> {
  await Promise.allSettled([...running].map((service) => service.stop()));
}
