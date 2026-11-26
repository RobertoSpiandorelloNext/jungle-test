import { GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';

/**
 * Resolves queue names to queue URLs with GetQueueUrl. A queue URL never changes
 * for a given endpoint, account and name, so successful lookups are cached for the
 * lifetime of the process; failed lookups are not cached. Concurrent lookups of the
 * same name share one request.
 */
export class QueueUrlResolver {
  private readonly urls = new Map<string, Promise<string>>();

  constructor(private readonly client: SQSClient) {}

  /**
   * `abortSignal` bounds the lookup; callers that join an in-flight lookup share
   * the signal of the caller that started it.
   */
  resolve(queueName: string, abortSignal?: AbortSignal): Promise<string> {
    const cached = this.urls.get(queueName);
    if (cached !== undefined) return cached;
    const lookup = this.lookup(queueName, abortSignal);
    this.urls.set(queueName, lookup);
    lookup.catch(() => {
      if (this.urls.get(queueName) === lookup) this.urls.delete(queueName);
    });
    return lookup;
  }

  private async lookup(queueName: string, abortSignal: AbortSignal | undefined): Promise<string> {
    const response = await this.client.send(
      new GetQueueUrlCommand({ QueueName: queueName }),
      abortSignal === undefined ? {} : { abortSignal },
    );
    if (response.QueueUrl === undefined || response.QueueUrl.length === 0) {
      throw new Error(`GetQueueUrl returned no URL for queue ${queueName}`);
    }
    return response.QueueUrl;
  }
}
