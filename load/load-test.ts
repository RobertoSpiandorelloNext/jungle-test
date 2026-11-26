import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GetQueueUrlCommand } from '@aws-sdk/client-sqs';
import { SQL } from 'bun';
import {
  assertLedgerConsistency,
  createDatabaseIfMissing,
  databaseName,
  databaseUrl,
  recreateDatabase,
  withSchemaMigrator,
} from '../test/support/database';
import { type AppInstance, InstanceCluster } from '../test/support/instances';
import {
  baseSqsConfig,
  createTestQueues,
  deleteTestQueues,
  queueDepth,
  sendMessage,
  type TestQueues,
  testSqsClient,
} from '../test/support/sqs';
import {
  type DatabaseCounters,
  type Window,
  clientResults,
  databaseResults,
  resourceResults,
  serverResults,
  timelineSeconds,
} from './lib/analysis';
import { type EmulatorCalibration, calibrateEmulator } from './lib/calibration';
import { CONSUMER_DEFAULTS, type LoadConfig, LoadConfigError, loadLoadConfig } from './lib/config';
import { type EnvironmentInfo, collectEnvironment, portOf } from './lib/environment';
import { EventsConsumer } from './lib/events-consumer';
import { processCpuSnapshot, processGroupUsage } from './lib/host-processes';
import { type Sample as MetricSample, max as maxMetric, scrapeMetrics } from './lib/prometheus';
import { writeLatestReport } from './lib/report';
import type {
  ConsistencyResults,
  DatabaseResults,
  DrainResults,
  LoadResult,
  OutboxResults,
  SqsResults,
} from './lib/result';
import { Sampler } from './lib/samplers';
import { Fifo, type LatencySummary, round, summarize } from './lib/stats';
import { type LoadWallet, type SqsChannel, Workload, errorName } from './lib/workload';

/*
 * `bun run test:load` — load test of the wagering processor (challenge §14).
 *
 * By default it starts INSTANCES (3) real processes (`bun run src/main.ts`, all
 * roles) on a dedicated database (wagering_load, recreated and migrated) and on
 * unique SQS queues of the compose MiniStack, then:
 *   1. setup   — opens WALLETS wallets through the API (a few hot ones, some with
 *                a small balance);
 *   2. warm-up — WARMUP_S of the same load, not measured;
 *   3. steady  — DURATION_S of load from CONCURRENCY closed-loop workers sending
 *                the mix of MIX over HTTP and SQS (SQS_SHARE), HOT_SHARE of it on
 *                HOT_WALLETS wallets;
 *   4. drain   — until the wager queue is empty, nothing is pending and every
 *                outbox event is published (and received downstream);
 *   5. checks  — reconciliation of every wallet through the API, ledger
 *                consistency in SQL and bookkeeping invariants.
 * With TARGET_URLS it targets an already running stack instead (see README).
 * Results: load/results/<timestamp>-<profile>.json and load/results/latest.md.
 */

const LOAD_DATABASE = 'wagering_load';
const RESULTS_DIR = resolve(import.meta.dir, 'results');
const PROGRESS_INTERVAL_MS = 5_000;
const SETUP_CONCURRENCY = 16;
const RECONCILIATION_CONCURRENCY = 16;
const DEFINITIVE = new Set([200, 202, 422]);

/** Variables echoed in the reproduction command when set. */
const ECHOED_VARIABLES = [
  'LOAD_PROFILE',
  'DURATION_S',
  'WARMUP_S',
  'CONCURRENCY',
  'TARGET_RPS',
  'WALLETS',
  'HOT_WALLETS',
  'HOT_SHARE',
  'LOW_BALANCE_SHARE',
  'INITIAL_BALANCE',
  'LOW_INITIAL_BALANCE',
  'SQS_SHARE',
  'MIX',
  'INSTANCES',
  'TARGET_URLS',
  'EVENTS_CONSUMERS',
  'SEED',
  'REQUEST_TIMEOUT_MS',
  'DRAIN_TIMEOUT_S',
  'LOAD_REUSE_DATABASE',
] as const;

interface Infrastructure {
  readonly mode: 'spawned' | 'external';
  readonly targets: readonly string[];
  readonly targetNames: readonly string[];
  readonly instances: readonly AppInstance[];
  readonly instanceNames: readonly string[] | undefined;
  readonly databaseUrl: string | undefined;
  readonly sqsEndpoint: string | undefined;
  readonly wagerQueueUrl: string | undefined;
  readonly deadLetterQueueUrl: string | undefined;
  readonly eventsQueueUrl: string | undefined;
  readonly instancesStartS: number | undefined;
}

/** Everything that must be released, whatever happens. */
class Resources {
  cluster: InstanceCluster | undefined;
  queues: TestQueues | undefined;
  sql: SQL | undefined;
  sampler: Sampler | undefined;
  events: EventsConsumer | undefined;
  private closing: Promise<void> | undefined;

  close(mode: 'graceful' | 'kill' = 'graceful'): Promise<void> {
    this.closing ??= (async () => {
      await Promise.allSettled([this.sampler?.stop(), this.events?.stop()]);
      if (this.cluster !== undefined) {
        await (mode === 'kill' ? this.cluster.killAll() : this.cluster.stopAll()).catch((error: unknown) => {
          console.error(`[load] stopping the instances failed: ${String(error)}`);
          return this.cluster?.killAll();
        });
      }
      await (this.queues === undefined ? deleteTestQueues() : deleteTestQueues(this.queues)).catch((error: unknown) =>
        console.error(`[load] deleting the test queues failed: ${String(error)}`),
      );
      await this.sql?.close({ timeout: 5 }).catch(() => undefined);
    })();
    return this.closing;
  }
}

async function main(): Promise<number> {
  const config = loadLoadConfig();
  const runId = randomUUID().slice(0, 8);
  const providerId = `load-${runId}`;
  const startedAt = new Date();
  const t0 = performance.now();
  const epochT0 = Date.now();
  const resources = new Resources();
  let phase = 'setup';
  const log = (message: string): void => {
    console.log(`[load ${((performance.now() - t0) / 1_000).toFixed(1).padStart(6)}s] ${message}`);
  };

  process.once('SIGINT', () => {
    log('interrupted: killing the instances and deleting the queues');
    void resources.close('kill').finally(() => process.exit(130));
  });

  try {
    log(`profile "${config.profile}": ${describeConfig(config)}`);
    let emulator: EmulatorCalibration | undefined;
    if (config.calibrateSqs && config.sqsShare + config.eventsConsumers > 0) {
      log('calibrating the SQS emulator alone: 2 rounds of 5 s of SendMessageBatch from 3 senders');
      emulator = await calibrateEmulator(5).catch((error: unknown) => {
        log(`emulator calibration failed: ${errorName(error)}`);
        return undefined;
      });
      if (emulator !== undefined) {
        log(`emulator: ${emulator.rounds.map((r) => `${r.messagesPerS} msg/s from depth ${r.depthBefore}`).join(', ')}`);
      }
    }
    const infra =
      config.targetUrls === undefined
        ? await startInstances(config, runId, resources, log)
        : await connectToStack(config, config.targetUrls, log);
    const sql = infra.databaseUrl === undefined ? undefined : openDatabase(infra.databaseUrl);
    resources.sql = sql;
    const environment = await collectEnvironment({
      sql,
      sqsEndpoint: infra.sqsEndpoint,
      databasePort: portOf(infra.databaseUrl, 5432),
      sqsPort: portOf(infra.sqsEndpoint, 4566),
    });
    log(`environment: ${environment.cpuModel}, ${environment.logicalCpus} logical CPUs, Bun ${environment.bun}`);

    // ---- 1. setup ----------------------------------------------------------------
    const setupStartedAt = performance.now();
    const { wallets, latencies: walletLatencies } = await openWallets(config, infra.targets);
    const walletSetupS = (performance.now() - setupStartedAt) / 1_000;
    log(`opened ${wallets.length} wallets in ${walletSetupS.toFixed(1)} s`);

    const sqs: SqsChannel | undefined =
      infra.wagerQueueUrl === undefined || config.sqsShare === 0
        ? undefined
        : {
            send: async (envelope, groupId) => {
              await sendMessage(infra.wagerQueueUrl ?? '', envelope, { groupId });
            },
          };
    const workload = new Workload({ config, providerId, targets: infra.targets, wallets, sqs, t0 });
    const sampler = new Sampler({
      t0,
      sql,
      providerId,
      instanceNames: infra.instanceNames,
      wagerQueueUrl: infra.wagerQueueUrl,
      eventsQueueUrl: infra.eventsQueueUrl,
      targets: infra.targets,
      containers: environment.containers.map((container) => container.name),
      phase: () => phase,
    });
    resources.sampler = sampler;
    sampler.start();
    const events =
      config.eventsConsumers > 0 && infra.eventsQueueUrl !== undefined ? new EventsConsumer(infra.eventsQueueUrl) : undefined;
    resources.events = events;
    events?.start(config.eventsConsumers);

    // ---- 2. warm-up and 3. steady load ------------------------------------------------
    const stopFlag = { stopped: false };
    phase = 'warmup';
    log(`warm-up: ${config.warmupS} s with ${config.concurrency} workers`);
    const workers = Array.from({ length: config.concurrency }, (_, index) =>
      workload.runWorker(index, () => stopFlag.stopped),
    );
    await runFor(config.warmupS * 1_000, workload, log, 'warm-up');

    const steadyStart = performance.now();
    phase = 'steady';
    const processesStart = processCpuSnapshot().then((snapshot) => ({ snapshot, at: performance.now() }));
    const [scrapeStart, countersStart] = await Promise.all([scrapeAll(infra.targets), databaseCounters(sql)]);
    const cpuStart = process.cpuUsage();
    log(`steady: ${config.durationS} s`);
    await runFor(config.durationS * 1_000, workload, log, 'steady');
    const steadyEnd = performance.now();
    const processesEnd = processCpuSnapshot().then((snapshot) => ({ snapshot, at: performance.now() }));
    stopFlag.stopped = true;
    phase = 'drain';
    await Promise.all(workers);
    await workload.flush();
    const cpuUsed = process.cpuUsage(cpuStart);
    const [scrapeEnd, countersEnd] = await Promise.all([scrapeAll(infra.targets), databaseCounters(sql)]);
    const [processesBefore, processesAfter] = await Promise.all([processesStart, processesEnd]);
    const hostProcesses = processGroupUsage(
      processesBefore.snapshot,
      processesAfter.snapshot,
      (processesAfter.at - processesBefore.at) / 1_000,
    );
    const serverElapsedS = (performance.now() - steadyStart) / 1_000;
    const window: Window = { start: steadyStart - t0, end: steadyEnd - t0 };
    log(`steady load finished; in-flight requests done after ${((performance.now() - steadyEnd) / 1_000).toFixed(1)} s`);

    // ---- 4. drain ---------------------------------------------------------------------------
    const drainStart = performance.now();
    const drain = await waitForDrain({ config, infra, sql, providerId, epochT0, events, log });
    log(drain.completed ? `drained in ${drain.totalS} s` : `drain incomplete after ${drain.totalS} s: ${JSON.stringify(drain.remaining)}`);
    const drainS = (performance.now() - drainStart) / 1_000;
    const scrapeDrained = await scrapeAll(infra.targets);
    await sampler.stop();
    await events?.stop();

    // ---- 5. consistency ------------------------------------------------------------------------
    const consistencyStart = performance.now();
    const steadyEpoch = { start: epochT0 + window.start, end: epochT0 + window.end };
    const stored = sql === undefined ? undefined : await storedTransactions(sql, providerId);
    const consistency = await checkConsistency({ infra, sql, providerId, wallets, workload, stored });
    const consistencyS = (performance.now() - consistencyStart) / 1_000;
    log(
      `reconciliation: ${consistency.reconciliations.consistent}/${consistency.reconciliations.total} consistent; ` +
        `ledger check: ${consistency.ledger}`,
    );

    // ---- results ------------------------------------------------------------------------------------
    const client = clientResults(workload, window, infra.targetNames, {
      userS: cpuUsed.user / 1e6,
      systemS: cpuUsed.system / 1e6,
    });
    const server = serverResults(scrapeStart, scrapeEnd, serverElapsedS, infra.instanceNames ?? []);
    const serverDrained = serverResults(scrapeStart, scrapeDrained, (performance.now() - steadyStart) / 1_000, []);
    const sqsResults = await sqsMeasurements({ infra, workload, stored, steadyEpoch, sampler, server, serverElapsedS });
    const outbox = await outboxMeasurements({ sql, steadyEpoch, sampler, events });
    const database =
      sql === undefined || countersStart === undefined || countersEnd === undefined
        ? undefined
        : await databaseMeasurements(sql, providerId, epochT0, countersStart, countersEnd, serverElapsedS, sampler);
    const problems = verdictProblems(config, client, consistency, drain, sqsResults, outbox);
    const finishedAt = new Date();
    const result: LoadResult = {
      schemaVersion: 1,
      profile: config.profile,
      runId,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      command: reproductionCommand(),
      mode: infra.mode,
      verdict: problems.length === 0 ? 'PASS' : 'FAIL',
      problems,
      config,
      environment,
      phases: {
        instancesStartS: infra.instancesStartS === undefined ? undefined : round(infra.instancesStartS, 1),
        walletSetupS: round(walletSetupS, 1),
        warmupS: config.warmupS,
        steadyS: round((steadyEnd - steadyStart) / 1_000, 1),
        drainS: round(drainS, 1),
        consistencyS: round(consistencyS, 1),
      },
      setup: {
        wallets: wallets.length,
        hotWallets: wallets.filter((wallet) => wallet.hot).length,
        lowBalanceWallets: wallets.filter((wallet) => wallet.lowBalance).length,
        walletCreation: summarize(walletLatencies),
      },
      client,
      sqs: sqsResults,
      emulator,
      outbox,
      drain,
      server: {
        ...server,
        // Work caused by the steady phase that completed during the drain (SQS backlog, outbox).
        sqsMessages: serverDrained.sqsMessages,
        outboxPublished: serverDrained.outboxPublished,
        outboxPublishFailures: serverDrained.outboxPublishFailures,
        pendingResolutions: serverDrained.pendingResolutions,
      },
      database,
      resources: resourceResults(
        sampler.containers,
        environment.containers,
        sampler.timeline,
        environment.logicalCpus,
        hostProcesses,
      ),
      consistency,
      timeline: timelineSeconds(sampler.timeline, workload.samples),
      logFiles: [],
    };

    // ---- shutdown and report ---------------------------------------------------------------------
    await resources.close();
    const logFiles = infra.instances.flatMap((instance) => [instance.logFile, `${instance.logFile}.err`]);
    const keepLogs = config.keepLogs || result.verdict === 'FAIL';
    if (!keepLogs) for (const file of logFiles) rmSync(file, { force: true });
    const final: LoadResult = { ...result, logFiles: keepLogs ? logFiles : [] };
    const jsonPath = writeResult(final);
    const reportPath = writeLatestReport(RESULTS_DIR);
    printSummary(final, log, environment);
    log(`results: ${jsonPath}`);
    log(`report:  ${reportPath}`);
    if (keepLogs && logFiles.length > 0) log(`instance logs kept in ${join('test', '.logs')}`);
    return final.verdict === 'PASS' ? 0 : 1;
  } finally {
    await resources.close('kill');
  }
}

// ---- infrastructure -------------------------------------------------------------------------------------

async function startInstances(
  config: LoadConfig,
  runId: string,
  resources: Resources,
  log: (message: string) => void,
): Promise<Infrastructure> {
  const url = databaseUrl(LOAD_DATABASE);
  if (config.reuseDatabase) {
    await createDatabaseIfMissing(url);
  } else {
    await recreateDatabase(url);
  }
  await withSchemaMigrator(url, (migrator) => migrator.up());
  // From here on the shared SQL helpers (assertLedgerConsistency, withAdminSql) read the load database.
  process.env.TEST_DATABASE_URL = url;
  log(`database ${LOAD_DATABASE} ${config.reuseDatabase ? 'reused' : 'recreated'} and migrated`);

  const queues = await createTestQueues('load', CONSUMER_DEFAULTS);
  resources.queues = queues;
  const cluster = new InstanceCluster({ ...queues.env, ...config.instanceEnv, DATABASE_URL: url });
  resources.cluster = cluster;
  const startedAt = performance.now();
  const instances = await cluster.start(config.instances, `load-${runId}`);
  const instancesStartS = (performance.now() - startedAt) / 1_000;
  log(`${instances.length} instances ready in ${instancesStartS.toFixed(1)} s: ${instances.map((i) => i.url).join(', ')}`);
  return {
    mode: 'spawned',
    targets: instances.map((instance) => instance.url),
    targetNames: instances.map((instance) => instance.name),
    instances,
    instanceNames: instances.map((instance) => instance.name),
    databaseUrl: url,
    sqsEndpoint: queues.sqs.endpoint,
    wagerQueueUrl: queues.wagerQueue.url,
    deadLetterQueueUrl: queues.deadLetterQueue.url,
    eventsQueueUrl: queues.eventsQueue.url,
    instancesStartS,
  };
}

/** An already running stack: its queues are resolved by name, its database is optional (read-only). */
async function connectToStack(
  config: LoadConfig,
  targets: readonly string[],
  log: (message: string) => void,
): Promise<Infrastructure> {
  for (const target of targets) {
    const response = await fetch(`${target}/health/ready`, { signal: AbortSignal.timeout(5_000) });
    if (response.status !== 200) throw new Error(`${target}/health/ready answered ${response.status}`);
  }
  const sqs = baseSqsConfig();
  const resolveQueue = async (name: string | undefined, fallback: string): Promise<string> => {
    const response = await testSqsClient().send(new GetQueueUrlCommand({ QueueName: name ?? fallback }));
    if (response.QueueUrl === undefined) throw new Error(`queue ${name ?? fallback} not found`);
    return response.QueueUrl;
  };
  const wagerQueueUrl =
    config.sqsShare > 0 ? await resolveQueue(process.env['SQS_WAGER_QUEUE_NAME'], 'wager-transactions.fifo') : undefined;
  const deadLetterQueueUrl =
    config.sqsShare > 0 ? await resolveQueue(process.env['SQS_WAGER_DLQ_NAME'], 'wager-transactions-dlq.fifo') : undefined;
  const eventsQueueUrl =
    config.eventsConsumers > 0 ? await resolveQueue(process.env['SQS_EVENTS_QUEUE_NAME'], 'wallet-events.fifo') : undefined;
  if (config.externalDatabaseUrl !== undefined) process.env.TEST_DATABASE_URL = config.externalDatabaseUrl;
  log(`targeting ${targets.join(', ')}${config.externalDatabaseUrl === undefined ? ' (no database access)' : ''}`);
  return {
    mode: 'external',
    targets,
    targetNames: targets,
    instances: [],
    instanceNames: undefined,
    databaseUrl: config.externalDatabaseUrl,
    sqsEndpoint: sqs.endpoint,
    wagerQueueUrl,
    deadLetterQueueUrl,
    eventsQueueUrl,
    instancesStartS: undefined,
  };
}

function openDatabase(url: string): SQL {
  return new SQL(url, { database: databaseName(url), max: 4, idleTimeout: 30, connectionTimeout: 10 });
}

// ---- setup ---------------------------------------------------------------------------------------------------

async function openWallets(
  config: LoadConfig,
  targets: readonly string[],
): Promise<{ wallets: LoadWallet[]; latencies: number[] }> {
  const coldCount = config.wallets - config.hotWallets;
  const lowCount = Math.round(coldCount * config.lowBalanceShare);
  const latencies: number[] = [];
  const wallets = await mapLimit(
    Array.from({ length: config.wallets }, (_, index) => index),
    SETUP_CONCURRENCY,
    async (index): Promise<LoadWallet> => {
      const hot = index < config.hotWallets;
      const lowBalance = !hot && index >= config.wallets - lowCount;
      const initialBalance = lowBalance ? config.lowInitialBalance : config.initialBalance;
      const playerId = randomUUID();
      const startedAt = performance.now();
      const response = await fetch(`${targets[index % targets.length]}/wallets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ playerId, initialBalance: { amount: initialBalance, currency: 'BRL' } }),
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      });
      const body = (await response.json()) as { id?: unknown };
      latencies.push(performance.now() - startedAt);
      if (response.status !== 201 || typeof body.id !== 'string') {
        throw new Error(`POST /wallets answered ${response.status}: ${JSON.stringify(body)}`);
      }
      return {
        index,
        walletId: body.id,
        playerId,
        hot,
        lowBalance,
        initialBalance,
        openBets: new Fifo(),
        settledWins: new Fifo(),
      };
    },
  );
  return { wallets, latencies };
}

// ---- load phases --------------------------------------------------------------------------------------------

/** Waits `durationMs` while the workers run, printing a progress line every few seconds. */
async function runFor(
  durationMs: number,
  workload: Workload,
  log: (message: string) => void,
  label: string,
): Promise<void> {
  const end = performance.now() + durationMs;
  let from = workload.samples.length;
  let last = performance.now();
  while (performance.now() < end) {
    await Bun.sleep(Math.min(PROGRESS_INTERVAL_MS, Math.max(end - performance.now(), 0)));
    const now = performance.now();
    const seconds = (now - last) / 1_000;
    if (seconds < 1) continue;
    const recent = workload.samples.slice(from);
    from = workload.samples.length;
    last = now;
    const http = recent.filter((sample) => sample.channel === 'http');
    const sqs = recent.filter((sample) => sample.channel === 'sqs');
    const failed =
      http.filter((sample) => !DEFINITIVE.has(sample.status)).length + sqs.filter((sample) => sample.status !== 0).length;
    const latency = summarize(http.map((sample) => sample.latencyMs));
    log(
      `${label}: http ${(http.length / seconds).toFixed(0)} req/s (p50 ${latency.p50.toFixed(0)} ms, ` +
        `p95 ${latency.p95.toFixed(0)} ms, p99 ${latency.p99.toFixed(0)} ms), sqs ${(sqs.length / seconds).toFixed(0)} msg/s, ` +
        `errors ${failed}, 422 ${http.filter((sample) => sample.status === 422).length}, ` +
        `202 ${http.filter((sample) => sample.status === 202).length}`,
    );
  }
}

async function scrapeAll(targets: readonly string[]): Promise<MetricSample[]> {
  const scrapes = await Promise.allSettled(targets.map((target) => scrapeMetrics(target)));
  return scrapes.flatMap((scrape) => (scrape.status === 'fulfilled' ? scrape.value : []));
}

async function databaseCounters(sql: SQL | undefined): Promise<DatabaseCounters | undefined> {
  if (sql === undefined) return undefined;
  const [row] = await sql<Array<{ commits: number; rollbacks: number; deadlocks: number }>>`
    SELECT xact_commit::float8 AS commits, xact_rollback::float8 AS rollbacks, deadlocks::float8 AS deadlocks
      FROM pg_stat_database
     WHERE datname = current_database()`;
  return row === undefined ? undefined : { commits: row.commits, rollbacks: row.rollbacks, deadlocks: row.deadlocks };
}

// ---- drain ------------------------------------------------------------------------------------------------------

async function waitForDrain(context: {
  readonly config: LoadConfig;
  readonly infra: Infrastructure;
  readonly sql: SQL | undefined;
  readonly providerId: string;
  readonly epochT0: number;
  readonly events: EventsConsumer | undefined;
  readonly log: (message: string) => void;
}): Promise<DrainResults> {
  const { config, infra, sql, providerId, events } = context;
  const startedAt = performance.now();
  const deadline = startedAt + config.drainTimeoutS * 1_000;
  const since = context.epochT0 / 1_000;
  const firstTrue: Record<string, number | undefined> = {};
  let lastReport = startedAt;
  for (;;) {
    const elapsedS = round((performance.now() - startedAt) / 1_000, 1);
    const [depth, backlog, gauges] = await Promise.all([
      infra.wagerQueueUrl === undefined ? Promise.resolve(undefined) : queueDepth(infra.wagerQueueUrl),
      sql === undefined
        ? Promise.resolve(undefined)
        : sql<Array<{ unsettled: number; unpublished: number; events: number }>>`
            SELECT (SELECT count(*)::int FROM wager_transactions
                     WHERE provider_id = ${providerId} AND status IN ('PENDING', 'PENDING_REFERENCE')) AS unsettled,
                   count(*) FILTER (WHERE published_at IS NULL)::int AS unpublished,
                   count(*)::int AS events
              FROM outbox_messages
             WHERE occurred_at >= to_timestamp(${since})`.then((rows) => rows[0]),
      sql === undefined ? scrapeAll(infra.targets) : Promise.resolve(undefined),
    ]);
    const remaining: Record<string, number> = {
      wagerQueue: depth === undefined ? 0 : depth.visible + depth.inFlight + depth.delayed,
      unsettledTransactions:
        backlog?.unsettled ?? (gauges === undefined ? 0 : (maxMetric(gauges, 'wallet_pending_reference_transactions') ?? 0)),
      unpublishedEvents:
        backlog?.unpublished ?? (gauges === undefined ? 0 : (maxMetric(gauges, 'wallet_outbox_pending_messages') ?? 0)),
      undeliveredEvents:
        events === undefined || backlog === undefined ? 0 : Math.max(backlog.events - events.eventIds.size, 0),
    };
    const conditions: Record<string, boolean> = {
      wagerQueueEmptyS: remaining['wagerQueue'] === 0,
      pendingResolvedS: remaining['unsettledTransactions'] === 0,
      outboxEmptyS: remaining['unpublishedEvents'] === 0,
      eventsDeliveredS: remaining['undeliveredEvents'] === 0,
    };
    for (const [name, met] of Object.entries(conditions)) {
      if (!met) firstTrue[name] = undefined;
      else firstTrue[name] ??= elapsedS;
    }
    const done = Object.values(conditions).every(Boolean);
    if (done || performance.now() > deadline) {
      return {
        completed: done,
        totalS: elapsedS,
        wagerQueueEmptyS: infra.wagerQueueUrl === undefined ? undefined : firstTrue['wagerQueueEmptyS'],
        pendingResolvedS: firstTrue['pendingResolvedS'],
        outboxEmptyS: firstTrue['outboxEmptyS'],
        eventsDeliveredS: events === undefined ? undefined : firstTrue['eventsDeliveredS'],
        remaining,
      };
    }
    if (performance.now() - lastReport > PROGRESS_INTERVAL_MS) {
      lastReport = performance.now();
      context.log(`draining: ${JSON.stringify(remaining)}`);
    }
    await Bun.sleep(250);
  }
}

// ---- measurements read back from the database ---------------------------------------------------------------------

interface StoredTransaction {
  readonly id: string;
  readonly external_id: string;
  readonly status: string;
  readonly created_ms: number;
}

async function storedTransactions(sql: SQL, providerId: string): Promise<Map<string, StoredTransaction>> {
  const rows = await sql<StoredTransaction[]>`
    SELECT id::text AS id, external_transaction_id AS external_id, status,
           (extract(epoch FROM created_at) * 1000)::float8 AS created_ms
      FROM wager_transactions
     WHERE provider_id = ${providerId}`;
  return new Map(rows.map((row) => [row.external_id, row]));
}

async function sqsMeasurements(context: {
  readonly infra: Infrastructure;
  readonly workload: Workload;
  readonly stored: Map<string, StoredTransaction> | undefined;
  readonly steadyEpoch: { readonly start: number; readonly end: number };
  readonly sampler: Sampler;
  readonly server: ReturnType<typeof serverResults>;
  readonly serverElapsedS: number;
}): Promise<SqsResults> {
  const { infra, workload, stored, steadyEpoch, sampler, server } = context;
  const enabled = infra.wagerQueueUrl !== undefined && workload.samples.some((sample) => sample.channel === 'sqs');
  const latencies = { all: [] as number[], hot: [] as number[], cold: [] as number[] };
  if (stored !== undefined) {
    for (const operation of workload.operations) {
      if (operation.channel !== 'sqs' || !operation.delivered) continue;
      if (operation.sentAtEpochMs < steadyEpoch.start || operation.sentAtEpochMs >= steadyEpoch.end) continue;
      const row = stored.get(operation.body.externalTransactionId);
      if (row === undefined) continue;
      const latency = row.created_ms - operation.sentAtEpochMs;
      latencies.all.push(latency);
      (operation.wallet.hot ? latencies.hot : latencies.cold).push(latency);
    }
  }
  const consumed = Object.entries(server.sqsMessages)
    .filter(([key]) => key === 'result=ack' || key === 'result=duplicate')
    .reduce((total, [, value]) => total + value, 0);
  const depths = sampler.timeline
    .filter((point) => point.phase === 'steady' && point.wagerQueueVisible !== undefined)
    .map((point) => (point.wagerQueueVisible ?? 0) + (point.wagerQueueInFlight ?? 0));
  let deadLetterMessages: number | undefined;
  if (infra.deadLetterQueueUrl !== undefined) {
    const depth = await queueDepth(infra.deadLetterQueueUrl);
    deadLetterMessages = depth.visible + depth.inFlight + depth.delayed;
  }
  return {
    enabled,
    endToEnd: summarize(latencies.all),
    endToEndHot: summarize(latencies.hot),
    endToEndCold: summarize(latencies.cold),
    consumedPerS: enabled ? round(consumed / context.serverElapsedS, 1) : undefined,
    maxQueueDepth: depths.length === 0 ? undefined : Math.max(...depths),
    deadLetterMessages,
  };
}

async function outboxMeasurements(context: {
  readonly sql: SQL | undefined;
  readonly steadyEpoch: { readonly start: number; readonly end: number };
  readonly sampler: Sampler;
  readonly events: EventsConsumer | undefined;
}): Promise<OutboxResults> {
  const { sql, steadyEpoch, sampler, events } = context;
  const steadyPoints = sampler.timeline.filter((point) => point.phase === 'steady');
  const gauge = sampler.timeline
    .filter((point) => point.phase !== 'setup' && point.gaugeOutboxLagS !== undefined)
    .map((point) => point.gaugeOutboxLagS ?? 0);
  let created: number | undefined;
  let unpublished: number | undefined;
  let publishDelay: LatencySummary | undefined;
  let republished: number | undefined;
  if (sql !== undefined) {
    const rows = await sql<Array<{ delay_ms: number | null; attempts: number }>>`
      SELECT (extract(epoch FROM (published_at - occurred_at)) * 1000)::float8 AS delay_ms, attempts
        FROM outbox_messages
       WHERE occurred_at >= to_timestamp(${steadyEpoch.start / 1_000})
         AND occurred_at < to_timestamp(${steadyEpoch.end / 1_000})`;
    created = rows.length;
    const delays = rows.flatMap((row) => (row.delay_ms === null ? [] : [row.delay_ms]));
    unpublished = rows.length - delays.length;
    publishDelay = summarize(delays);
    republished = rows.filter((row) => row.attempts > 0).length;
  }
  let delivery: OutboxResults['delivery'];
  if (events !== undefined) {
    const latencies: number[] = [];
    events.occurredAt.forEach((occurredAt, index) => {
      if (occurredAt >= steadyEpoch.start && occurredAt < steadyEpoch.end) {
        latencies.push((events.receivedAt[index] ?? occurredAt) - occurredAt);
      }
    });
    delivery = {
      received: events.received,
      unique: events.eventIds.size,
      duplicates: events.duplicates,
      latency: summarize(latencies),
    };
  }
  return {
    events: created,
    unpublished,
    publishDelay,
    maxBacklog: steadyPoints.some((point) => point.outboxPending !== undefined)
      ? Math.max(...steadyPoints.map((point) => point.outboxPending ?? 0))
      : undefined,
    maxLagMs: steadyPoints.some((point) => point.outboxLagMs !== undefined)
      ? Math.max(...steadyPoints.map((point) => point.outboxLagMs ?? 0))
      : undefined,
    gaugeMaxLagS: gauge.length === 0 ? undefined : Math.max(...gauge),
    republished,
    delivery,
  };
}

async function databaseMeasurements(
  sql: SQL,
  providerId: string,
  epochT0: number,
  before: DatabaseCounters,
  after: DatabaseCounters,
  elapsedS: number,
  sampler: Sampler,
): Promise<DatabaseResults> {
  const transactions = await sql<Array<{ kind: string; status: string; failure_code: string; count: number }>>`
    SELECT kind, status, coalesce(failure_code, '') AS failure_code, count(*)::int AS count
      FROM wager_transactions
     WHERE provider_id = ${providerId}
     GROUP BY 1, 2, 3
     ORDER BY 4 DESC`;
  const [pending] = await sql<Array<{ count: number }>>`
    SELECT count(*)::int AS count
      FROM outbox_messages
     WHERE event_type = 'WagerTransactionPendingReference' AND occurred_at >= to_timestamp(${epochT0 / 1_000})`;
  return databaseResults(
    before,
    after,
    elapsedS,
    sampler.timeline,
    sampler.waitEvents,
    sampler.activitySamples,
    transactions.map((row) => ({ kind: row.kind, status: row.status, failureCode: row.failure_code, count: row.count })),
    pending?.count ?? 0,
  );
}

// ---- consistency ----------------------------------------------------------------------------------------------------

async function checkConsistency(context: {
  readonly infra: Infrastructure;
  readonly sql: SQL | undefined;
  readonly providerId: string;
  readonly wallets: readonly LoadWallet[];
  readonly workload: Workload;
  readonly stored: Map<string, StoredTransaction> | undefined;
}): Promise<ConsistencyResults> {
  const { infra, sql, providerId, wallets, workload, stored } = context;
  const latencies: number[] = [];
  const inconsistent: string[] = [];
  let consistent = 0;
  let errors = 0;
  await mapLimit(wallets, RECONCILIATION_CONCURRENCY, async (wallet, index) => {
    const startedAt = performance.now();
    try {
      const response = await fetch(`${infra.targets[index % infra.targets.length]}/wallets/${wallet.walletId}/reconciliation`, {
        method: 'POST',
        signal: AbortSignal.timeout(60_000),
      });
      const body = (await response.json()) as { consistent?: unknown };
      latencies.push(performance.now() - startedAt);
      if (response.status !== 200) errors += 1;
      else if (body.consistent === true) consistent += 1;
      else inconsistent.push(wallet.walletId);
    } catch (error) {
      errors += 1;
      console.error(`[load] reconciliation of ${wallet.walletId} failed: ${errorName(error)}`);
    }
  });

  let ledger = 'skipped (no database access)';
  let failedTransactions: number | undefined;
  let unsettledTransactions: number | undefined;
  let ledgerMismatches: number | undefined;
  let missingOperations: number | undefined;
  let transactionIdMismatches: number | undefined;
  if (sql !== undefined && stored !== undefined) {
    try {
      await assertLedgerConsistency(wallets.map((wallet) => wallet.walletId));
      ledger = 'ok';
    } catch (error) {
      ledger = error instanceof Error ? error.message.slice(0, 2_000) : String(error);
    }
    const [row] = await sql<Array<{ failed: number; unsettled: number; mismatches: number }>>`
      SELECT count(*) FILTER (WHERE t.status = 'FAILED')::int AS failed,
             count(*) FILTER (WHERE t.status IN ('PENDING', 'PENDING_REFERENCE'))::int AS unsettled,
             count(*) FILTER (WHERE (t.status = 'PROCESSED' AND t.kind <> 'LOSS') <> (l.id IS NOT NULL))::int AS mismatches
        FROM wager_transactions t
        LEFT JOIN wallet_ledger_entries l ON l.transaction_id = t.id
       WHERE t.provider_id = ${providerId}`;
    failedTransactions = row?.failed;
    unsettledTransactions = row?.unsettled;
    ledgerMismatches = row?.mismatches;
    missingOperations = 0;
    transactionIdMismatches = 0;
    for (const operation of workload.operations) {
      if (!operation.delivered) continue;
      const storedRow = stored.get(operation.body.externalTransactionId);
      if (storedRow === undefined) {
        missingOperations += 1;
      } else if (operation.outcome !== undefined && operation.outcome.transactionId !== storedRow.id) {
        transactionIdMismatches += 1;
      }
    }
  }
  return {
    reconciliations: { total: wallets.length, consistent, inconsistent, errors, latency: summarize(latencies) },
    ledger,
    failedTransactions,
    unsettledTransactions,
    ledgerMismatches,
    missingOperations,
    transactionIdMismatches,
  };
}

function verdictProblems(
  config: LoadConfig,
  client: LoadResult['client'],
  consistency: ConsistencyResults,
  drain: DrainResults,
  sqs: SqsResults,
  outbox: OutboxResults,
): string[] {
  const problems: string[] = [];
  const { reconciliations } = consistency;
  if (reconciliations.inconsistent.length > 0) problems.push(`${reconciliations.inconsistent.length} wallet(s) inconsistent`);
  if (reconciliations.errors > 0) problems.push(`${reconciliations.errors} reconciliation request(s) failed`);
  if (consistency.ledger !== 'ok' && !consistency.ledger.startsWith('skipped')) problems.push(`ledger check: ${consistency.ledger}`);
  if ((consistency.failedTransactions ?? 0) > 0) problems.push(`${consistency.failedTransactions} FAILED transaction(s)`);
  if ((consistency.unsettledTransactions ?? 0) > 0) problems.push(`${consistency.unsettledTransactions} transaction(s) still pending`);
  if ((consistency.ledgerMismatches ?? 0) > 0) problems.push(`${consistency.ledgerMismatches} transaction/ledger mismatch(es)`);
  if ((consistency.missingOperations ?? 0) > 0) problems.push(`${consistency.missingOperations} delivered operation(s) not stored`);
  if ((consistency.transactionIdMismatches ?? 0) > 0) {
    problems.push(`${consistency.transactionIdMismatches} answer(s) with a transactionId different from the stored one`);
  }
  if (client.idempotencyViolations > 0) problems.push(`${client.idempotencyViolations} idempotency violation(s)`);
  if (!drain.completed) problems.push(`drain did not complete within ${config.drainTimeoutS} s`);
  if ((sqs.deadLetterMessages ?? 0) > 0) problems.push(`${sqs.deadLetterMessages} message(s) in the dead-letter queue`);
  if (outbox.delivery !== undefined && drain.completed && (drain.remaining['undeliveredEvents'] ?? 0) > 0) {
    problems.push('some outbox events never reached the events queue');
  }
  return problems;
}

// ---- output ------------------------------------------------------------------------------------------------------------

function writeResult(result: LoadResult): string {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const stamp = result.startedAt.replace(/[:.]/g, '-');
  const path = join(RESULTS_DIR, `${stamp}-${result.profile}.json`);
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  return path;
}

function printSummary(result: LoadResult, log: (message: string) => void, environment: EnvironmentInfo): void {
  const { client, outbox, drain, consistency, server, sqs } = result;
  const lock = Object.values(server.lockConflicts).reduce((a, b) => a + b, 0);
  log('---------------------------------------------------------------------------');
  log(`verdict: ${result.verdict}${result.problems.length > 0 ? ` (${result.problems.join('; ')})` : ''}`);
  log(
    `http: ${client.httpRps} req/s, p50/p95/p99 ${client.latency.http.p50}/${client.latency.http.p95}/${client.latency.http.p99} ms ` +
      `(max ${client.latency.http.max}); operations ${client.operationsPerS}/s; server new transactions ${server.newTransactionsPerS}/s`,
  );
  log(
    `errors ${(client.errorRate * 100).toFixed(2)}%, business rejections (422) ${(client.businessRejectionRate * 100).toFixed(2)}%, ` +
      `pending (202) ${(client.pendingRate * 100).toFixed(2)}%; lock conflicts ${lock}; idempotency violations ${client.idempotencyViolations}`,
  );
  if (sqs.enabled) {
    log(`sqs: send p95 ${client.latency.sqsSend.p95} ms; end-to-end p50/p95/p99 ${sqs.endToEnd.p50}/${sqs.endToEnd.p95}/${sqs.endToEnd.p99} ms`);
  }
  if (outbox.publishDelay !== undefined) {
    log(
      `outbox: publish delay p50/p95/p99 ${outbox.publishDelay.p50}/${outbox.publishDelay.p95}/${outbox.publishDelay.p99} ms ` +
        `(max ${outbox.publishDelay.max}); max backlog ${outbox.maxBacklog}; drain ${drain.totalS} s`,
    );
  }
  log(
    `consistency: ${consistency.reconciliations.consistent}/${consistency.reconciliations.total} wallets reconciled; ` +
      `ledger ${consistency.ledger}; host ${environment.logicalCpus} CPUs`,
  );
}

function reproductionCommand(): string {
  const parts: string[] = [];
  for (const name of ECHOED_VARIABLES) {
    const value = process.env[name];
    if (value !== undefined && value !== '') parts.push(`${name}=${value}`);
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('INSTANCE_ENV_') && value !== undefined) parts.push(`${name}=${value}`);
  }
  if (process.env['LOAD_DATABASE_URL'] !== undefined) parts.push('LOAD_DATABASE_URL=<url>');
  return [...parts, 'bun run test:load'].join(' ');
}

function describeConfig(config: LoadConfig): string {
  return (
    `${config.durationS} s steady after ${config.warmupS} s warm-up, ${config.concurrency} workers` +
    `${config.targetRps === undefined ? ' (closed loop)' : ` paced at ${config.targetRps} req/s`}, ` +
    `${config.wallets} wallets (${config.hotWallets} hot receiving ${Math.round(config.hotShare * 100)}%), ` +
    `SQS share ${Math.round(config.sqsShare * 100)}%, ` +
    `${config.targetUrls === undefined ? `${config.instances} instances` : `targets ${config.targetUrls.join(',')}`}`
  );
}

/** Runs `task` over `items` with at most `limit` in flight; results keep the input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await task(items[index] as T, index);
    }
  });
  await Promise.all(lanes);
  return results;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof LoadConfigError) {
      console.error(`[load] invalid configuration: ${error.message}`);
      process.exit(2);
    }
    console.error(`[load] failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exit(1);
  },
);
