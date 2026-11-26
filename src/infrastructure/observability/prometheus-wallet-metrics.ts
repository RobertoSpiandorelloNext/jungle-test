import { Counter, Gauge, Histogram } from '@prometheus-io/client';
import type {
  Channel,
  ConflictType,
  DuplicateLayer,
  LockConflictReason,
  RetryComponent,
  SqsResult,
  WalletMetrics,
} from '../../application/ports/metrics';
import type { MetricsRegistry } from './metrics-registry';

/** Seconds; covers fast replays (a few ms) up to lock waits close to the lock timeout. */
export const LATENCY_BUCKETS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/**
 * WalletMetrics port on top of a Prometheus registry. Every series is prefixed
 * with `wallet_`; label values are bounded sets (kinds, statuses, channels,
 * error codes), never identifiers.
 */
export class PrometheusWalletMetrics implements WalletMetrics {
  private readonly transactions: Counter<'kind' | 'status' | 'channel' | 'replay'>;
  private readonly duration: Histogram<'channel' | 'outcome'>;
  private readonly duplicates: Counter<'layer' | 'channel'>;
  private readonly conflicts: Counter<'type' | 'channel'>;
  private readonly lockConflicts: Counter<'reason'>;
  private readonly retries: Counter<'component' | 'reason'>;
  private readonly sqsMessages: Counter<'result'>;
  private readonly dlqMessages: Gauge<'queue'>;
  private readonly outboxPending: Gauge;
  private readonly outboxLag: Gauge;
  private readonly outboxPublishedTotal: Counter;
  private readonly outboxFailures: Counter;
  private readonly pendingReferences: Gauge;
  private readonly pendingResolutions: Counter<'outcome'>;
  private readonly reconciliations: Counter<'result'>;
  private readonly reconciliationMismatches: Counter;

  constructor(registry: MetricsRegistry) {
    const registers = [registry];
    this.transactions = new Counter({
      name: 'wallet_wager_transactions_total',
      help: 'Wager transactions handled, by kind, resulting status, channel and idempotent replay.',
      labelNames: ['kind', 'status', 'channel', 'replay'] as const,
      registers,
    });
    this.duration = new Histogram({
      name: 'wallet_processing_duration_seconds',
      help: 'Time to handle one wager transaction request, by channel and outcome.',
      labelNames: ['channel', 'outcome'] as const,
      buckets: [...LATENCY_BUCKETS],
      registers,
    });
    this.duplicates = new Counter({
      name: 'wallet_duplicates_detected_total',
      help: 'Duplicate deliveries detected, by layer (idempotency key or inbox) and channel.',
      labelNames: ['layer', 'channel'] as const,
      registers,
    });
    this.conflicts = new Counter({
      name: 'wallet_idempotency_conflicts_total',
      help: 'Requests refused because an identity was reused with a different payload.',
      labelNames: ['type', 'channel'] as const,
      registers,
    });
    this.lockConflicts = new Counter({
      name: 'wallet_lock_conflicts_total',
      help: 'Concurrency conflicts on wallet rows (lock timeout, deadlock, serialization, version mismatch).',
      labelNames: ['reason'] as const,
      registers,
    });
    this.retries = new Counter({
      name: 'wallet_retries_total',
      help: 'Retries performed, by component and reason.',
      labelNames: ['component', 'reason'] as const,
      registers,
    });
    this.sqsMessages = new Counter({
      name: 'wallet_sqs_messages_total',
      help: 'SQS messages handled by the consumer, by result.',
      labelNames: ['result'] as const,
      registers,
    });
    this.dlqMessages = new Gauge({
      name: 'wallet_sqs_dlq_messages',
      help: 'Approximate number of messages in a dead-letter queue (sampled).',
      labelNames: ['queue'] as const,
      registers,
    });
    this.outboxPending = new Gauge({
      name: 'wallet_outbox_pending_messages',
      help: 'Outbox messages not published yet (sampled).',
      registers,
    });
    this.outboxLag = new Gauge({
      name: 'wallet_outbox_lag_seconds',
      help: 'Age of the oldest unpublished outbox message (sampled; 0 when empty).',
      registers,
    });
    this.outboxPublishedTotal = new Counter({
      name: 'wallet_outbox_published_total',
      help: 'Outbox messages published to the broker.',
      registers,
    });
    this.outboxFailures = new Counter({
      name: 'wallet_outbox_publish_failures_total',
      help: 'Outbox messages whose publication failed and was rescheduled.',
      registers,
    });
    this.pendingReferences = new Gauge({
      name: 'wallet_pending_reference_transactions',
      help: 'Transactions waiting for their referenced transaction (sampled).',
      registers,
    });
    this.pendingResolutions = new Counter({
      name: 'wallet_pending_reference_resolutions_total',
      help: 'Scheduled attempts to resolve PENDING_REFERENCE transactions, by outcome.',
      labelNames: ['outcome'] as const,
      registers,
    });
    this.reconciliations = new Counter({
      name: 'wallet_reconciliations_total',
      help: 'Wallet reconciliations run, by result.',
      labelNames: ['result'] as const,
      registers,
    });
    this.reconciliationMismatches = new Counter({
      name: 'wallet_reconciliation_mismatches_total',
      help: 'Reconciliations that found the stored balance diverging from the ledger.',
      registers,
    });
  }

  transactionCompleted(labels: { kind: string; status: string; channel: Channel; replay: boolean }): void {
    this.transactions.inc({
      kind: labels.kind,
      status: labels.status,
      channel: labels.channel,
      replay: String(labels.replay),
    });
  }

  processingDuration(labels: { channel: Channel; outcome: string }, seconds: number): void {
    if (isNonNegative(seconds)) this.duration.observe({ channel: labels.channel, outcome: labels.outcome }, seconds);
  }

  duplicateDetected(labels: { layer: DuplicateLayer; channel: Channel }): void {
    this.duplicates.inc({ layer: labels.layer, channel: labels.channel });
  }

  idempotencyConflict(labels: { type: ConflictType; channel: Channel }): void {
    this.conflicts.inc({ type: labels.type, channel: labels.channel });
  }

  lockConflict(labels: { reason: LockConflictReason }): void {
    this.lockConflicts.inc({ reason: labels.reason });
  }

  retry(labels: { component: RetryComponent; reason: string }): void {
    this.retries.inc({ component: labels.component, reason: labels.reason });
  }

  sqsMessage(labels: { result: SqsResult }): void {
    this.sqsMessages.inc({ result: labels.result });
  }

  outboxPublished(count: number): void {
    if (count > 0) this.outboxPublishedTotal.inc(count);
  }

  outboxPublishFailed(count: number): void {
    if (count > 0) this.outboxFailures.inc(count);
  }

  outboxBacklog(pending: number, oldestAgeSeconds: number): void {
    if (isNonNegative(pending)) this.outboxPending.set(pending);
    if (isNonNegative(oldestAgeSeconds)) this.outboxLag.set(oldestAgeSeconds);
  }

  pendingReferenceResolution(labels: { outcome: string }): void {
    this.pendingResolutions.inc({ outcome: labels.outcome });
  }

  pendingReferenceBacklog(count: number): void {
    if (isNonNegative(count)) this.pendingReferences.set(count);
  }

  reconciliation(labels: { consistent: boolean }): void {
    this.reconciliations.inc({ result: labels.consistent ? 'consistent' : 'inconsistent' });
    if (!labels.consistent) this.reconciliationMismatches.inc();
  }

  dlqDepth(queue: string, messages: number): void {
    if (isNonNegative(messages)) this.dlqMessages.set({ queue }, messages);
  }
}

function isNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}
