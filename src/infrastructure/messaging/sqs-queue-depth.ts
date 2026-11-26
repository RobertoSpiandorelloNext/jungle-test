import { GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { type QueueUrlResolver } from './queue-url-resolver';

const DEPTH_ATTRIBUTES = [
  'ApproximateNumberOfMessages',
  'ApproximateNumberOfMessagesNotVisible',
  'ApproximateNumberOfMessagesDelayed',
] as const;

/** Reads approximate queue depths (used for the dead-letter queue gauge). */
export class SqsQueueDepthReader {
  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrlResolver,
  ) {}

  /**
   * Messages stored in the queue: visible + in flight + delayed. In-flight messages
   * are included so the value does not drop while someone inspects the queue.
   */
  async approximateDepth(queueName: string): Promise<number> {
    const queueUrl = await this.queues.resolve(queueName);
    const response = await this.client.send(
      new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: [...DEPTH_ATTRIBUTES] }),
    );
    let depth = 0;
    for (const attribute of DEPTH_ATTRIBUTES) {
      const raw = response.Attributes?.[attribute];
      if (raw === undefined) continue;
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`queue ${queueName} reported an invalid ${attribute}: ${raw}`);
      }
      depth += value;
    }
    return depth;
  }
}
