import { GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { type DependencyHealthCheck, type HealthStatus } from '../../application/ports/health-check';
import { type QueueUrlResolver } from './queue-url-resolver';
import { describeError, isAbortError } from './sqs-errors';

export const DEFAULT_SQS_HEALTH_TIMEOUT_MS = 1_500;

/**
 * Readiness probe for SQS: reads the `QueueArn` attribute of the wager queue, which
 * proves that the endpoint answers, the credentials and region are right and the
 * queue exists. Meant to run on the probe client (single attempt, short timeouts)
 * and bounded by its own deadline; it never throws.
 */
export class SqsBrokerHealthCheck implements DependencyHealthCheck {
  readonly name = 'sqs';

  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrlResolver,
    private readonly queueName: string,
    private readonly timeoutMs: number = DEFAULT_SQS_HEALTH_TIMEOUT_MS,
  ) {}

  async check(): Promise<HealthStatus> {
    const startedAt = performance.now();
    try {
      const abortSignal = AbortSignal.timeout(this.timeoutMs);
      const queueUrl = await this.queues.resolve(this.queueName, abortSignal);
      await this.client.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }), {
        abortSignal,
      });
      return { up: true, latencyMs: elapsedMs(startedAt) };
    } catch (error) {
      const reason = isAbortError(error) ? `no answer within ${this.timeoutMs} ms` : describeError(error);
      return { up: false, latencyMs: elapsedMs(startedAt), error: `queue ${this.queueName}: ${reason}` };
    }
  }
}

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}
