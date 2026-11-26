import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { assertLedgerConsistency } from '../support/database';
import { REPO_ROOT } from '../support/instances';
import { queueDepth } from '../support/sqs';
import {
  type ApiResponse,
  DEFINITIVE_STATUSES,
  envelopeOf,
  openWallets,
  request,
  submit,
  submitUntilDefinitive,
} from './support/api';
import { type ConcurrencyEnvironment, createEnvironment } from './support/environment';
import {
  assertReconciled,
  assertWalletInvariants,
  clusterMetric,
  countUnpublished,
  transactionsOf,
  waitForSettlement,
  waitUntil,
  walletsOf,
} from './support/inspect';
import { type PlannedOperation, planMixedOperations, WalletScript } from './support/scripts';

/*
 * OPT-IN chaos tests (challenge §3: "PostgreSQL e SQS podem ficar temporariamente
 * indisponíveis"). They freeze the shared compose containers with `docker pause`,
 * which breaks every other suite using them at the same time, so they only run
 * with RUN_CHAOS=1:
 *
 *   RUN_CHAOS=1 bun test --timeout=300000 ./test/concurrency/chaos.test.ts
 *
 * - PostgreSQL paused under load: readiness answers 503, requests that cannot get
 *   a connection answer 503 + Retry-After (never 500), SQS work is retried, and
 *   after the container resumes every operation is applied exactly once.
 * - SQS paused under load: readiness answers 503, the HTTP API keeps working (it
 *   only needs the database), the outbox lag grows, and it drains after resume.
 */

const RUN_CHAOS = process.env['RUN_CHAOS'] === '1';
/** Long enough for the 5 s connection timeout of the pool to fire during the outage. */
const OUTAGE_MS = 10_000;
let environment: ConcurrencyEnvironment | undefined;

interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function docker(...args: string[]): Promise<CommandResult> {
  const child = Bun.spawn(['docker', ...args], { cwd: REPO_ROOT, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** Container id of a service of this repository's compose project. */
async function containerOf(service: 'postgres' | 'sqs'): Promise<string> {
  const result = await docker('compose', 'ps', '-q', service);
  const id = result.stdout.split(/\r?\n/)[0]?.trim() ?? '';
  if (result.code !== 0 || id.length === 0) {
    throw new Error(`compose service ${service} is not running: ${result.stderr}`);
  }
  return id;
}

/** Freezes a compose service for the duration of `during`; always resumes it. */
async function whilePaused<T>(service: 'postgres' | 'sqs', during: () => Promise<T>): Promise<T> {
  const container = await containerOf(service);
  const paused = await docker('pause', container);
  if (paused.code !== 0) throw new Error(`docker pause ${service} failed: ${paused.stderr}`);
  try {
    return await during();
  } finally {
    const resumed = await docker('unpause', container);
    if (resumed.code !== 0) throw new Error(`docker unpause ${service} failed: ${resumed.stderr}`);
  }
}

async function resumeQuietly(service: 'postgres' | 'sqs'): Promise<void> {
  try {
    await docker('unpause', await containerOf(service));
  } catch {
    // not paused, or not running at all
  }
}

function env(): ConcurrencyEnvironment {
  if (environment === undefined) throw new Error('chaos environment not started');
  return environment;
}

function scriptsFor(wallets: Awaited<ReturnType<typeof openWallets>>, operations: number): WalletScript[] {
  return wallets.map((wallet, index) => {
    const script = new WalletScript(wallet, '10000.00');
    planMixedOperations(script, operations, index + 11);
    return script;
  });
}

async function expectExactlyOnce(scripts: readonly WalletScript[], planned: readonly PlannedOperation[]): Promise<void> {
  const walletIds = scripts.map((script) => script.wallet.walletId);
  await waitForSettlement(walletIds, env().queues.wagerQueue.url, 120_000);
  const transactions = await transactionsOf(walletIds);
  expect(transactions.map((tx) => tx.external_transaction_id).sort()).toEqual(
    planned.map((operation) => operation.wager.externalTransactionId).sort(),
  );
  expect(transactions.filter((tx) => tx.status !== 'PROCESSED')).toEqual([]);
  const balances = await walletsOf(walletIds);
  for (const script of scripts) {
    expect(balances.get(script.wallet.walletId)?.balance).toBe(script.expectedBalance());
  }
  expect(await queueDepth(env().queues.deadLetterQueue.url)).toEqual({ visible: 0, inFlight: 0, delayed: 0 });
  await assertWalletInvariants(walletIds);
  await assertReconciled(env().running(), walletIds);
  await assertLedgerConsistency(walletIds);
}

beforeAll(async () => {
  if (!RUN_CHAOS) return;
  environment = await createEnvironment('chaos', {
    // Attempts and visibility sized for a 10 s outage: transient failures are retried,
    // never dead-lettered, and an unacknowledged message returns within seconds.
    queues: {
      maxReceiveCount: 10,
      visibilityTimeoutSeconds: 15,
      retryBaseSeconds: 1,
      retryMaxSeconds: 3,
      consumerConcurrency: 8,
    },
    // A small pool makes requests wait for connections while the database is frozen.
    env: { DB_POOL_MAX: '5' },
  });
  await environment.start(3, 'node');
}, 120_000);

afterAll(async () => {
  if (!RUN_CHAOS) return;
  await resumeQuietly('postgres');
  await resumeQuietly('sqs');
  await environment?.close();
}, 120_000);

describe('chaos: dependencies temporarily unavailable', () => {
  test.skipIf(!RUN_CHAOS)(
    'PostgreSQL paused under load: 503 + Retry-After, SQS work retried, everything applied exactly once after recovery',
    async () => {
      const instances = env().running();
      const scripts = scriptsFor(await openWallets(instances, 6, '10000.00'), 15);
      const planned = scripts.flatMap((script) => script.operations);
      const overHttp = planned.filter((_, index) => index % 2 === 0);
      const overSqs = planned.filter((_, index) => index % 2 === 1);
      const answered: ApiResponse[] = [];

      const outcome = await whilePaused('postgres', async () => {
        await waitUntil(
          async () => (await request(instances[0] ?? env().pick(0), 'GET', '/health/ready')).status === 503,
          'readiness to report the database down',
          15_000,
          250,
        );
        // The broker is up: messages are received, their processing fails or waits.
        await Promise.all(
          overSqs.map((operation) =>
            env().queues.sendWagerMessage(envelopeOf(operation.wager), {
              groupId: `${operation.wager.walletId}-${randomUUID()}`,
            }),
          ),
        );
        // More concurrent requests per instance than pool connections: the ones that
        // cannot get a connection must fail fast as transient (503), not hang or 500.
        const pending = overHttp.map((operation, index) =>
          submit(env().pick(index), operation.wager).then(
            (response) => {
              answered.push(response);
              return response;
            },
            (error: unknown) => error,
          ),
        );
        await waitUntil(
          () => answered.some((response) => response.status === 503),
          'a 503 during the outage',
          OUTAGE_MS * 2,
          100,
        );
        await Bun.sleep(OUTAGE_MS / 2);
        return pending;
      });
      const firstAttempts = await Promise.all(outcome);

      const unavailable = answered.filter((response) => response.status === 503);
      expect(unavailable.length).toBeGreaterThan(0);
      for (const response of unavailable) {
        expect(response.headers.get('retry-after')).not.toBeNull();
        expect(response.body).toMatchObject({ retryable: true });
        expect(['SERVICE_UNAVAILABLE', 'LOCK_TIMEOUT']).toContain(response.body.code);
      }
      // Never an unexpected failure: either the outcome or "retry later".
      expect(answered.filter((response) => !DEFINITIVE_STATUSES.has(response.status) && response.status !== 503)).toEqual([]);

      // The provider resends what did not get a definitive answer.
      await Promise.all(
        overHttp.map((operation, index) => {
          const first = firstAttempts[index];
          if (isApiResponse(first) && DEFINITIVE_STATUSES.has(first.status)) return Promise.resolve();
          return submitUntilDefinitive(() => env().running(), operation.wager, { startAt: index });
        }),
      );
      await waitUntil(
        async () => (await request(env().pick(0), 'GET', '/health/ready')).status === 200,
        'readiness back to 200',
        30_000,
        250,
      );
      await expectExactlyOnce(scripts, planned);
      expect(await clusterMetric(env().running(), 'wallet_retries_total', { component: 'consumer' })).toBeGreaterThan(0);
    },
    300_000,
  );

  test.skipIf(!RUN_CHAOS)(
    'SQS paused under load: readiness 503, the API keeps applying operations, the outbox lag grows and then drains',
    async () => {
      const instances = env().running();
      const scripts = scriptsFor(await openWallets(instances, 4, '10000.00'), 12);
      const walletIds = scripts.map((script) => script.wallet.walletId);
      const planned = scripts.flatMap((script) => script.operations);
      // Some work queued before the outage, consumed before or after it.
      const queued = planned.filter((_, index) => index % 3 === 0);
      const overHttp = planned.filter((_, index) => index % 3 !== 0);
      await Promise.all(queued.map((operation) => env().queues.sendWagerMessage(envelopeOf(operation.wager))));

      await whilePaused('sqs', async () => {
        await waitUntil(
          async () => (await request(env().pick(0), 'GET', '/health/ready')).status === 503,
          'readiness to report the broker down',
          15_000,
          250,
        );
        // Publishing is decoupled by the outbox: the API needs only the database.
        const answers = await Promise.all(
          overHttp.map((operation, index) => submitUntilDefinitive(() => env().running(), operation.wager, { startAt: index })),
        );
        expect(answers.filter((answer) => answer.status !== 200 && answer.status !== 202)).toEqual([]);
        // Events committed meanwhile cannot be published: the outbox lag grows.
        await waitUntil(async () => (await countUnpublished(walletIds)) > 0, 'unpublished events during the outage', 10_000);
        await waitUntil(
          async () => (await clusterMetric(env().running(), 'wallet_outbox_lag_seconds')) >= 2,
          'the outbox lag gauge to grow',
          OUTAGE_MS * 2,
          250,
        );
      });

      await waitUntil(
        async () => (await request(env().pick(0), 'GET', '/health/ready')).status === 200,
        'readiness back to 200',
        60_000,
        250,
      );
      await expectExactlyOnce(scripts, planned);
      // Every instance samples the lag of the shared outbox: back to (almost) nothing.
      await waitUntil(
        async () => {
          const lags = await Promise.all(
            env()
              .running()
              .map((instance) => clusterMetric([instance], 'wallet_outbox_lag_seconds')),
          );
          return lags.every((lag) => lag < 2);
        },
        'the outbox lag to drain',
        60_000,
        250,
      );
    },
    300_000,
  );
});

function isApiResponse(value: unknown): value is ApiResponse {
  return typeof value === 'object' && value !== null && 'status' in value && 'headers' in value;
}
