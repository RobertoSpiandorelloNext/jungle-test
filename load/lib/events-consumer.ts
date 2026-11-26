import { DeleteMessageBatchCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { testSqsClient } from '../../test/support/sqs';

/*
 * Stand-in for a downstream service: drains the integration-events queue the
 * outbox relays publish to, so the measured outbox lag ends where a real
 * consumer would see the event, and the emulator does not accumulate the whole
 * run in memory. Events are counted by eventId (duplicates are visible).
 */
export class EventsConsumer {
  received = 0;
  duplicates = 0;
  readonly eventIds = new Set<string>();
  /** occurredAt (epoch ms, from the event) and receive time (host clock) of every first delivery. */
  readonly occurredAt: number[] = [];
  readonly receivedAt: number[] = [];

  private readonly abort = new AbortController();
  private loops: Promise<void>[] = [];

  constructor(private readonly queueUrl: string) {}

  start(parallelism: number): void {
    this.loops = Array.from({ length: parallelism }, () => this.loop());
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await Promise.allSettled(this.loops);
  }

  private async loop(): Promise<void> {
    const client = testSqsClient();
    while (!this.abort.signal.aborted) {
      try {
        const response = await client.send(
          new ReceiveMessageCommand({
            QueueUrl: this.queueUrl,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 1,
            VisibilityTimeout: 60,
          }),
          { abortSignal: this.abort.signal },
        );
        const messages = response.Messages ?? [];
        if (messages.length === 0) continue;
        const now = Date.now();
        for (const message of messages) this.record(message.Body, now);
        await client.send(
          new DeleteMessageBatchCommand({
            QueueUrl: this.queueUrl,
            Entries: messages.map((message, index) => ({ Id: `m${index}`, ReceiptHandle: message.ReceiptHandle })),
          }),
          { abortSignal: this.abort.signal },
        );
      } catch {
        if (this.abort.signal.aborted) return;
        await Bun.sleep(200);
      }
    }
  }

  private record(body: string | undefined, receivedAt: number): void {
    this.received += 1;
    let event: { eventId?: unknown; occurredAt?: unknown };
    try {
      event = JSON.parse(body ?? '') as typeof event;
    } catch {
      return;
    }
    if (typeof event.eventId !== 'string') return;
    if (this.eventIds.has(event.eventId)) {
      this.duplicates += 1;
      return;
    }
    this.eventIds.add(event.eventId);
    const occurredAt = typeof event.occurredAt === 'string' ? Date.parse(event.occurredAt) : Number.NaN;
    if (Number.isFinite(occurredAt)) {
      this.occurredAt.push(occurredAt);
      this.receivedAt.push(receivedAt);
    }
  }
}
