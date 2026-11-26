import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { EVENT_PUBLISHER } from '../application/ports/event-publisher';
import { BROKER_HEALTH_CHECK } from '../application/ports/health-check';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { QueueUrlResolver } from '../infrastructure/messaging/queue-url-resolver';
import { SqsBrokerHealthCheck } from '../infrastructure/messaging/sqs-broker-health-check';
import { SqsClients } from '../infrastructure/messaging/sqs-clients';
import { SqsEventPublisher } from '../infrastructure/messaging/sqs-event-publisher';
import { SqsQueueDepthReader } from '../infrastructure/messaging/sqs-queue-depth';

/**
 * SQS adapters: clients, queue URL resolution, the outbox event publisher and the
 * readiness probe. Global because ApplicationModule needs EVENT_PUBLISHER; for the
 * same reason it must not import ApplicationModule. The clients are closed when the
 * application shuts down (after the background workers were stopped).
 */
@Global()
@Module({
  providers: [
    {
      provide: SqsClients,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => SqsClients.create(config.sqs),
    },
    {
      provide: QueueUrlResolver,
      inject: [SqsClients],
      useFactory: (clients: SqsClients) => new QueueUrlResolver(clients.publisher),
    },
    {
      provide: EVENT_PUBLISHER,
      inject: [SqsClients, QueueUrlResolver, APP_CONFIG],
      useFactory: (clients: SqsClients, queues: QueueUrlResolver, config: AppConfig) =>
        new SqsEventPublisher(clients.publisher, queues, { queueName: config.sqs.eventsQueueName }),
    },
    {
      provide: BROKER_HEALTH_CHECK,
      inject: [SqsClients, APP_CONFIG],
      // Own resolver on the probe client: readiness never waits on retrying clients.
      useFactory: (clients: SqsClients, config: AppConfig) =>
        new SqsBrokerHealthCheck(clients.probe, new QueueUrlResolver(clients.probe), config.sqs.wagerQueueName),
    },
    {
      provide: SqsQueueDepthReader,
      inject: [SqsClients],
      // Gauge sampling uses the probe client too: one attempt, so a broker outage
      // cannot hold the sampler (and its shutdown) for several request timeouts.
      useFactory: (clients: SqsClients) => new SqsQueueDepthReader(clients.probe, new QueueUrlResolver(clients.probe)),
    },
  ],
  exports: [SqsClients, QueueUrlResolver, EVENT_PUBLISHER, BROKER_HEALTH_CHECK, SqsQueueDepthReader],
})
export class BrokerModule implements OnApplicationShutdown {
  constructor(@Inject(SqsClients) private readonly clients: SqsClients) {}

  onApplicationShutdown(): void {
    this.clients.destroy();
  }
}
