import { OPERATION_KINDS } from './config';
import type { ContainerInfo } from './environment';
import { type HistogramEstimate, type Sample as MetricSample, delta, histogram, sum, sumBy } from './prometheus';
import type {
  ClientResults,
  ContainerUsage,
  DatabaseResults,
  InstanceUsage,
  ResourceResults,
  ServerResults,
  TimelineSecond,
} from './result';
import type { ContainerSample, TimelinePoint } from './samplers';
import { countBy, ratio, round, summarize } from './stats';
import type { Sample, Workload } from './workload';

/** Measurement window in ms relative to the run start (performance clock). */
export interface Window {
  readonly start: number;
  readonly end: number;
}

const DEFINITIVE = new Set([200, 202, 422]);
const ORIGINAL_LABELS: ReadonlySet<string> = new Set(OPERATION_KINDS);

export function inWindow(sample: Sample, window: Window): boolean {
  return sample.startedAt >= window.start && sample.startedAt < window.end;
}

export function clientResults(
  workload: Workload,
  window: Window,
  targetNames: readonly string[],
  cpu: { readonly userS: number; readonly systemS: number },
): ClientResults {
  const durationS = (window.end - window.start) / 1_000;
  const measured = workload.samples.filter((sample) => inWindow(sample, window));
  const http = measured.filter((sample) => sample.channel === 'http');
  const sqs = measured.filter((sample) => sample.channel === 'sqs');
  const latencies = (samples: readonly Sample[]): number[] => samples.map((sample) => sample.latencyMs);
  const group = (samples: readonly Sample[], key: (sample: Sample) => string) => {
    const groups = new Map<string, Sample[]>();
    for (const sample of samples) {
      const name = key(sample);
      const list = groups.get(name) ?? [];
      list.push(sample);
      groups.set(name, list);
    }
    return Object.fromEntries([...groups.entries()].sort().map(([name, list]) => [name, summarize(latencies(list))]));
  };

  const failedHttp = http.filter((sample) => !DEFINITIVE.has(sample.status));
  const failedSqs = sqs.filter((sample) => sample.status !== 0);
  const perSecond = new Array<number>(Math.max(Math.floor(durationS), 1)).fill(0);
  for (const sample of http) {
    const second = Math.floor((sample.startedAt + sample.latencyMs - window.start) / 1_000);
    if (second >= 0 && second < perSecond.length) perSecond[second] = (perSecond[second] ?? 0) + 1;
  }
  const total = http.length + sqs.length;
  const wallSeconds = durationS;

  return {
    httpRequests: http.length,
    sqsSends: sqs.length,
    operations: measured.filter((sample) => ORIGINAL_LABELS.has(sample.label)).length,
    httpRps: round(http.length / durationS, 1),
    sqsSendsPerS: round(sqs.length / durationS, 1),
    operationsPerS: round(measured.filter((sample) => ORIGINAL_LABELS.has(sample.label)).length / durationS, 1),
    perSecond: {
      min: Math.min(...perSecond),
      mean: round(perSecond.reduce((a, b) => a + b, 0) / perSecond.length, 1),
      max: Math.max(...perSecond),
    },
    latency: {
      http: summarize(latencies(http)),
      byLabel: group(http, (sample) => sample.label),
      hot: summarize(latencies(http.filter((sample) => sample.hot))),
      cold: summarize(latencies(http.filter((sample) => !sample.hot))),
      byTarget: group(http, (sample) => targetNames[sample.target] ?? String(sample.target)),
      definitive: summarize(latencies(http.filter((sample) => DEFINITIVE.has(sample.status)))),
      sqsSend: summarize(latencies(sqs.filter((sample) => sample.status === 0))),
    },
    statuses: countBy(http, (sample) => String(sample.status)),
    rejections: countBy(
      http.filter((sample) => sample.status === 422),
      (sample) => sample.code ?? 'UNKNOWN',
    ),
    errors: countBy([...failedHttp, ...failedSqs], (sample) => `${sample.channel}:${sample.code ?? sample.status}`),
    errorRate: ratio(failedHttp.length + failedSqs.length, total),
    businessRejectionRate: ratio(http.filter((sample) => sample.status === 422).length, http.length),
    pendingRate: ratio(http.filter((sample) => sample.status === 202).length, http.length),
    sentByLabel: countBy(measured, (sample) => `${sample.label}/${sample.channel}`),
    requestedActions: { ...workload.requestedActions },
    fallbacks: workload.fallbacks,
    duplicates: { ...workload.duplicates },
    idempotencyViolations: workload.violationCount,
    violationExamples: [...workload.violations],
    cpu: {
      userS: round(cpu.userS, 1),
      systemS: round(cpu.systemS, 1),
      cores: round((cpu.userS + cpu.systemS) / wallSeconds, 2),
    },
  };
}

/** Counters of every instance between two scrapes (`before` and `after` hold all instances). */
export function serverResults(
  before: readonly MetricSample[],
  after: readonly MetricSample[],
  elapsedS: number,
  instanceNames: readonly string[],
): ServerResults {
  const d = delta(before, after);
  const processing: Record<string, HistogramEstimate> = {};
  const groups = sumBy(d, 'wallet_processing_duration_seconds_count', ['channel', 'outcome']);
  for (const key of Object.keys(groups)) {
    const filter = Object.fromEntries(key.split(',').map((pair) => pair.split('=') as [string, string]));
    processing[key] = roundHistogram(histogram(d, 'wallet_processing_duration_seconds', filter));
  }
  const instances: InstanceUsage[] = instanceNames.map((name) => {
    const cpu = sumOrUndefined(d, 'process_cpu_seconds_total', { instance: name });
    const rss = sumOrUndefined(after, 'process_resident_memory_bytes', { instance: name });
    const lag = sumOrUndefined(after, 'nodejs_eventloop_lag_p99_seconds', { instance: name });
    return {
      name,
      cpuCores: cpu === undefined ? undefined : round(cpu / elapsedS, 2),
      rssMiB: rss === undefined ? undefined : round(rss / 1_048_576, 0),
      eventLoopLagP99Ms: lag === undefined ? undefined : round(lag * 1_000, 1),
    };
  });
  return {
    elapsedS: round(elapsedS, 1),
    transactions: sumBy(d, 'wallet_wager_transactions_total', ['channel', 'kind', 'status', 'replay']),
    // Worker resolutions (channel="worker") settle transactions already counted when they arrived.
    newTransactionsPerS: round(
      (sum(d, 'wallet_wager_transactions_total', { replay: 'false' }) -
        sum(d, 'wallet_wager_transactions_total', { replay: 'false', channel: 'worker' })) /
        elapsedS,
      1,
    ),
    duplicates: sumBy(d, 'wallet_duplicates_detected_total', ['layer', 'channel']),
    conflicts: sumBy(d, 'wallet_idempotency_conflicts_total', ['type', 'channel']),
    lockConflicts: sumBy(d, 'wallet_lock_conflicts_total', ['reason']),
    retries: sumBy(d, 'wallet_retries_total', ['component', 'reason']),
    sqsMessages: sumBy(d, 'wallet_sqs_messages_total', ['result']),
    outboxPublished: sum(d, 'wallet_outbox_published_total'),
    outboxPublishFailures: sum(d, 'wallet_outbox_publish_failures_total'),
    pendingResolutions: sumBy(d, 'wallet_pending_reference_resolutions_total', ['outcome']),
    processing,
    httpSubmit: roundHistogram(
      histogram(d, 'wallet_http_request_duration_seconds', { method: 'POST', route: '/wagering/transactions' }),
    ),
    instances,
  };
}

function sumOrUndefined(
  samples: readonly MetricSample[],
  name: string,
  filter: Readonly<Record<string, string>>,
): number | undefined {
  return samples.some((sample) => sample.name === name) ? sum(samples, name, filter) : undefined;
}

function roundHistogram(estimate: HistogramEstimate): HistogramEstimate {
  const r = (value: number | undefined): number | undefined => (value === undefined ? undefined : round(value, 1));
  return {
    count: estimate.count,
    meanMs: round(estimate.meanMs, 1),
    p50Ms: r(estimate.p50Ms),
    p95Ms: r(estimate.p95Ms),
    p99Ms: r(estimate.p99Ms),
  };
}

export interface DatabaseCounters {
  readonly commits: number;
  readonly rollbacks: number;
  readonly deadlocks: number;
}

export function databaseResults(
  before: DatabaseCounters,
  after: DatabaseCounters,
  elapsedS: number,
  timeline: readonly TimelinePoint[],
  waitEvents: Readonly<Record<string, number>>,
  activitySamples: Readonly<Record<string, number>>,
  transactions: DatabaseResults['transactions'],
  pendingReferenceEvents: number,
): DatabaseResults {
  const steady = timeline.filter((point) => point.phase === 'steady');
  const stat = (values: number[]) => ({
    max: values.length === 0 ? 0 : Math.max(...values),
    mean: values.length === 0 ? 0 : round(values.reduce((a, b) => a + b, 0) / values.length, 1),
  });
  const samples = activitySamples['steady'] ?? 0;
  const events = Object.entries(waitEvents)
    .filter(([key]) => key.startsWith('steady|'))
    .map(([key, count]) => {
      const [, state = '', wait = ''] = key.split('|');
      return { state, wait, sessions: count };
    });
  const totalSessions = events.reduce((total, event) => total + event.sessions, 0);
  return {
    commitsPerS: round((after.commits - before.commits) / elapsedS, 1),
    rollbacks: after.rollbacks - before.rollbacks,
    deadlocks: after.deadlocks - before.deadlocks,
    lockWaiters: stat(steady.map((point) => point.lockWaiters ?? 0)),
    activeSessions: stat(steady.map((point) => point.activeSessions ?? 0)),
    waitEvents: events
      .sort((a, b) => b.sessions - a.sessions)
      .map((event) => ({
        state: event.state,
        wait: event.wait,
        share: round(ratio(event.sessions, totalSessions), 3),
        perSample: samples === 0 ? 0 : round(event.sessions / samples, 2),
      })),
    transactions,
    pendingReferenceEvents,
  };
}

export function resourceResults(
  containerSamples: readonly ContainerSample[],
  containers: readonly ContainerInfo[],
  timeline: readonly TimelinePoint[],
  logicalCpus: number,
  hostProcesses: ResourceResults['hostProcesses'],
): ResourceResults {
  const usage = (phase: string): ContainerUsage[] => {
    const inPhase = containerSamples.filter((sample) => sample.phase === phase);
    const names = [...new Set(inPhase.map((sample) => sample.name))].sort((a, b) => a.localeCompare(b));
    return names.map((name) => {
      const own = inPhase.filter((sample) => sample.name === name);
      const cpu = own.map((sample) => sample.cpuPercent);
      return {
        name,
        role: containers.find((container) => container.name === name)?.role ?? 'unknown',
        cpuMeanPercent: round(cpu.reduce((a, b) => a + b, 0) / cpu.length, 1),
        cpuMaxPercent: round(Math.max(...cpu), 1),
        memoryMaxMiB: round(Math.max(...own.map((sample) => sample.memoryMiB)), 0),
        samples: own.length,
      };
    });
  };
  const hostCpu = timeline
    .filter((point) => point.phase === 'steady' && point.hostCpuPercent !== undefined)
    .map((point) => point.hostCpuPercent ?? 0);
  return {
    containers: usage('steady'),
    containersDrain: usage('drain'),
    hostCpu:
      hostCpu.length === 0
        ? undefined
        : {
            meanPercent: round(hostCpu.reduce((a, b) => a + b, 0) / hostCpu.length, 1),
            maxPercent: round(Math.max(...hostCpu), 1),
          },
    hostBusyCores:
      hostCpu.length === 0 ? undefined : round(((hostCpu.reduce((a, b) => a + b, 0) / hostCpu.length) * logicalCpus) / 100, 1),
    hostProcesses,
  };
}

/** Per-second timeline: sampler points merged with the client completions of that second. */
export function timelineSeconds(points: readonly TimelinePoint[], samples: readonly Sample[]): TimelineSecond[] {
  const client = new Map<number, { httpCompleted: number; httpErrors: number; sqsSent: number }>();
  for (const sample of samples) {
    const second = Math.floor((sample.startedAt + sample.latencyMs) / 1_000);
    const bucket = client.get(second) ?? { httpCompleted: 0, httpErrors: 0, sqsSent: 0 };
    if (sample.channel === 'http') {
      bucket.httpCompleted += 1;
      if (!DEFINITIVE.has(sample.status)) bucket.httpErrors += 1;
    } else if (sample.status === 0) {
      bucket.sqsSent += 1;
    }
    client.set(second, bucket);
  }
  return points.map((point) => ({ ...point, ...client.get(Math.floor(point.t)) }));
}
