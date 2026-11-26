import { randomUUID } from 'node:crypto';
import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { type AppConfig, loadConfig } from '../../src/config/app-config';

/*
 * SQS helpers for integration tests against the MiniStack container of the compose
 * file. Every call to createTestQueues creates its OWN uniquely named FIFO queues
 * (no shared state between test files, no reset of the emulator) and sends use
 * unique deduplication ids by default: FIFO deduplication also drops messages that
 * were already deleted within the last 5 minutes.
 */

export type SqsConfig = AppConfig['sqs'];

export interface QueueRef {
  readonly name: string;
  readonly url: string;
  readonly arn: string;
}

export interface TestQueueOptions {
  /** RedrivePolicy maxReceiveCount of the wager queue and the consumer attempt limit (default 3). */
  readonly maxReceiveCount?: number;
  /** VisibilityTimeout of the wager queue and of the consumer receives (default 5 s). */
  readonly visibilityTimeoutSeconds?: number;
  /** Consumer long-poll wait (default 1 s, so stopping and assertions stay fast). */
  readonly waitTimeSeconds?: number;
  /** Consumer retry backoff (defaults 1 s base, 2 s cap). */
  readonly retryBaseSeconds?: number;
  readonly retryMaxSeconds?: number;
  readonly consumerConcurrency?: number;
}

export interface SendMessageOptions {
  /** MessageGroupId; defaults to `data.walletId` of the envelope, else `test-group`. */
  readonly groupId?: string;
  /** MessageDeduplicationId; unique by default. */
  readonly dedupId?: string;
}

export interface SentMessage {
  readonly sqsMessageId: string;
  readonly groupId: string;
  readonly dedupId: string;
  readonly body: string;
}

export interface TestQueues {
  /** FIFO wager queue with a RedrivePolicy to `deadLetterQueue`. */
  readonly wagerQueue: QueueRef;
  readonly deadLetterQueue: QueueRef;
  /** FIFO queue for the integration events published by the outbox relay. */
  readonly eventsQueue: QueueRef;
  /** AppConfig['sqs'] pointing at these queues, with test-friendly timings. */
  readonly sqs: SqsConfig;
  /** The same settings as environment variables, for spawned service instances. */
  readonly env: Readonly<Record<string, string>>;
  /** Sends an envelope (serialized as JSON) or a raw string body to the wager queue. */
  sendWagerMessage(envelope: unknown, options?: SendMessageOptions): Promise<SentMessage>;
}

export interface QueueDepth {
  readonly visible: number;
  readonly inFlight: number;
  readonly delayed: number;
}

export interface CollectOptions {
  /** Stop after this long without a new message (default 1000 ms). */
  readonly waitMs?: number;
  /** Stop as soon as this many messages were collected. */
  readonly expected?: number;
  /** Visibility timeout of the received messages (default 30 s). */
  readonly visibilityTimeoutSeconds?: number;
}

const registry = new Set<TestQueues>();
let sharedClient: SQSClient | undefined;

/** Connection settings of the compose MiniStack (overridable through the usual env variables). */
export function baseSqsConfig(): SqsConfig {
  return loadConfig({
    NODE_ENV: 'test',
    SQS_ENDPOINT: process.env['SQS_ENDPOINT'],
    AWS_REGION: process.env['AWS_REGION'],
    AWS_ACCESS_KEY_ID: process.env['AWS_ACCESS_KEY_ID'],
    AWS_SECRET_ACCESS_KEY: process.env['AWS_SECRET_ACCESS_KEY'],
  }).sqs;
}

/** Client used by these helpers; recreated on demand after deleteTestQueues() closed it. */
export function testSqsClient(): SQSClient {
  if (sharedClient === undefined) {
    const sqs = baseSqsConfig();
    sharedClient = new SQSClient({
      endpoint: sqs.endpoint,
      region: sqs.region,
      credentials: { accessKeyId: sqs.credentials.accessKeyId, secretAccessKey: sqs.credentials.secretAccessKey },
      requestHandler: { connectionTimeout: 2_000, requestTimeout: 30_000, throwOnRequestTimeout: true },
    });
  }
  return sharedClient;
}

/**
 * Creates unique FIFO queues: the dead-letter queue first, then the wager queue
 * whose RedrivePolicy (a JSON string attribute) points at it, then an events queue.
 */
export async function createTestQueues(prefix: string, options: TestQueueOptions = {}): Promise<TestQueues> {
  const base = `t-${sanitize(prefix)}-${uniqueSuffix()}`;
  const maxReceiveCount = options.maxReceiveCount ?? 3;
  const visibilityTimeoutSeconds = options.visibilityTimeoutSeconds ?? 5;

  const deadLetterQueue = await createFifoQueue(`${base}-wager-dlq.fifo`, {});
  const wagerQueue = await createFifoQueue(`${base}-wager.fifo`, {
    VisibilityTimeout: String(visibilityTimeoutSeconds),
    RedrivePolicy: JSON.stringify({
      deadLetterTargetArn: deadLetterQueue.arn,
      maxReceiveCount: String(maxReceiveCount),
    }),
  });
  const eventsQueue = await createFifoQueue(`${base}-events.fifo`, {});

  const sqs: SqsConfig = {
    ...baseSqsConfig(),
    wagerQueueName: wagerQueue.name,
    wagerDlqName: deadLetterQueue.name,
    eventsQueueName: eventsQueue.name,
    waitTimeSeconds: options.waitTimeSeconds ?? 1,
    visibilityTimeoutSeconds,
    maxMessages: 10,
    maxReceiveCount,
    consumerConcurrency: options.consumerConcurrency ?? 4,
    retryBaseSeconds: options.retryBaseSeconds ?? 1,
    retryMaxSeconds: options.retryMaxSeconds ?? 2,
  };
  const queues: TestQueues = {
    wagerQueue,
    deadLetterQueue,
    eventsQueue,
    sqs,
    env: Object.freeze(toEnvironment(sqs)),
    sendWagerMessage: (envelope, sendOptions) => sendMessage(wagerQueue.url, envelope, sendOptions),
  };
  registry.add(queues);
  return queues;
}

/** Sends an envelope (serialized as JSON) or a raw string body to any FIFO queue. */
export async function sendMessage(
  queueUrl: string,
  envelope: unknown,
  options: SendMessageOptions = {},
): Promise<SentMessage> {
  const body = typeof envelope === 'string' ? envelope : JSON.stringify(envelope);
  const groupId = options.groupId ?? walletIdOf(envelope) ?? 'test-group';
  const dedupId = options.dedupId ?? randomUUID();
  const response = await testSqsClient().send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: body,
      MessageGroupId: groupId,
      MessageDeduplicationId: dedupId,
    }),
  );
  if (response.MessageId === undefined) throw new Error('SendMessage returned no MessageId');
  return { sqsMessageId: response.MessageId, groupId, dedupId, body };
}

/**
 * Receives without deleting until `waitMs` pass without a new message (or
 * `expected` messages arrived). FIFO group blocking applies: while messages of a
 * group are in flight, later messages of that group are not returned.
 */
export function receiveAll(queueUrl: string, options: CollectOptions = {}): Promise<Message[]> {
  return collect(queueUrl, options, false);
}

/** Receives and deletes until `waitMs` pass without a new message (or `expected` messages arrived). */
export function drainQueue(queueUrl: string, options: CollectOptions = {}): Promise<Message[]> {
  return collect(queueUrl, options, true);
}

export async function queueDepth(queueUrl: string): Promise<QueueDepth> {
  const response = await testSqsClient().send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: [
        'ApproximateNumberOfMessages',
        'ApproximateNumberOfMessagesNotVisible',
        'ApproximateNumberOfMessagesDelayed',
      ],
    }),
  );
  const attributes = response.Attributes ?? {};
  return {
    visible: Number(attributes.ApproximateNumberOfMessages ?? '0'),
    inFlight: Number(attributes.ApproximateNumberOfMessagesNotVisible ?? '0'),
    delayed: Number(attributes.ApproximateNumberOfMessagesDelayed ?? '0'),
  };
}

/**
 * Deletes the given queue sets (all sets created by this process when none is
 * given) and closes the helper client once nothing is left.
 */
export async function deleteTestQueues(...queues: TestQueues[]): Promise<void> {
  const targets = queues.length > 0 ? queues : [...registry];
  for (const target of targets) {
    registry.delete(target);
    for (const queue of [target.wagerQueue, target.deadLetterQueue, target.eventsQueue]) {
      await deleteQueueQuietly(queue.url);
    }
  }
  if (registry.size === 0 && sharedClient !== undefined) {
    sharedClient.destroy();
    sharedClient = undefined;
  }
}

/** Valid `data` of a WagerTransactionRequested message (a BET with fresh identifiers). */
export function wagerMessageData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const providerId = typeof overrides['providerId'] === 'string' ? overrides['providerId'] : 'provider-a';
  const externalTransactionId =
    typeof overrides['externalTransactionId'] === 'string' ? overrides['externalTransactionId'] : `tx-${randomUUID()}`;
  return {
    providerId,
    externalTransactionId,
    idempotencyKey: `${providerId}:${externalTransactionId}`,
    playerId: randomUUID(),
    walletId: randomUUID(),
    roundId: `round-${randomUUID()}`,
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '25.00', currency: 'BRL' },
    ...overrides,
  };
}

/** `WagerTransactionRequested` envelope around `data`, with a fresh messageId by default. */
export function buildWagerEnvelope(input: {
  readonly data: Record<string, unknown>;
  readonly messageId?: string;
  readonly correlationId?: string;
  readonly occurredAt?: string;
}): Record<string, unknown> {
  return {
    messageId: input.messageId ?? `msg-${randomUUID()}`,
    type: 'WagerTransactionRequested',
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    data: input.data,
  };
}

/** Reads a message attribute (String or Number) of a received message. */
export function messageAttribute(message: Message, name: string): string | undefined {
  return message.MessageAttributes?.[name]?.StringValue;
}

async function createFifoQueue(name: string, attributes: Record<string, string>): Promise<QueueRef> {
  const client = testSqsClient();
  const created = await client.send(
    new CreateQueueCommand({
      QueueName: name,
      Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false', ...attributes },
    }),
  );
  if (created.QueueUrl === undefined) throw new Error(`CreateQueue returned no URL for ${name}`);
  const described = await client.send(
    new GetQueueAttributesCommand({ QueueUrl: created.QueueUrl, AttributeNames: ['QueueArn'] }),
  );
  const arn = described.Attributes?.QueueArn;
  if (arn === undefined) throw new Error(`GetQueueAttributes returned no QueueArn for ${name}`);
  return { name, url: created.QueueUrl, arn };
}

async function collect(queueUrl: string, options: CollectOptions, remove: boolean): Promise<Message[]> {
  const waitMs = options.waitMs ?? 1_000;
  const collected: Message[] = [];
  let quietUntil = Date.now() + waitMs;
  while (options.expected === undefined || collected.length < options.expected) {
    const remainingMs = quietUntil - Date.now();
    if (remainingMs <= 0) break;
    const response = await testSqsClient().send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: Math.min(Math.ceil(remainingMs / 1_000), 20),
        VisibilityTimeout: options.visibilityTimeoutSeconds ?? 30,
        MessageSystemAttributeNames: ['All'],
        MessageAttributeNames: ['All'],
      }),
    );
    const batch = response.Messages ?? [];
    if (batch.length === 0) continue;
    collected.push(...batch);
    if (remove) await deleteMessages(queueUrl, batch);
    quietUntil = Date.now() + waitMs;
  }
  return collected;
}

async function deleteMessages(queueUrl: string, messages: readonly Message[]): Promise<void> {
  const entries = messages
    .filter((message) => message.ReceiptHandle !== undefined)
    .map((message, index) => ({ Id: `d${index}`, ReceiptHandle: message.ReceiptHandle }));
  if (entries.length === 0) return;
  const response = await testSqsClient().send(new DeleteMessageBatchCommand({ QueueUrl: queueUrl, Entries: entries }));
  if ((response.Failed ?? []).length > 0) {
    throw new Error(`DeleteMessageBatch failed: ${JSON.stringify(response.Failed)}`);
  }
}

async function deleteQueueQuietly(queueUrl: string): Promise<void> {
  try {
    await testSqsClient().send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
  } catch (error) {
    if ((error as { name?: unknown }).name !== 'QueueDoesNotExist') throw error;
  }
}

function toEnvironment(sqs: SqsConfig): Record<string, string> {
  return {
    SQS_ENDPOINT: sqs.endpoint,
    AWS_REGION: sqs.region,
    AWS_ACCESS_KEY_ID: sqs.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: sqs.credentials.secretAccessKey,
    SQS_WAGER_QUEUE_NAME: sqs.wagerQueueName,
    SQS_WAGER_DLQ_NAME: sqs.wagerDlqName,
    SQS_EVENTS_QUEUE_NAME: sqs.eventsQueueName,
    SQS_WAIT_TIME_SECONDS: String(sqs.waitTimeSeconds),
    SQS_VISIBILITY_TIMEOUT_SECONDS: String(sqs.visibilityTimeoutSeconds),
    SQS_MAX_MESSAGES: String(sqs.maxMessages),
    SQS_MAX_RECEIVE_COUNT: String(sqs.maxReceiveCount),
    SQS_CONSUMER_CONCURRENCY: String(sqs.consumerConcurrency),
    SQS_RETRY_BASE_SECONDS: String(sqs.retryBaseSeconds),
    SQS_RETRY_MAX_SECONDS: String(sqs.retryMaxSeconds),
  };
}

function walletIdOf(envelope: unknown): string | undefined {
  if (typeof envelope !== 'object' || envelope === null) return undefined;
  const data = (envelope as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null) return undefined;
  const walletId = (data as { walletId?: unknown }).walletId;
  return typeof walletId === 'string' && walletId.length > 0 ? walletId : undefined;
}

/** Queue names allow letters, digits, hyphens and underscores (80 chars with the suffix). */
function sanitize(prefix: string): string {
  const cleaned = prefix
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (cleaned.length > 0 ? cleaned : 'queue').slice(0, 30);
}

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
}
