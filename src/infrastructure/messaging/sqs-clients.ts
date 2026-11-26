import { SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from '../../config/app-config';

export type SqsSettings = AppConfig['sqs'];

/** Time a long poll may take beyond WaitTimeSeconds before the request counts as hung. */
const LONG_POLL_TIMEOUT_MARGIN_MS = 10_000;
const CONNECTION_TIMEOUT_MS = 2_000;
const COMMAND_REQUEST_TIMEOUT_MS = 5_000;
const PROBE_CONNECTION_TIMEOUT_MS = 1_000;
const PROBE_REQUEST_TIMEOUT_MS = 1_500;

/**
 * The SQS clients of one process. They differ only in timeouts and retries:
 *
 * - `consumer` performs the long polls (ReceiveMessage). Its request timeout must
 *   exceed WaitTimeSeconds, otherwise every empty poll would end in a timeout. It
 *   makes a single attempt: the consumer loop applies its own backoff and logging.
 * - `publisher` performs the short request/response calls (SendMessage[Batch],
 *   DeleteMessage, ChangeMessageVisibility, GetQueueUrl/Attributes) with the SDK
 *   default retries.
 * - `probe` backs the readiness check: one attempt and short timeouts, so
 *   /health/ready answers quickly while SQS is down.
 *
 * The endpoint is always explicit: when it only comes from AWS_ENDPOINT_URL the SDK
 * may send requests to the host found in the QueueUrl instead. `throwOnRequestTimeout`
 * turns a request timeout into an error; without it the SDK only logs a warning and
 * keeps waiting.
 */
export class SqsClients {
  private constructor(
    readonly consumer: SQSClient,
    readonly publisher: SQSClient,
    readonly probe: SQSClient,
  ) {}

  static create(settings: SqsSettings): SqsClients {
    const base = {
      endpoint: settings.endpoint,
      region: settings.region,
      credentials: {
        accessKeyId: settings.credentials.accessKeyId,
        secretAccessKey: settings.credentials.secretAccessKey,
      },
    };
    return new SqsClients(
      new SQSClient({
        ...base,
        maxAttempts: 1,
        requestHandler: {
          connectionTimeout: CONNECTION_TIMEOUT_MS,
          requestTimeout: settings.waitTimeSeconds * 1_000 + LONG_POLL_TIMEOUT_MARGIN_MS,
          throwOnRequestTimeout: true,
        },
      }),
      new SQSClient({
        ...base,
        requestHandler: {
          connectionTimeout: CONNECTION_TIMEOUT_MS,
          requestTimeout: COMMAND_REQUEST_TIMEOUT_MS,
          throwOnRequestTimeout: true,
        },
      }),
      new SQSClient({
        ...base,
        maxAttempts: 1,
        requestHandler: {
          connectionTimeout: PROBE_CONNECTION_TIMEOUT_MS,
          requestTimeout: PROBE_REQUEST_TIMEOUT_MS,
          throwOnRequestTimeout: true,
        },
      }),
    );
  }

  /** Closes the pooled connections. Calls made afterwards fail. */
  destroy(): void {
    this.consumer.destroy();
    this.publisher.destroy();
    this.probe.destroy();
  }
}
