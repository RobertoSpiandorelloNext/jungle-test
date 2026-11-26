import {
  type Channel,
  type ConflictType,
  type DuplicateLayer,
  type LockConflictReason,
  type RetryComponent,
  type SqsResult,
  type WalletMetrics,
} from '../../../src/application/ports/metrics';

export type MetricName = keyof WalletMetrics;
export type MetricLabels = Readonly<Record<string, string | number | boolean>>;

export interface MetricCall {
  readonly name: MetricName;
  readonly labels: MetricLabels;
  /** Numeric arguments in call order (counts, seconds, gauge values). */
  readonly values: readonly number[];
}

/** WalletMetrics double that records every call for later assertions. */
export class RecordingMetrics implements WalletMetrics {
  readonly calls: MetricCall[] = [];

  transactionCompleted(labels: { kind: string; status: string; channel: Channel; replay: boolean }): void {
    this.record('transactionCompleted', labels);
  }

  processingDuration(labels: { channel: Channel; outcome: string }, seconds: number): void {
    this.record('processingDuration', labels, seconds);
  }

  duplicateDetected(labels: { layer: DuplicateLayer; channel: Channel }): void {
    this.record('duplicateDetected', labels);
  }

  idempotencyConflict(labels: { type: ConflictType; channel: Channel }): void {
    this.record('idempotencyConflict', labels);
  }

  lockConflict(labels: { reason: LockConflictReason }): void {
    this.record('lockConflict', labels);
  }

  retry(labels: { component: RetryComponent; reason: string }): void {
    this.record('retry', labels);
  }

  sqsMessage(labels: { result: SqsResult }): void {
    this.record('sqsMessage', labels);
  }

  outboxPublished(count: number): void {
    this.record('outboxPublished', {}, count);
  }

  outboxPublishFailed(count: number): void {
    this.record('outboxPublishFailed', {}, count);
  }

  outboxBacklog(pending: number, oldestAgeSeconds: number): void {
    this.record('outboxBacklog', {}, pending, oldestAgeSeconds);
  }

  pendingReferenceResolution(labels: { outcome: string }): void {
    this.record('pendingReferenceResolution', labels);
  }

  pendingReferenceBacklog(count: number): void {
    this.record('pendingReferenceBacklog', {}, count);
  }

  reconciliation(labels: { consistent: boolean }): void {
    this.record('reconciliation', labels);
  }

  dlqDepth(queue: string, messages: number): void {
    this.record('dlqDepth', { queue }, messages);
  }

  /** Calls of one metric, in order. */
  named(name: MetricName): MetricCall[] {
    return this.calls.filter((call) => call.name === name);
  }

  /** Number of calls of `name` whose labels include every given label. */
  count(name: MetricName, labels: MetricLabels = {}): number {
    return this.matching(name, labels).length;
  }

  /** Sum of the first numeric argument of the matching calls (e.g. published counts). */
  sum(name: MetricName, labels: MetricLabels = {}): number {
    return this.matching(name, labels).reduce((total, call) => total + (call.values[0] ?? 0), 0);
  }

  clear(): void {
    this.calls.length = 0;
  }

  private matching(name: MetricName, labels: MetricLabels): MetricCall[] {
    return this.named(name).filter((call) =>
      Object.entries(labels).every(([key, value]) => call.labels[key] === value),
    );
  }

  private record(name: MetricName, labels: MetricLabels, ...values: number[]): void {
    this.calls.push({ name, labels: { ...labels }, values });
  }
}
