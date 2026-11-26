import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureTestDatabase, testDatabaseUrl } from '../../support/database';
import { AppInstance, InstanceCluster, REPO_ROOT } from '../../support/instances';
import { createTestQueues, deleteTestQueues, type TestQueueOptions, type TestQueues } from '../../support/sqs';

/*
 * Multi-process test environment: real application processes (`bun run
 * src/main.ts`) sharing the `wagering_test` database and the unique SQS queues
 * of one test file. Nothing is faked: HTTP goes to the processes, messages go
 * through MiniStack, state is read back from PostgreSQL.
 */

/** Every role, as in production. */
export const ALL_ROLES = 'api,consumer,outbox-relay,pending-worker';
/** Instances must keep `api`: readiness (and therefore start-up) is observed over HTTP. */
export const API_ONLY = 'api';

/**
 * Short intervals so background work (outbox relay, pending references, gauges)
 * happens within a fraction of a second; each test may override any of them.
 */
export const FAST_TIMINGS: Readonly<Record<string, string>> = Object.freeze({
  LOG_LEVEL: 'info',
  DB_POOL_MAX: '10',
  DB_LOCK_TIMEOUT_MS: '10000',
  DB_STATEMENT_TIMEOUT_MS: '30000',
  OUTBOX_POLL_INTERVAL_MS: '100',
  OUTBOX_BATCH_SIZE: '50',
  OUTBOX_RETRY_BASE_MS: '200',
  OUTBOX_RETRY_MAX_MS: '2000',
  PENDING_REFERENCE_POLL_INTERVAL_MS: '100',
  PENDING_REFERENCE_BATCH_SIZE: '50',
  PENDING_REFERENCE_BASE_DELAY_MS: '200',
  PENDING_REFERENCE_MAX_DELAY_MS: '1000',
  PENDING_REFERENCE_MAX_ATTEMPTS: '60',
  PENDING_REFERENCE_LEASE_MS: '3000',
  METRICS_SAMPLE_INTERVAL_MS: '500',
  SHUTDOWN_GRACE_MS: '10000',
});

export interface EnvironmentOptions {
  readonly queues?: TestQueueOptions;
  /** Overrides FAST_TIMINGS (and anything else) for every instance of the environment. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface ConcurrencyEnvironment {
  /** Unique prefix of this environment (instance names, provider ids, external ids). */
  readonly runId: string;
  readonly queues: TestQueues;
  readonly cluster: InstanceCluster;
  /** Environment shared by every instance (database, queues, timings). */
  readonly env: Readonly<Record<string, string>>;
  /** Starts `count` instances in parallel (names `<runId>-<label>-<n>`). */
  start(count: number, label: string, extraEnv?: (index: number) => Record<string, string>): Promise<AppInstance[]>;
  /** Starts one more instance on the same database and queues. */
  add(label: string, extraEnv?: Record<string, string>): Promise<AppInstance>;
  /** Running instance `index` modulo the running ones (round-robin, like a load balancer). */
  pick(index: number): AppInstance;
  /** Running instances, in start order. */
  running(): AppInstance[];
  /** Stops every instance (graceful, killed after `timeoutMs`) and deletes the queues. */
  close(timeoutMs?: number): Promise<void>;
}

/**
 * Creates the unique queues of a test file and an (empty) cluster bound to them
 * and to the migrated test database. Start instances with `start`/`add`.
 */
export async function createEnvironment(label: string, options: EnvironmentOptions = {}): Promise<ConcurrencyEnvironment> {
  await ensureTestDatabase();
  const runId = `${sanitize(label)}-${randomUUID().slice(0, 8)}`;
  const queues = await createTestQueues(`conc-${label}`, {
    maxReceiveCount: 5,
    visibilityTimeoutSeconds: 30,
    waitTimeSeconds: 1,
    consumerConcurrency: 8,
    ...options.queues,
  });
  const env: Record<string, string> = {
    DATABASE_URL: testDatabaseUrl(),
    NODE_ENV: 'test',
    APP_ROLES: ALL_ROLES,
    ...queues.env,
    ...FAST_TIMINGS,
    ...options.env,
  };
  const cluster = new InstanceCluster(env);
  const running = (): AppInstance[] => cluster.members.filter((instance) => instance.isRunning());

  return {
    runId,
    queues,
    cluster,
    env,
    start: (count, instanceLabel, extraEnv) => cluster.start(count, `${runId}-${instanceLabel}`, extraEnv),
    add: (instanceLabel, extraEnv) => cluster.add(`${runId}-${instanceLabel}`, extraEnv),
    pick: (index) => cluster.pick(index),
    running,
    close: async (timeoutMs = 15_000) => {
      try {
        await Promise.all(cluster.members.map((instance) => instance.stop(timeoutMs)));
      } finally {
        await deleteTestQueues(queues);
      }
    },
  };
}

/** Outcome of an instance that is expected to kill itself through FAULT_INJECTION. */
export interface CrashedInstance {
  readonly name: string;
  readonly exitCode: number | null;
  /** stdout + stderr of the process. */
  readonly logs: string;
}

/**
 * Starts an instance armed with a crash point and waits until it is dead. The
 * crash may happen before the instance reports ready (e.g. an outbox relay that
 * finds due rows right away): `AppInstance.start` then fails with "exited during
 * start-up", which is the expected outcome here, not an error.
 * `trigger` runs once the instance is ready (when it got that far).
 */
export async function runUntilCrash(
  environment: ConcurrencyEnvironment,
  label: string,
  extraEnv: Record<string, string>,
  trigger: (instance: AppInstance) => Promise<void>,
  timeoutMs = 60_000,
): Promise<CrashedInstance> {
  const name = `${environment.runId}-${label}`;
  let instance: AppInstance | undefined;
  try {
    instance = await environment.add(label, extraEnv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('exited during start-up')) throw error;
    return { name, exitCode: null, logs: latestLogs(name) };
  }
  await trigger(instance);
  const exitCode = await Promise.race([instance.exited, Bun.sleep(timeoutMs).then(() => 'timeout' as const)]);
  if (exitCode === 'timeout') {
    await instance.kill();
    throw new Error(`${name} was expected to crash but is still running after ${timeoutMs} ms.\n${instance.logs()}`);
  }
  return { name, exitCode, logs: instance.logs(200_000) };
}

/** Logs of the most recent process started under `name` (see AppInstance: test/.logs/<name>-<ts>.log). */
export function latestLogs(name: string): string {
  const directory = join(REPO_ROOT, 'test', '.logs');
  const files = readdirSync(directory)
    .filter((file) => file.startsWith(`${name}-`) && file.endsWith('.log'))
    .sort();
  const latest = files.at(-1);
  if (latest === undefined) return '';
  const read = (path: string): string => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  };
  return `${read(join(directory, latest))}${read(join(directory, `${latest}.err`))}`;
}

/** Full stdout + stderr of a (possibly stopped) instance. */
export function fullLogs(instance: AppInstance): string {
  return instance.logs(5_000_000);
}

/** Parsed JSON log lines of an instance (non-JSON lines are skipped). */
export function logEntries(instance: AppInstance): Array<Record<string, unknown>> {
  return parseLogLines(fullLogs(instance));
}

export function parseLogLines(text: string): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      entries.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // partial line of a killed process
    }
  }
  return entries;
}

function sanitize(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}
