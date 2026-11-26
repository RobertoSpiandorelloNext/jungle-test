import type { EmulatorCalibration } from './calibration';
import type { LoadConfig } from './config';
import type { EnvironmentInfo } from './environment';
import type { HistogramEstimate } from './prometheus';
import type { TimelinePoint } from './samplers';
import type { LatencySummary } from './stats';
import type { DuplicateCounters } from './workload';

/** Everything a run measured; written as JSON and rendered into load/results/latest.md. */
export interface LoadResult {
  readonly schemaVersion: 1;
  readonly profile: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  /** Command line that reproduces the run (non-default variables included). */
  readonly command: string;
  readonly mode: 'spawned' | 'external';
  readonly verdict: 'PASS' | 'FAIL';
  readonly problems: readonly string[];
  readonly config: LoadConfig;
  readonly environment: EnvironmentInfo;
  readonly phases: PhaseDurations;
  readonly setup: SetupResults;
  readonly client: ClientResults;
  readonly sqs: SqsResults;
  /** The SQS emulator measured alone before the run (undefined when skipped). */
  readonly emulator: EmulatorCalibration | undefined;
  readonly outbox: OutboxResults;
  readonly drain: DrainResults;
  readonly server: ServerResults;
  readonly database: DatabaseResults | undefined;
  readonly resources: ResourceResults;
  readonly consistency: ConsistencyResults;
  readonly timeline: readonly TimelineSecond[];
  /** Instance logs kept on disk (failed runs or LOAD_KEEP_LOGS=1). */
  readonly logFiles: readonly string[];
}

export interface PhaseDurations {
  readonly instancesStartS: number | undefined;
  readonly walletSetupS: number;
  readonly warmupS: number;
  readonly steadyS: number;
  readonly drainS: number;
  readonly consistencyS: number;
}

export interface SetupResults {
  readonly wallets: number;
  readonly hotWallets: number;
  readonly lowBalanceWallets: number;
  readonly walletCreation: LatencySummary;
}

export interface ClientResults {
  readonly httpRequests: number;
  readonly sqsSends: number;
  /** Original operations started in the window (replays and concurrent copies excluded). */
  readonly operations: number;
  readonly httpRps: number;
  readonly sqsSendsPerS: number;
  readonly operationsPerS: number;
  /** HTTP responses completed per second of the window. */
  readonly perSecond: { readonly min: number; readonly mean: number; readonly max: number };
  readonly latency: {
    readonly http: LatencySummary;
    readonly byLabel: Readonly<Record<string, LatencySummary>>;
    readonly hot: LatencySummary;
    readonly cold: LatencySummary;
    readonly byTarget: Readonly<Record<string, LatencySummary>>;
    /** Successful HTTP answers only (200/202/422). */
    readonly definitive: LatencySummary;
    readonly sqsSend: LatencySummary;
  };
  /** HTTP status → count (-1: no response). */
  readonly statuses: Readonly<Record<string, number>>;
  /** failureCode → count of 422 answers. */
  readonly rejections: Readonly<Record<string, number>>;
  /** Error code → count of HTTP errors (anything but 200/202/422) and failed SQS sends. */
  readonly errors: Readonly<Record<string, number>>;
  readonly errorRate: number;
  readonly businessRejectionRate: number;
  readonly pendingRate: number;
  /** Requests sent, by label (BET, WIN, ..., REPLAY, CONCURRENT_DUPLICATE) and channel. */
  readonly sentByLabel: Readonly<Record<string, number>>;
  readonly requestedActions: Readonly<Record<string, number>>;
  readonly fallbacks: number;
  readonly duplicates: DuplicateCounters;
  readonly idempotencyViolations: number;
  readonly violationExamples: readonly string[];
  readonly cpu: { readonly userS: number; readonly systemS: number; readonly cores: number };
}

export interface SqsResults {
  readonly enabled: boolean;
  /** Send → start of processing (row timestamp, host clock) for SQS operations started in the window. */
  readonly endToEnd: LatencySummary;
  readonly endToEndHot: LatencySummary;
  readonly endToEndCold: LatencySummary;
  /** Messages settled by the consumers per second during the window (server counters). */
  readonly consumedPerS: number | undefined;
  readonly maxQueueDepth: number | undefined;
  readonly deadLetterMessages: number | undefined;
}

export interface OutboxResults {
  /** Outbox rows of events that occurred during the window. */
  readonly events: number | undefined;
  /** Of those, still unpublished when the run ended (drain incomplete). */
  readonly unpublished: number | undefined;
  /** published_at − occurred_at of the published ones (ms). */
  readonly publishDelay: LatencySummary | undefined;
  readonly maxBacklog: number | undefined;
  readonly maxLagMs: number | undefined;
  readonly gaugeMaxLagS: number | undefined;
  readonly republished: number | undefined;
  readonly delivery: EventDeliveryResults | undefined;
}

export interface EventDeliveryResults {
  readonly received: number;
  readonly unique: number;
  readonly duplicates: number;
  /** Receive time − occurredAt for events that occurred during the window (ms). */
  readonly latency: LatencySummary;
}

export interface DrainResults {
  readonly completed: boolean;
  readonly totalS: number;
  readonly wagerQueueEmptyS: number | undefined;
  readonly pendingResolvedS: number | undefined;
  readonly outboxEmptyS: number | undefined;
  readonly eventsDeliveredS: number | undefined;
  readonly remaining: Readonly<Record<string, number>>;
}

export interface ServerResults {
  readonly elapsedS: number;
  readonly transactions: Readonly<Record<string, number>>;
  readonly newTransactionsPerS: number;
  readonly duplicates: Readonly<Record<string, number>>;
  readonly conflicts: Readonly<Record<string, number>>;
  readonly lockConflicts: Readonly<Record<string, number>>;
  readonly retries: Readonly<Record<string, number>>;
  readonly sqsMessages: Readonly<Record<string, number>>;
  readonly outboxPublished: number;
  readonly outboxPublishFailures: number;
  readonly pendingResolutions: Readonly<Record<string, number>>;
  /** wallet_processing_duration_seconds by channel/outcome (bucket estimates). */
  readonly processing: Readonly<Record<string, HistogramEstimate>>;
  /** wallet_http_request_duration_seconds of POST /wagering/transactions. */
  readonly httpSubmit: HistogramEstimate;
  readonly instances: readonly InstanceUsage[];
}

export interface InstanceUsage {
  readonly name: string;
  readonly cpuCores: number | undefined;
  readonly rssMiB: number | undefined;
  readonly eventLoopLagP99Ms: number | undefined;
}

export interface DatabaseResults {
  readonly commitsPerS: number;
  readonly rollbacks: number;
  readonly deadlocks: number;
  readonly lockWaiters: { readonly max: number; readonly mean: number };
  readonly activeSessions: { readonly max: number; readonly mean: number };
  /**
   * Where the busy instance sessions were during the window: share of the observed
   * busy sessions, and mean number of sessions in that state per sample (250 ms).
   */
  readonly waitEvents: ReadonlyArray<{
    readonly state: string;
    readonly wait: string;
    readonly share: number;
    readonly perSample: number;
  }>;
  readonly transactions: ReadonlyArray<{ readonly kind: string; readonly status: string; readonly failureCode: string; readonly count: number }>;
  readonly pendingReferenceEvents: number;
}

export interface ContainerUsage {
  readonly name: string;
  readonly role: string;
  readonly cpuMeanPercent: number;
  readonly cpuMaxPercent: number;
  readonly memoryMaxMiB: number;
  readonly samples: number;
}

export interface ResourceResults {
  /** docker stats during the steady window. */
  readonly containers: readonly ContainerUsage[];
  /** docker stats during the drain (no client load). */
  readonly containersDrain: readonly ContainerUsage[];
  readonly hostCpu: { readonly meanPercent: number; readonly maxPercent: number } | undefined;
  /** Mean busy logical CPUs of the host during the window (hostCpu × logical CPUs). */
  readonly hostBusyCores: number | undefined;
  /** CPU of the host processes by group (Windows only). */
  readonly hostProcesses: ReadonlyArray<{ readonly group: string; readonly cores: number; readonly processes: number }>;
}

export interface ConsistencyResults {
  readonly reconciliations: {
    readonly total: number;
    readonly consistent: number;
    readonly inconsistent: readonly string[];
    readonly errors: number;
    readonly latency: LatencySummary;
  };
  /** assertLedgerConsistency (direct SQL): "ok", the error, or "skipped". */
  readonly ledger: string;
  readonly failedTransactions: number | undefined;
  readonly unsettledTransactions: number | undefined;
  /** PROCESSED balance-moving transactions without exactly one ledger entry (and entries of other transactions). */
  readonly ledgerMismatches: number | undefined;
  /** Delivered operations without a stored transaction. */
  readonly missingOperations: number | undefined;
  /** HTTP answers whose transactionId differs from the stored row. */
  readonly transactionIdMismatches: number | undefined;
}

export interface TimelineSecond extends TimelinePoint {
  readonly httpCompleted?: number;
  readonly httpErrors?: number;
  readonly sqsSent?: number;
}
