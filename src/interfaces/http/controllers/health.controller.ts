import { Controller, Get, Header, Inject, Res } from '@nestjs/common';
import {
  BROKER_HEALTH_CHECK,
  DATABASE_HEALTH_CHECK,
  type DependencyHealthCheck,
  type HealthStatus,
} from '../../../application/ports/health-check';
import { LIFECYCLE_STATE, type LifecycleState } from '../../../shared/lifecycle';
import type { HttpResponse } from '../http-types';

/** Upper bound for one dependency probe, whatever the adapter does. */
const PROBE_TIMEOUT_MS = 2_000;
const MAX_ERROR_LENGTH = 200;

export interface DependencyStatusBody {
  readonly name: string;
  readonly status: 'up' | 'down';
  readonly latencyMs: number;
  readonly error?: string;
}

export interface ReadinessBody {
  readonly status: 'ready' | 'not_ready' | 'draining';
  readonly checks: {
    readonly database?: DependencyStatusBody;
    readonly broker?: DependencyStatusBody;
  };
}

/** Liveness and readiness probes; never authenticated. */
@Controller('health')
export class HealthController {
  constructor(
    @Inject(DATABASE_HEALTH_CHECK) private readonly database: DependencyHealthCheck,
    @Inject(BROKER_HEALTH_CHECK) private readonly broker: DependencyHealthCheck,
    @Inject(LIFECYCLE_STATE) private readonly lifecycle: LifecycleState,
  ) {}

  /** 200 while the process can answer at all; dependencies are not checked. */
  @Get('live')
  @Header('Cache-Control', 'no-store')
  live(): { readonly status: 'ok' } {
    return { status: 'ok' };
  }

  /** 200 only when PostgreSQL and SQS answer and the instance is not shutting down; 503 otherwise. */
  @Get('ready')
  @Header('Cache-Control', 'no-store')
  async ready(@Res({ passthrough: true }) response: HttpResponse): Promise<ReadinessBody> {
    if (this.lifecycle.isDraining()) {
      response.statusCode = 503;
      return { status: 'draining', checks: {} };
    }
    const [database, broker] = await Promise.all([probe(this.database), probe(this.broker)]);
    const checks = { database, broker };
    if (this.lifecycle.isDraining()) {
      response.statusCode = 503;
      return { status: 'draining', checks };
    }
    const ready = database.status === 'up' && broker.status === 'up';
    response.statusCode = ready ? 200 : 503;
    return { status: ready ? 'ready' : 'not_ready', checks };
  }
}

async function probe(check: DependencyHealthCheck): Promise<DependencyStatusBody> {
  const startedAt = performance.now();
  let status: HealthStatus;
  try {
    status = await withTimeout(check.check(), PROBE_TIMEOUT_MS);
  } catch (error) {
    status = {
      up: false,
      latencyMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    name: check.name,
    status: status.up ? 'up' : 'down',
    latencyMs: status.latencyMs,
    ...(status.error === undefined ? {} : { error: status.error.slice(0, MAX_ERROR_LENGTH) }),
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
