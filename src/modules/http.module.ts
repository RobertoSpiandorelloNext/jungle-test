import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { APP_LOGGER, type AppLogger } from '../application/ports/logger';
import { PROVIDER_IDENTITY, type ProviderIdentityPort } from '../application/ports/provider-identity';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { createProviderIdentity } from '../infrastructure/auth/provider-identity-factory';
import { HttpServerMetrics } from '../infrastructure/observability/http-server-metrics';
import type { MetricsRegistry } from '../infrastructure/observability/metrics-registry';
import { METRICS_REGISTRY } from '../infrastructure/observability/tokens';
import { DrainingConnectionInterceptor } from '../interfaces/http/context/draining-connection.interceptor';
import { HttpRequestTracker } from '../interfaces/http/context/http-request-tracker';
import { RequestContextMiddleware } from '../interfaces/http/context/request-context.middleware';
import { HealthController } from '../interfaces/http/controllers/health.controller';
import { MetricsController } from '../interfaces/http/controllers/metrics.controller';
import { ProviderTransactionsController } from '../interfaces/http/controllers/provider-transactions.controller';
import { WagerTransactionsController } from '../interfaces/http/controllers/wager-transactions.controller';
import { WalletsController } from '../interfaces/http/controllers/wallets.controller';
import { ProblemDetailsFilter } from '../interfaces/http/errors/problem-details.filter';
import { JsonBodyMiddleware } from '../interfaces/http/validation/json-body.middleware';
import { CLOCK, type Clock } from '../shared/clock';
import { ApplicationModule } from './application.module';

/**
 * HTTP API: provider-facing controllers (behind ProviderAuthGuard), health and
 * metrics (open), request context/access-log middleware, the global
 * problem+json exception filter, and the interceptor that closes keep-alive
 * connections once the instance drains. Needs the global Core, Observability,
 * Persistence (DATABASE_HEALTH_CHECK) and Broker (BROKER_HEALTH_CHECK) modules.
 */
@Module({
  imports: [ApplicationModule],
  controllers: [
    WalletsController,
    WagerTransactionsController,
    ProviderTransactionsController,
    HealthController,
    MetricsController,
  ],
  providers: [
    {
      provide: PROVIDER_IDENTITY,
      inject: [APP_CONFIG, CLOCK, APP_LOGGER],
      useFactory: (config: AppConfig, clock: Clock, logger: AppLogger): ProviderIdentityPort =>
        createProviderIdentity(config, clock, logger),
    },
    {
      provide: HttpServerMetrics,
      inject: [METRICS_REGISTRY],
      useFactory: (registry: MetricsRegistry) => new HttpServerMetrics(registry),
    },
    HttpRequestTracker,
    { provide: APP_FILTER, useClass: ProblemDetailsFilter },
    { provide: APP_INTERCEPTOR, useClass: DrainingConnectionInterceptor },
  ],
})
export class HttpModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware, JsonBodyMiddleware).forRoutes('*');
  }
}
