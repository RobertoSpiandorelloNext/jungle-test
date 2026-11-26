import { type EventPublisher, type PublishOutcome } from '../../../src/application/ports/event-publisher';
import { type OutboxMessage } from '../../../src/domain/messaging/outbox-message';

export interface PublishedEvent {
  readonly id: string;
  readonly eventType: string;
  readonly partitionKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Broker double. Records every accepted message (re-publications included, as a
 * real at-least-once broker would deliver them) and can be told to fail whole
 * calls (a thrown error, like a network failure) or single entries (like the
 * `Failed[]` list of SQS SendMessageBatch), or to omit an entry's outcome.
 */
export class FakeEventPublisher implements EventPublisher {
  /** Accepted messages, in publication order. */
  readonly published: PublishedEvent[] = [];
  /** Message ids of every call, in order (including failed calls). */
  readonly calls: (readonly string[])[] = [];

  private readonly callFailures: Error[] = [];
  private readonly entryFailures = new Map<string, string>();
  private readonly omittedOutcomes = new Set<string>();

  /** The next `times` calls throw `error` without publishing anything. */
  failNextCalls(error: Error, times = 1): void {
    for (let i = 0; i < times; i += 1) this.callFailures.push(error);
  }

  /** Every publication of `id` is refused with `reason` until `recover()`. */
  failEntry(id: string, reason = 'entry rejected by the broker'): void {
    this.entryFailures.set(id, reason);
  }

  /** Publications of `id` return no outcome at all until `recover()`. */
  omitOutcome(id: string): void {
    this.omittedOutcomes.add(id);
  }

  recover(): void {
    this.callFailures.length = 0;
    this.entryFailures.clear();
    this.omittedOutcomes.clear();
  }

  publishedIds(): string[] {
    return this.published.map((event) => event.id);
  }

  async publish(messages: readonly OutboxMessage[]): Promise<PublishOutcome[]> {
    this.calls.push(messages.map((message) => message.id));
    const failure = this.callFailures.shift();
    if (failure !== undefined) throw failure;

    const outcomes: PublishOutcome[] = [];
    for (const message of messages) {
      if (this.omittedOutcomes.has(message.id)) continue;
      const reason = this.entryFailures.get(message.id);
      if (reason !== undefined) {
        outcomes.push({ id: message.id, published: false, error: reason });
        continue;
      }
      this.published.push({
        id: message.id,
        eventType: message.eventType,
        partitionKey: message.partitionKey,
        payload: message.payload,
      });
      outcomes.push({ id: message.id, published: true });
    }
    return outcomes;
  }
}
