import { hostname } from 'node:os';
import { z } from 'zod';

export const APP_CONFIG = Symbol('AppConfig');

export const APP_ROLES = ['api', 'consumer', 'outbox-relay', 'pending-worker'] as const;
export type AppRole = (typeof APP_ROLES)[number];

const integer = (fallback: number, min = 0) => z.coerce.number().int().min(min).default(fallback);

const rolesSchema = z
  .string()
  .default(APP_ROLES.join(','))
  .transform((value, ctx) => {
    const roles = value
      .split(',')
      .map((role) => role.trim())
      .filter((role) => role.length > 0);
    const unknown = roles.filter((role) => !APP_ROLES.includes(role as AppRole));
    if (unknown.length > 0) {
      ctx.addIssue({ code: 'custom', message: `unknown roles: ${unknown.join(', ')}` });
      return z.NEVER;
    }
    return new Set(roles as AppRole[]);
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: integer(3000, 0),
  HOST: z.string().default('0.0.0.0'),
  INSTANCE_ID: z.string().min(1).optional(),
  APP_ROLES: rolesSchema,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().min(1).default('postgresql://wagering:wagering@localhost:5432/wagering'),
  DB_POOL_MAX: integer(10, 1),
  DB_LOCK_TIMEOUT_MS: integer(3_000, 1),
  DB_STATEMENT_TIMEOUT_MS: integer(5_000, 1),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: integer(30_000, 1),

  AWS_REGION: z.string().min(1).default('us-east-1'),
  AWS_ACCESS_KEY_ID: z.string().min(1).default('test'),
  AWS_SECRET_ACCESS_KEY: z.string().min(1).default('test'),
  SQS_ENDPOINT: z.string().url().default('http://localhost:4566'),
  SQS_WAGER_QUEUE_NAME: z.string().min(1).default('wager-transactions.fifo'),
  SQS_WAGER_DLQ_NAME: z.string().min(1).default('wager-transactions-dlq.fifo'),
  SQS_EVENTS_QUEUE_NAME: z.string().min(1).default('wallet-events.fifo'),
  SQS_WAIT_TIME_SECONDS: integer(10, 0),
  SQS_VISIBILITY_TIMEOUT_SECONDS: integer(30, 1),
  SQS_MAX_MESSAGES: integer(10, 1),
  /** Application-level attempt limit; keep equal to the queue RedrivePolicy maxReceiveCount. */
  SQS_MAX_RECEIVE_COUNT: integer(5, 1),
  SQS_CONSUMER_CONCURRENCY: integer(8, 1),
  SQS_RETRY_BASE_SECONDS: integer(2, 0),
  SQS_RETRY_MAX_SECONDS: integer(300, 1),

  OUTBOX_POLL_INTERVAL_MS: integer(250, 10),
  OUTBOX_BATCH_SIZE: integer(50, 1),
  OUTBOX_RETRY_BASE_MS: integer(500, 1),
  OUTBOX_RETRY_MAX_MS: integer(60_000, 1),

  PENDING_REFERENCE_POLL_INTERVAL_MS: integer(500, 10),
  PENDING_REFERENCE_BATCH_SIZE: integer(50, 1),
  PENDING_REFERENCE_MAX_ATTEMPTS: integer(10, 1),
  PENDING_REFERENCE_BASE_DELAY_MS: integer(1_000, 1),
  PENDING_REFERENCE_MAX_DELAY_MS: integer(60_000, 1),
  PENDING_REFERENCE_LEASE_MS: integer(30_000, 100),

  METRICS_SAMPLE_INTERVAL_MS: integer(5_000, 100),
  SHUTDOWN_GRACE_MS: integer(15_000, 0),

  AUTH_MODE: z.enum(['none', 'oidc']).default('none'),
  OIDC_ISSUER: z.string().url().optional(),
  OIDC_AUDIENCE: z.string().optional(),
  OIDC_PROVIDER_CLAIM: z.string().default('provider_id'),

  /** Test-only crash points (see FaultInjector); ignored unless NODE_ENV=test. */
  FAULT_INJECTION: z.string().optional(),
});

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly instanceId: string;
  readonly roles: ReadonlySet<AppRole>;
  readonly http: { readonly port: number; readonly host: string };
  readonly logLevel: string;
  readonly database: {
    readonly url: string;
    readonly poolMax: number;
    readonly lockTimeoutMs: number;
    readonly statementTimeoutMs: number;
    readonly idleInTransactionTimeoutMs: number;
  };
  readonly sqs: {
    readonly region: string;
    readonly endpoint: string;
    readonly credentials: { readonly accessKeyId: string; readonly secretAccessKey: string };
    readonly wagerQueueName: string;
    readonly wagerDlqName: string;
    readonly eventsQueueName: string;
    readonly waitTimeSeconds: number;
    readonly visibilityTimeoutSeconds: number;
    readonly maxMessages: number;
    readonly maxReceiveCount: number;
    readonly consumerConcurrency: number;
    readonly retryBaseSeconds: number;
    readonly retryMaxSeconds: number;
  };
  readonly outbox: {
    readonly pollIntervalMs: number;
    readonly batchSize: number;
    readonly retryBaseMs: number;
    readonly retryMaxMs: number;
  };
  readonly pendingReference: {
    readonly pollIntervalMs: number;
    readonly batchSize: number;
    readonly maxAttempts: number;
    readonly baseDelayMs: number;
    readonly maxDelayMs: number;
    readonly leaseMs: number;
  };
  readonly metricsSampleIntervalMs: number;
  readonly shutdownGraceMs: number;
  readonly auth: {
    readonly mode: 'none' | 'oidc';
    readonly issuer?: string;
    readonly audience?: string;
    readonly providerClaim: string;
  };
  readonly faultInjection?: string;
}

export class ConfigError extends Error {
  constructor(issues: string) {
    super(`Invalid configuration:\n${issues}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => `- ${issue.path.join('.')}: ${issue.message}`).join('\n'));
  }
  const e = parsed.data;
  if (e.AUTH_MODE === 'oidc' && e.OIDC_ISSUER === undefined) {
    throw new ConfigError('- OIDC_ISSUER: required when AUTH_MODE=oidc');
  }
  return {
    nodeEnv: e.NODE_ENV,
    instanceId: e.INSTANCE_ID ?? `${hostname()}-${process.pid}`,
    roles: e.APP_ROLES,
    http: { port: e.PORT, host: e.HOST },
    logLevel: e.LOG_LEVEL,
    database: {
      url: e.DATABASE_URL,
      poolMax: e.DB_POOL_MAX,
      lockTimeoutMs: e.DB_LOCK_TIMEOUT_MS,
      statementTimeoutMs: e.DB_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: e.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    },
    sqs: {
      region: e.AWS_REGION,
      endpoint: e.SQS_ENDPOINT,
      credentials: { accessKeyId: e.AWS_ACCESS_KEY_ID, secretAccessKey: e.AWS_SECRET_ACCESS_KEY },
      wagerQueueName: e.SQS_WAGER_QUEUE_NAME,
      wagerDlqName: e.SQS_WAGER_DLQ_NAME,
      eventsQueueName: e.SQS_EVENTS_QUEUE_NAME,
      waitTimeSeconds: e.SQS_WAIT_TIME_SECONDS,
      visibilityTimeoutSeconds: e.SQS_VISIBILITY_TIMEOUT_SECONDS,
      maxMessages: Math.min(e.SQS_MAX_MESSAGES, 10),
      maxReceiveCount: e.SQS_MAX_RECEIVE_COUNT,
      consumerConcurrency: e.SQS_CONSUMER_CONCURRENCY,
      retryBaseSeconds: e.SQS_RETRY_BASE_SECONDS,
      retryMaxSeconds: e.SQS_RETRY_MAX_SECONDS,
    },
    outbox: {
      pollIntervalMs: e.OUTBOX_POLL_INTERVAL_MS,
      batchSize: e.OUTBOX_BATCH_SIZE,
      retryBaseMs: e.OUTBOX_RETRY_BASE_MS,
      retryMaxMs: e.OUTBOX_RETRY_MAX_MS,
    },
    pendingReference: {
      pollIntervalMs: e.PENDING_REFERENCE_POLL_INTERVAL_MS,
      batchSize: e.PENDING_REFERENCE_BATCH_SIZE,
      maxAttempts: e.PENDING_REFERENCE_MAX_ATTEMPTS,
      baseDelayMs: e.PENDING_REFERENCE_BASE_DELAY_MS,
      maxDelayMs: e.PENDING_REFERENCE_MAX_DELAY_MS,
      leaseMs: e.PENDING_REFERENCE_LEASE_MS,
    },
    metricsSampleIntervalMs: e.METRICS_SAMPLE_INTERVAL_MS,
    shutdownGraceMs: e.SHUTDOWN_GRACE_MS,
    auth: {
      mode: e.AUTH_MODE,
      issuer: e.OIDC_ISSUER,
      audience: e.OIDC_AUDIENCE,
      providerClaim: e.OIDC_PROVIDER_CLAIM,
    },
    faultInjection: e.FAULT_INJECTION,
  };
}
