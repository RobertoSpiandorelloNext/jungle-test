export const WALLET_METRICS = Symbol('WalletMetrics');

export type Channel = 'http' | 'sqs' | 'worker';
export type DuplicateLayer = 'idempotency' | 'inbox';
export type ConflictType = 'idempotency_key' | 'external_id' | 'inbox';
export type LockConflictReason = 'lock_timeout' | 'deadlock' | 'serialization' | 'version_mismatch';
export type RetryComponent = 'use_case' | 'consumer' | 'outbox' | 'pending_reference';
export type SqsResult = 'ack' | 'retry' | 'dlq' | 'duplicate' | 'released';

/** Application-level metrics. The Prometheus adapter maps each call to counters/histograms/gauges. */
export interface WalletMetrics {
  transactionCompleted(labels: { kind: string; status: string; channel: Channel; replay: boolean }): void;
  processingDuration(labels: { channel: Channel; outcome: string }, seconds: number): void;
  duplicateDetected(labels: { layer: DuplicateLayer; channel: Channel }): void;
  idempotencyConflict(labels: { type: ConflictType; channel: Channel }): void;
  lockConflict(labels: { reason: LockConflictReason }): void;
  retry(labels: { component: RetryComponent; reason: string }): void;
  sqsMessage(labels: { result: SqsResult }): void;
  outboxPublished(count: number): void;
  outboxPublishFailed(count: number): void;
  outboxBacklog(pending: number, oldestAgeSeconds: number): void;
  pendingReferenceResolution(labels: { outcome: string }): void;
  pendingReferenceBacklog(count: number): void;
  reconciliation(labels: { consistent: boolean }): void;
  dlqDepth(queue: string, messages: number): void;
}

const noop = (): void => undefined;

export const NOOP_METRICS: WalletMetrics = Object.freeze({
  transactionCompleted: noop,
  processingDuration: noop,
  duplicateDetected: noop,
  idempotencyConflict: noop,
  lockConflict: noop,
  retry: noop,
  sqsMessage: noop,
  outboxPublished: noop,
  outboxPublishFailed: noop,
  outboxBacklog: noop,
  pendingReferenceResolution: noop,
  pendingReferenceBacklog: noop,
  reconciliation: noop,
  dlqDepth: noop,
});
