import { cpus } from 'node:os';
import type { SQL } from 'bun';
import { queueDepth } from '../../test/support/sqs';
import { max as maxOf, scrapeMetrics } from './prometheus';

/*
 * Periodic observation of the system under load, from the outside:
 * - PostgreSQL (direct read-only queries): outbox backlog and lag, pending
 *   references, and what the application sessions are doing (pg_stat_activity);
 * - SQS: depth of the wager queue and of the events queue;
 * - every instance's /metrics: the outbox gauges the application itself reports;
 * - `docker stats` of the PostgreSQL and MiniStack containers, and the host CPU.
 * Every source is optional and best effort: a failing probe leaves a gap, it
 * never stops the run.
 */

export interface TimelinePoint {
  /** Seconds since the run started. */
  readonly t: number;
  readonly phase: string;
  readonly outboxPending?: number;
  /** Age of the oldest unpublished outbox row, measured with the host clock. */
  readonly outboxLagMs?: number;
  readonly pendingReferences?: number;
  readonly lockWaiters?: number;
  readonly activeSessions?: number;
  readonly idleInTransaction?: number;
  readonly wagerQueueVisible?: number;
  readonly wagerQueueInFlight?: number;
  readonly eventsQueueVisible?: number;
  /** Max over the instances of the `wallet_outbox_lag_seconds` gauge. */
  readonly gaugeOutboxLagS?: number;
  readonly hostCpuPercent?: number;
}

export interface ContainerSample {
  readonly t: number;
  readonly phase: string;
  readonly name: string;
  readonly cpuPercent: number;
  readonly memoryMiB: number;
}

export interface SamplerOptions {
  /** performance.now() of the run start. */
  readonly t0: number;
  readonly sql: SQL | undefined;
  readonly providerId: string;
  /** application_name of the instance sessions (spawned mode); other sessions are ignored. */
  readonly instanceNames: readonly string[] | undefined;
  readonly wagerQueueUrl: string | undefined;
  readonly eventsQueueUrl: string | undefined;
  readonly targets: readonly string[];
  readonly containers: readonly string[];
  readonly phase: () => string;
}

const TIMELINE_INTERVAL_MS = 1_000;
const ACTIVITY_INTERVAL_MS = 250;
const METRICS_INTERVAL_MS = 2_000;

export class Sampler {
  readonly timeline: TimelinePoint[] = [];
  readonly containers: ContainerSample[] = [];
  /** `phase|state|wait_event_type:wait_event` → sessions seen in that state, summed over the samples. */
  readonly waitEvents: Record<string, number> = {};
  readonly activitySamples: Record<string, number> = {};
  private gaugeOutboxLagS: number | undefined;
  private stopped = false;
  private loops: Promise<void>[] = [];
  private lastCpu = hostCpuTimes();

  constructor(private readonly options: SamplerOptions) {}

  start(): void {
    this.loops = [
      this.every(TIMELINE_INTERVAL_MS, () => this.sampleTimeline()),
      this.every(ACTIVITY_INTERVAL_MS, () => this.sampleActivity()),
      this.every(METRICS_INTERVAL_MS, () => this.sampleGauges()),
      this.every(0, () => this.sampleContainers()),
    ];
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled(this.loops);
  }

  private async every(intervalMs: number, task: () => Promise<void>): Promise<void> {
    while (!this.stopped) {
      const startedAt = performance.now();
      try {
        await task();
      } catch {
        // best effort: a failed probe leaves a gap in the timeline
      }
      const waitMs = intervalMs - (performance.now() - startedAt);
      if (waitMs > 0 && !this.stopped) await Bun.sleep(waitMs);
      else if (intervalMs === 0) await Bun.sleep(250);
    }
  }

  private elapsedSeconds(): number {
    return Math.round((performance.now() - this.options.t0) / 100) / 10;
  }

  private async sampleTimeline(): Promise<void> {
    const t = this.elapsedSeconds();
    const phase = this.options.phase();
    const [database, wager, events] = await Promise.allSettled([
      this.sampleDatabase(),
      this.options.wagerQueueUrl === undefined ? Promise.resolve(undefined) : queueDepth(this.options.wagerQueueUrl),
      this.options.eventsQueueUrl === undefined ? Promise.resolve(undefined) : queueDepth(this.options.eventsQueueUrl),
    ]);
    const cpu = hostCpuTimes();
    const busy = cpu.total - this.lastCpu.total - (cpu.idle - this.lastCpu.idle);
    const hostCpuPercent = cpu.total > this.lastCpu.total ? (busy / (cpu.total - this.lastCpu.total)) * 100 : undefined;
    this.lastCpu = cpu;
    const db = database.status === 'fulfilled' ? database.value : undefined;
    const wagerDepth = wager.status === 'fulfilled' ? wager.value : undefined;
    const eventsDepth = events.status === 'fulfilled' ? events.value : undefined;
    this.timeline.push({
      t,
      phase,
      ...db,
      ...(wagerDepth === undefined
        ? {}
        : { wagerQueueVisible: wagerDepth.visible + wagerDepth.delayed, wagerQueueInFlight: wagerDepth.inFlight }),
      ...(eventsDepth === undefined ? {} : { eventsQueueVisible: eventsDepth.visible + eventsDepth.inFlight }),
      ...(this.gaugeOutboxLagS === undefined ? {} : { gaugeOutboxLagS: this.gaugeOutboxLagS }),
      ...(hostCpuPercent === undefined ? {} : { hostCpuPercent: Math.round(hostCpuPercent * 10) / 10 }),
    });
  }

  private async sampleDatabase(): Promise<Partial<TimelinePoint> | undefined> {
    const sql = this.options.sql;
    if (sql === undefined) return undefined;
    const [outbox] = await sql<Array<{ pending: number; oldest: number | null }>>`
      SELECT count(*)::int AS pending, (extract(epoch FROM min(occurred_at)) * 1000)::float8 AS oldest
        FROM outbox_messages
       WHERE published_at IS NULL`;
    const [pending] = await sql<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting
        FROM wager_transactions
       WHERE status = 'PENDING_REFERENCE' AND provider_id = ${this.options.providerId}`;
    const [sessions] = await sql<Array<{ lock_waiters: number; active: number; idle_in_transaction: number }>>`
      SELECT count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS lock_waiters,
             count(*) FILTER (WHERE state = 'active')::int AS active,
             count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS idle_in_transaction
        FROM pg_stat_activity
       WHERE datname = current_database() AND ${this.sessionFilter(sql)}`;
    const oldest = outbox?.oldest ?? null;
    return {
      outboxPending: outbox?.pending ?? 0,
      outboxLagMs: oldest === null ? 0 : Math.max(Date.now() - oldest, 0),
      pendingReferences: pending?.waiting ?? 0,
      lockWaiters: sessions?.lock_waiters ?? 0,
      activeSessions: sessions?.active ?? 0,
      idleInTransaction: sessions?.idle_in_transaction ?? 0,
    };
  }

  /** What the application sessions are doing right now (state and wait event). */
  private async sampleActivity(): Promise<void> {
    const sql = this.options.sql;
    if (sql === undefined) return;
    const phase = this.options.phase();
    const rows = await sql<Array<{ state: string; wait: string; sessions: number }>>`
      SELECT coalesce(state, 'unknown') AS state,
             CASE WHEN wait_event_type IS NULL THEN 'CPU' ELSE wait_event_type || ':' || wait_event END AS wait,
             count(*)::int AS sessions
        FROM pg_stat_activity
       WHERE datname = current_database() AND state <> 'idle' AND ${this.sessionFilter(sql)}
       GROUP BY 1, 2`;
    this.activitySamples[phase] = (this.activitySamples[phase] ?? 0) + 1;
    for (const row of rows) {
      const key = `${phase}|${row.state}|${row.wait}`;
      this.waitEvents[key] = (this.waitEvents[key] ?? 0) + row.sessions;
    }
  }

  /**
   * Sessions of the instances only: by application_name (= instance id) when the
   * instances are known, otherwise every session but those of this process
   * (they all share this process' application_name).
   */
  private sessionFilter(sql: SQL): SQL.Query<unknown> {
    const names = this.options.instanceNames;
    if (names !== undefined && names.length > 0) {
      return sql`application_name = ANY(${sql.array([...names], 'TEXT')})`;
    }
    return sql`application_name <> current_setting('application_name')`;
  }

  private async sampleGauges(): Promise<void> {
    const scrapes = await Promise.allSettled(this.options.targets.map((target) => scrapeMetrics(target, 5_000)));
    const samples = scrapes.flatMap((scrape) => (scrape.status === 'fulfilled' ? scrape.value : []));
    if (samples.length === 0) return;
    this.gaugeOutboxLagS = maxOf(samples, 'wallet_outbox_lag_seconds') ?? this.gaugeOutboxLagS;
  }

  private async sampleContainers(): Promise<void> {
    if (this.options.containers.length === 0) {
      await Bun.sleep(1_000);
      return;
    }
    const phase = this.options.phase();
    const t = this.elapsedSeconds();
    const output = await runCommand(
      ['docker', 'stats', '--no-stream', '--format', '{{json .}}', ...this.options.containers],
      15_000,
    );
    if (output === undefined) return;
    for (const line of output.split(/\r?\n/)) {
      if (!line.startsWith('{')) continue;
      try {
        const stats = JSON.parse(line) as { Name?: string; CPUPerc?: string; MemUsage?: string };
        const cpuPercent = Number.parseFloat((stats.CPUPerc ?? '').replace('%', ''));
        if (stats.Name === undefined || !Number.isFinite(cpuPercent)) continue;
        this.containers.push({ t, phase, name: stats.Name, cpuPercent, memoryMiB: parseMemoryMiB(stats.MemUsage) });
      } catch {
        // ignore a malformed line
      }
    }
  }
}

function hostCpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const { user, nice, sys, idle: cpuIdle, irq } = cpu.times;
    idle += cpuIdle;
    total += user + nice + sys + cpuIdle + irq;
  }
  return { idle, total };
}

/** "149.9MiB / 7.639GiB" → 149.9 */
function parseMemoryMiB(usage: string | undefined): number {
  const match = /^([\d.]+)\s*([KMGT]?i?B)/i.exec((usage ?? '').trim());
  if (match === null) return 0;
  const value = Number.parseFloat(match[1] ?? '0');
  const unit = (match[2] ?? 'B').toUpperCase();
  const factor: Record<string, number> = {
    B: 1 / 1_048_576,
    KB: 1 / 1_024,
    KIB: 1 / 1_024,
    MB: 1,
    MIB: 1,
    GB: 1_024,
    GIB: 1_024,
    TB: 1_048_576,
    TIB: 1_048_576,
  };
  return Math.round(value * (factor[unit] ?? 1) * 10) / 10;
}

/** Runs a short command; resolves its stdout, or undefined when it fails or times out. */
export async function runCommand(command: readonly string[], timeoutMs: number): Promise<string | undefined> {
  try {
    const child = Bun.spawn([...command], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    try {
      const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return exitCode === 0 ? output : undefined;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}
