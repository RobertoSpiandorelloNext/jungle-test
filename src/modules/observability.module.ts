import { Global, Module } from '@nestjs/common';
import type { Logger } from 'pino';
import { APP_LOGGER, type AppLogger } from '../application/ports/logger';
import { WALLET_METRICS } from '../application/ports/metrics';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { type MetricsRegistry, createMetricsRegistry } from '../infrastructure/observability/metrics-registry';
import { NestPinoLogger } from '../infrastructure/observability/nest-pino-logger';
import { PinoAppLogger } from '../infrastructure/observability/pino-app-logger';
import { PrometheusWalletMetrics } from '../infrastructure/observability/prometheus-wallet-metrics';
import { createRootLogger } from '../infrastructure/observability/root-logger';
import { METRICS_REGISTRY, ROOT_LOGGER } from '../infrastructure/observability/tokens';

/**
 * Logging and metrics for the whole process: the pino root logger, the
 * AppLogger and WalletMetrics ports used by the application layer, the
 * Prometheus registry served on `/metrics`, and the adapter that sends NestJS
 * framework logs to pino (`app.useLogger(app.get(NestPinoLogger))`).
 */
@Global()
@Module({
  providers: [
    {
      provide: ROOT_LOGGER,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): Logger =>
        createRootLogger({ level: config.logLevel, instanceId: config.instanceId }),
    },
    {
      provide: APP_LOGGER,
      inject: [ROOT_LOGGER],
      useFactory: (root: Logger): AppLogger => new PinoAppLogger(root),
    },
    {
      provide: NestPinoLogger,
      inject: [ROOT_LOGGER],
      useFactory: (root: Logger) => new NestPinoLogger(root),
    },
    {
      provide: METRICS_REGISTRY,
      inject: [APP_CONFIG, APP_LOGGER],
      useFactory: (config: AppConfig, logger: AppLogger): MetricsRegistry =>
        createMetricsRegistry({ instanceId: config.instanceId }, logger),
    },
    {
      provide: WALLET_METRICS,
      inject: [METRICS_REGISTRY],
      useFactory: (registry: MetricsRegistry) => new PrometheusWalletMetrics(registry),
    },
  ],
  exports: [ROOT_LOGGER, APP_LOGGER, NestPinoLogger, METRICS_REGISTRY, WALLET_METRICS],
})
export class ObservabilityModule {}
