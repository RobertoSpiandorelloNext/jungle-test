import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { APP_LOGGER, type AppLogger } from './application/ports/logger';
import type { AppConfig } from './config/app-config';
import { NestPinoLogger } from './infrastructure/observability/nest-pino-logger';
import { BACKGROUND_WORKERS, type BackgroundWorker, LIFECYCLE_STATE, type LifecycleState } from './shared/lifecycle';

export interface RunningService {
  readonly app: NestExpressApplication;
  readonly config: AppConfig;
  /** Base URL of the HTTP API, when the `api` role is enabled. */
  readonly url: string | undefined;
  /** Idempotent graceful shutdown; resolves once everything is closed. */
  shutdown(reason: string): Promise<void>;
}

/**
 * Builds the Nest application and starts what the configured roles ask for.
 *
 * Shutdown order: readiness flips to 503 (load balancers stop routing) → the SQS
 * consumer stops polling, finishes in-flight messages and releases unstarted
 * ones → outbox/pending workers finish their current batch → the HTTP server
 * closes → the ORM pool closes (Nest onApplicationShutdown).
 */
export async function startService(config: AppConfig): Promise<RunningService> {
  // bodyParser: false → only the 16 kB JSON parser below is registered (no urlencoded parsing).
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), {
    bufferLogs: true,
    bodyParser: false,
  });
  app.useLogger(app.get(NestPinoLogger));
  app.useBodyParser('json', { limit: '16kb' });
  app.set('trust proxy', true);
  app.set('x-powered-by', false);
  await app.init();

  const logger = app.get<AppLogger>(APP_LOGGER);
  const lifecycle = app.get<LifecycleState>(LIFECYCLE_STATE);
  const workers = app
    .get<BackgroundWorker[]>(BACKGROUND_WORKERS)
    .filter((worker) => worker.role === 'always' || config.roles.has(worker.role));

  let url: string | undefined;
  if (config.roles.has('api')) {
    await app.listen(config.http.port, config.http.host);
    const address = app.getHttpServer().address();
    const port = typeof address === 'object' && address !== null ? address.port : config.http.port;
    url = `http://127.0.0.1:${port}`;
  }
  for (const worker of workers) worker.start();

  logger.info(
    { roles: [...config.roles], workers: workers.map((worker) => worker.name), url },
    'service started',
  );

  let closing: Promise<void> | undefined;
  const shutdown = (reason: string): Promise<void> => {
    closing ??= (async () => {
      logger.info({ reason }, 'graceful shutdown started');
      lifecycle.startDraining();
      const results = await Promise.allSettled(workers.map((worker) => worker.stop()));
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          logger.error({ worker: workers[index]?.name, error: String(result.reason) }, 'worker failed to stop cleanly');
        }
      });
      await app.close();
      logger.info({ reason }, 'graceful shutdown complete');
    })();
    return closing;
  };

  return { app, config, url, shutdown };
}
