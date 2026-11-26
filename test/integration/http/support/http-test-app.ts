import { type DynamicModule, Module } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import { EVENT_PUBLISHER, type EventPublisher } from '../../../../src/application/ports/event-publisher';
import {
  BROKER_HEALTH_CHECK,
  DATABASE_HEALTH_CHECK,
  type DependencyHealthCheck,
  type HealthStatus,
} from '../../../../src/application/ports/health-check';
import { PROVIDER_IDENTITY, type ProviderIdentityPort } from '../../../../src/application/ports/provider-identity';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../../src/application/ports/unit-of-work';
import { type AppConfig, loadConfig } from '../../../../src/config/app-config';
import { createRootLogger } from '../../../../src/infrastructure/observability/root-logger';
import { ROOT_LOGGER } from '../../../../src/infrastructure/observability/tokens';
import { CoreModule } from '../../../../src/modules/core.module';
import { HttpModule } from '../../../../src/modules/http.module';
import { ObservabilityModule } from '../../../../src/modules/observability.module';
import { CLOCK, type Clock } from '../../../../src/shared/clock';
import { LIFECYCLE_STATE, type LifecycleState } from '../../../../src/shared/lifecycle';
import { LogCapture } from './log-capture';
import { UseCaseStubs } from './use-case-stubs';

export const TEST_INSTANCE_ID = 'http-test-1';

/** Health probe whose answer each test sets. */
export class StubHealthCheck implements DependencyHealthCheck {
  status: HealthStatus = { up: true, latencyMs: 1 };
  behaviour: 'answer' | 'throw' | 'hang' = 'answer';

  constructor(readonly name: string) {}

  check(): Promise<HealthStatus> {
    switch (this.behaviour) {
      case 'answer':
        return Promise.resolve(this.status);
      case 'throw':
        return Promise.reject(new Error(`${this.name} probe crashed`));
      case 'hang':
        return new Promise<HealthStatus>(() => undefined);
    }
  }

  reset(): void {
    this.status = { up: true, latencyMs: 1 };
    this.behaviour = 'answer';
  }
}

export class ManualClock implements Clock {
  private current: number;

  constructor(start: Date = new Date()) {
    this.current = start.getTime();
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

const notAvailable = (port: string): Promise<never> =>
  Promise.reject(new Error(`${port} must not be used by HTTP tests (use cases are stubbed)`));
const NO_UNIT_OF_WORK: UnitOfWork = { run: () => notAvailable('UnitOfWork') };
const NO_EVENT_PUBLISHER: EventPublisher = { publish: () => notAvailable('EventPublisher') };

/** Stands in for the Persistence and Broker modules (global, like them). */
@Module({})
class TestInfrastructureModule {
  static forRoot(database: DependencyHealthCheck, broker: DependencyHealthCheck): DynamicModule {
    return {
      module: TestInfrastructureModule,
      global: true,
      providers: [
        { provide: UNIT_OF_WORK, useValue: NO_UNIT_OF_WORK },
        { provide: EVENT_PUBLISHER, useValue: NO_EVENT_PUBLISHER },
        { provide: DATABASE_HEALTH_CHECK, useValue: database },
        { provide: BROKER_HEALTH_CHECK, useValue: broker },
      ],
      exports: [UNIT_OF_WORK, EVENT_PUBLISHER, DATABASE_HEALTH_CHECK, BROKER_HEALTH_CHECK],
    };
  }
}

export interface HttpTestAppOptions {
  /** Extra environment variables for loadConfig (e.g. AUTH_MODE). */
  readonly env?: Readonly<Record<string, string>>;
  readonly clock?: Clock;
  readonly providerIdentity?: ProviderIdentityPort;
}

export interface HttpTestApp {
  readonly app: NestExpressApplication;
  readonly baseUrl: string;
  readonly config: AppConfig;
  readonly stubs: UseCaseStubs;
  readonly database: StubHealthCheck;
  readonly broker: StubHealthCheck;
  readonly lifecycle: LifecycleState;
  readonly logs: LogCapture;
  /** Clears stubs, health answers and captured logs between tests. */
  reset(): void;
  close(): Promise<void>;
}

/**
 * Boots the real HTTP stack (HttpModule: controllers, guard, pipes, middleware,
 * problem+json filter; ObservabilityModule: logger and metrics) on a random
 * port, with stubbed use cases and health probes instead of PostgreSQL/SQS.
 */
export async function startHttpTestApp(options: HttpTestAppOptions = {}): Promise<HttpTestApp> {
  const config = loadConfig({ NODE_ENV: 'test', INSTANCE_ID: TEST_INSTANCE_ID, LOG_LEVEL: 'debug', ...options.env });
  const logs = new LogCapture();
  const stubs = new UseCaseStubs();
  const database = new StubHealthCheck('postgresql');
  const broker = new StubHealthCheck('sqs');

  let builder: TestingModuleBuilder = Test.createTestingModule({
    imports: [
      CoreModule.forRoot(config),
      ObservabilityModule,
      TestInfrastructureModule.forRoot(database, broker),
      HttpModule,
    ],
  })
    .overrideProvider(ROOT_LOGGER)
    .useValue(createRootLogger({ level: 'trace', instanceId: config.instanceId, destination: logs }));
  for (const [token, value] of stubs.overrides()) {
    builder = builder.overrideProvider(token).useValue(value);
  }
  if (options.clock !== undefined) builder = builder.overrideProvider(CLOCK).useValue(options.clock);
  if (options.providerIdentity !== undefined) {
    builder = builder.overrideProvider(PROVIDER_IDENTITY).useValue(options.providerIdentity);
  }

  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false, bodyParser: false });
  // Same HTTP platform settings as src/bootstrap.ts.
  app.useBodyParser('json', { limit: '16kb' });
  app.set('trust proxy', true);
  app.set('x-powered-by', false);
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();

  return {
    app,
    baseUrl,
    config,
    stubs,
    database,
    broker,
    lifecycle: app.get<LifecycleState>(LIFECYCLE_STATE),
    logs,
    reset: () => {
      stubs.reset();
      database.reset();
      broker.reset();
      logs.clear();
    },
    close: () => app.close(),
  };
}

export interface JsonResponse<T = Record<string, unknown>> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

/** fetch + JSON body; `body` objects are sent as application/json. */
export async function request<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<JsonResponse<T>> {
  const headers: Record<string, string> = { ...init.headers };
  let body: string | undefined;
  if (init.body !== undefined) {
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
    headers['content-type'] ??= 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, { method: init.method ?? 'GET', headers, body });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: (text === '' ? {} : JSON.parse(text)) as T };
}
