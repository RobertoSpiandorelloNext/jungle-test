import { MikroORM } from '@mikro-orm/postgresql';
import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { type DependencyHealthCheck, DATABASE_HEALTH_CHECK } from '../application/ports/health-check';
import { APP_LOGGER, type AppLogger } from '../application/ports/logger';
import { UNIT_OF_WORK, type UnitOfWork } from '../application/ports/unit-of-work';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DatabaseHealthCheck } from '../infrastructure/persistence/database-health-check';
import { createOrmConfig } from '../infrastructure/persistence/mikro-orm.config';
import { MikroOrmUnitOfWork } from '../infrastructure/persistence/mikro-orm-unit-of-work';
import { MIKRO_ORM } from '../infrastructure/persistence/tokens';

/** The client gives a query this much longer than the server-side statement_timeout. */
const CLIENT_QUERY_TIMEOUT_MARGIN_MS = 2_000;

/**
 * PostgreSQL access: the MikroORM instance (one pool per process), the
 * UnitOfWork used by every use case and the readiness probe. The ORM connects
 * lazily, so the process starts (and reports "not ready") while the database
 * is unreachable; the pool is closed when the application shuts down.
 */
@Global()
@Module({
  providers: [
    {
      provide: MIKRO_ORM,
      inject: [APP_CONFIG, { token: APP_LOGGER, optional: true }],
      useFactory: (config: AppConfig, logger?: AppLogger): Promise<MikroORM> =>
        MikroORM.init(
          createOrmConfig({
            url: config.database.url,
            poolMax: config.database.poolMax,
            applicationName: config.instanceId,
            idleInTransactionTimeoutMs: config.database.idleInTransactionTimeoutMs,
            // Client-side bound for when the server cannot enforce statement_timeout
            // itself (frozen or partitioned database): fail as 503 instead of hanging.
            queryTimeoutMs: config.database.statementTimeoutMs + CLIENT_QUERY_TIMEOUT_MARGIN_MS,
            ...(logger === undefined
              ? {}
              : { logger: (message: string) => logger.warn({ component: 'mikro-orm' }, message) }),
          }),
        ),
    },
    {
      provide: UNIT_OF_WORK,
      inject: [MIKRO_ORM, APP_CONFIG],
      useFactory: (orm: MikroORM, config: AppConfig): UnitOfWork =>
        new MikroOrmUnitOfWork(orm, {
          statementTimeoutMs: config.database.statementTimeoutMs,
          defaultLockTimeoutMs: config.database.lockTimeoutMs,
        }),
    },
    {
      provide: DATABASE_HEALTH_CHECK,
      inject: [MIKRO_ORM],
      useFactory: (orm: MikroORM): DependencyHealthCheck => new DatabaseHealthCheck(orm),
    },
  ],
  exports: [MIKRO_ORM, UNIT_OF_WORK, DATABASE_HEALTH_CHECK],
})
export class PersistenceModule implements OnApplicationShutdown {
  constructor(@Inject(MIKRO_ORM) private readonly orm: MikroORM) {}

  async onApplicationShutdown(): Promise<void> {
    await this.orm.close();
  }
}
