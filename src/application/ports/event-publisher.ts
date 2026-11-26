import { OutboxMessage } from '../../domain/messaging/outbox-message';

export const EVENT_PUBLISHER = Symbol('EventPublisher');

export interface PublishOutcome {
  readonly id: string;
  readonly published: boolean;
  readonly error?: string;
}

/** Publishes outbox messages to the broker. Must be safe to call again with the same messages. */
export interface EventPublisher {
  publish(messages: readonly OutboxMessage[]): Promise<PublishOutcome[]>;
}
