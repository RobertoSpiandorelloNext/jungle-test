/*
 * Configuration of the load test, read from environment variables so that
 * `bun run test:load` works with no arguments and every knob can be changed
 * from the shell (e.g. `DURATION_S=20 HOT_SHARE=0.8 bun run test:load`).
 */

export const OPERATION_KINDS = ['BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];
export const ACTIONS = [...OPERATION_KINDS, 'DUPLICATE'] as const;
export type Action = (typeof ACTIONS)[number];

export interface LoadConfig {
  /** Name of the scenario; the report keeps the latest run of every profile. */
  readonly profile: string;
  readonly durationS: number;
  readonly warmupS: number;
  /** Closed-loop workers (each sends its next request as soon as the previous one ends). */
  readonly concurrency: number;
  /** Optional pacing: total requests per second spread over the workers (latency measured from the scheduled start). */
  readonly targetRps: number | undefined;
  readonly wallets: number;
  readonly hotWallets: number;
  /** Share of the operations aimed at the hot wallets (lock contention). */
  readonly hotShare: number;
  /** Share of the cold wallets opened with a small balance (they run dry: INSUFFICIENT_FUNDS rejections). */
  readonly lowBalanceShare: number;
  readonly initialBalance: string;
  readonly lowInitialBalance: string;
  /** Share of the operations sent through the SQS wager queue instead of HTTP. */
  readonly sqsShare: number;
  /** Relative weights of the actions (normalized). */
  readonly mix: Readonly<Record<Action, number>>;
  readonly instances: number;
  /** Already running stack (comma-separated base URLs); no instance is started when set. */
  readonly targetUrls: readonly string[] | undefined;
  /** Read-only access to the database of an external stack (TARGET_URLS mode). */
  readonly externalDatabaseUrl: string | undefined;
  /** Downstream consumers draining the integration-events queue (0 disables them). */
  readonly eventsConsumers: number;
  readonly seed: number;
  readonly requestTimeoutMs: number;
  readonly drainTimeoutS: number;
  /** Measure the SQS emulator alone (SendMessageBatch capacity) before the run. */
  readonly calibrateSqs: boolean;
  /** Reuse wagering_load instead of recreating it. */
  readonly reuseDatabase: boolean;
  /** Keep the instance log files of a successful run (failed runs always keep them). */
  readonly keepLogs: boolean;
  /** Environment of the spawned instances (production-like defaults + INSTANCE_ENV_* overrides). */
  readonly instanceEnv: Readonly<Record<string, string>>;
}

export const DEFAULT_MIX: Readonly<Record<Action, number>> = Object.freeze({
  BET: 55,
  WIN: 20,
  LOSS: 5,
  REFUND: 5,
  ROLLBACK: 5,
  DUPLICATE: 10,
});

/**
 * Settings of the spawned instances. They follow the production defaults of
 * src/config/app-config.ts and docker-compose.yml, except the long-poll wait
 * (1 s, so shutdown is quick) and the gauge sampling interval (1 s, so the
 * outbox-lag gauge is fresh when scraped).
 */
const INSTANCE_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  NODE_ENV: 'production',
  LOG_LEVEL: 'info',
  APP_ROLES: 'api,consumer,outbox-relay,pending-worker',
  DB_POOL_MAX: '10',
  DB_LOCK_TIMEOUT_MS: '3000',
  DB_STATEMENT_TIMEOUT_MS: '15000',
  OUTBOX_POLL_INTERVAL_MS: '250',
  OUTBOX_BATCH_SIZE: '50',
  OUTBOX_RETRY_BASE_MS: '500',
  OUTBOX_RETRY_MAX_MS: '60000',
  PENDING_REFERENCE_POLL_INTERVAL_MS: '500',
  PENDING_REFERENCE_BATCH_SIZE: '50',
  PENDING_REFERENCE_MAX_ATTEMPTS: '10',
  PENDING_REFERENCE_BASE_DELAY_MS: '1000',
  PENDING_REFERENCE_MAX_DELAY_MS: '60000',
  PENDING_REFERENCE_LEASE_MS: '30000',
  METRICS_SAMPLE_INTERVAL_MS: '1000',
  SHUTDOWN_GRACE_MS: '15000',
});

/** SQS consumer settings of the spawned instances (production defaults, 1 s long poll). */
export const CONSUMER_DEFAULTS = Object.freeze({
  maxReceiveCount: 5,
  visibilityTimeoutSeconds: 30,
  waitTimeSeconds: 1,
  consumerConcurrency: 8,
  retryBaseSeconds: 2,
  retryMaxSeconds: 300,
});

export class LoadConfigError extends Error {}

export function loadLoadConfig(env: Record<string, string | undefined> = process.env): LoadConfig {
  const targetUrls = list(env['TARGET_URLS']);
  const wallets = integer(env, 'WALLETS', 200, 2);
  const hotWallets = integer(env, 'HOT_WALLETS', 4, 0);
  if (hotWallets >= wallets) throw new LoadConfigError('HOT_WALLETS must be smaller than WALLETS');
  const targetRps = env['TARGET_RPS'] === undefined || env['TARGET_RPS'] === '' ? undefined : number(env, 'TARGET_RPS', 0, 1);

  const instanceEnv: Record<string, string> = { ...INSTANCE_DEFAULTS };
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('INSTANCE_ENV_') && value !== undefined) instanceEnv[name.slice('INSTANCE_ENV_'.length)] = value;
  }

  return {
    profile: profileName(env['LOAD_PROFILE'] ?? 'default'),
    durationS: number(env, 'DURATION_S', 60, 1),
    warmupS: number(env, 'WARMUP_S', 10, 0),
    concurrency: integer(env, 'CONCURRENCY', 64, 1),
    targetRps,
    wallets,
    hotWallets,
    hotShare: hotWallets === 0 ? 0 : share(env, 'HOT_SHARE', 0.2),
    lowBalanceShare: share(env, 'LOW_BALANCE_SHARE', 0.05),
    initialBalance: amount(env, 'INITIAL_BALANCE', '1000000.00'),
    lowInitialBalance: amount(env, 'LOW_INITIAL_BALANCE', '100.00'),
    sqsShare: share(env, 'SQS_SHARE', 0.2),
    mix: parseMix(env['MIX']),
    instances: integer(env, 'INSTANCES', 3, 1),
    targetUrls: targetUrls.length > 0 ? targetUrls.map((url) => url.replace(/\/+$/, '')) : undefined,
    externalDatabaseUrl: nonEmpty(env['LOAD_DATABASE_URL']),
    eventsConsumers: integer(env, 'EVENTS_CONSUMERS', targetUrls.length > 0 ? 0 : 4, 0),
    seed: integer(env, 'SEED', 20_261_126, 0),
    requestTimeoutMs: integer(env, 'REQUEST_TIMEOUT_MS', 30_000, 100),
    drainTimeoutS: number(env, 'DRAIN_TIMEOUT_S', 600, 1),
    calibrateSqs: env['CALIBRATE_SQS'] === undefined ? true : flag(env['CALIBRATE_SQS']),
    reuseDatabase: flag(env['LOAD_REUSE_DATABASE']),
    keepLogs: flag(env['LOAD_KEEP_LOGS']),
    instanceEnv: Object.freeze(instanceEnv),
  };
}

/** `BET=55,WIN=20,...`; omitted actions keep their default weight. */
function parseMix(raw: string | undefined): Readonly<Record<Action, number>> {
  const mix: Record<Action, number> = { ...DEFAULT_MIX };
  if (raw === undefined || raw.trim() === '') return Object.freeze(mix);
  for (const part of raw.split(',')) {
    const [name = '', value = ''] = part.split('=').map((piece) => piece.trim());
    const action = name.toUpperCase() as Action;
    if (!ACTIONS.includes(action)) throw new LoadConfigError(`MIX: unknown action "${name}"`);
    const weight = Number(value);
    if (!Number.isFinite(weight) || weight < 0) throw new LoadConfigError(`MIX: invalid weight for ${action}`);
    mix[action] = weight;
  }
  if (Object.values(mix).every((weight) => weight === 0)) throw new LoadConfigError('MIX: every weight is zero');
  return Object.freeze(mix);
}

function number(env: Record<string, string | undefined>, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) throw new LoadConfigError(`${name} must be a number >= ${min}`);
  return value;
}

function integer(env: Record<string, string | undefined>, name: string, fallback: number, min: number): number {
  const value = number(env, name, fallback, min);
  if (!Number.isInteger(value)) throw new LoadConfigError(`${name} must be an integer`);
  return value;
}

function share(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const value = number(env, name, fallback, 0);
  if (value > 1) throw new LoadConfigError(`${name} must be between 0 and 1`);
  return value;
}

function amount(env: Record<string, string | undefined>, name: string, fallback: string): string {
  const value = env[name] ?? fallback;
  if (!/^(0|[1-9][0-9]{0,13})\.[0-9]{2}$/.test(value)) throw new LoadConfigError(`${name} must look like 1000.00`);
  return value;
}

function profileName(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (cleaned.length === 0) throw new LoadConfigError('LOAD_PROFILE must contain letters or digits');
  return cleaned.slice(0, 40);
}

function list(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function nonEmpty(raw: string | undefined): string | undefined {
  return raw === undefined || raw.trim() === '' ? undefined : raw.trim();
}

function flag(raw: string | undefined): boolean {
  return raw !== undefined && ['1', 'true', 'yes'].includes(raw.trim().toLowerCase());
}
