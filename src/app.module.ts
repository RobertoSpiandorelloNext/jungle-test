import { type DynamicModule, Module } from '@nestjs/common';
import type { AppConfig } from './config/app-config';
import { ApplicationModule } from './modules/application.module';
import { BrokerModule } from './modules/broker.module';
import { CoreModule } from './modules/core.module';
import { HttpModule } from './modules/http.module';
import { MessagingModule } from './modules/messaging.module';
import { ObservabilityModule } from './modules/observability.module';
import { PersistenceModule } from './modules/persistence.module';

/**
 * Composition root. Every instance carries all modules; which loops actually run
 * (HTTP API, SQS consumer, outbox relay, pending-reference worker) is decided at
 * start-up from APP_ROLES, so the same image scales horizontally per role.
 */
@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        CoreModule.forRoot(config),
        ObservabilityModule,
        PersistenceModule,
        BrokerModule,
        ApplicationModule,
        MessagingModule,
        HttpModule,
      ],
    };
  }
}
