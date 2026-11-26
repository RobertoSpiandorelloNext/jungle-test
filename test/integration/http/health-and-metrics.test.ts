import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { WALLET_METRICS, type WalletMetrics } from '../../../src/application/ports/metrics';
import type { ProviderCredentials, ProviderIdentityPort } from '../../../src/application/ports/provider-identity';
import type { Wallet } from '../../../src/domain/wallet/wallet';
import { WALLET_ID, walletFixture } from './support/fixtures';
import { type HttpTestApp, TEST_INSTANCE_ID, request, startHttpTestApp } from './support/http-test-app';
import { eventually } from './support/log-capture';
import { findSample, parseSamples, scrapeUntil } from './support/prometheus';

describe('health checks', () => {
  let http: HttpTestApp;

  beforeAll(async () => {
    http = await startHttpTestApp();
  }, 60_000);

  afterEach(() => http.reset());

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  test('GET /health/live → 200 { status: ok }, not cached', async () => {
    http.database.status = { up: false, latencyMs: 1, error: 'down' };
    const response = await request(http.baseUrl, '/health/live');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('GET /health/ready → 200 with the status of each dependency', async () => {
    http.database.status = { up: true, latencyMs: 3 };
    http.broker.status = { up: true, latencyMs: 7 };
    const response = await request(http.baseUrl, '/health/ready');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: 'ready',
      checks: {
        database: { name: 'postgresql', status: 'up', latencyMs: 3 },
        broker: { name: 'sqs', status: 'up', latencyMs: 7 },
      },
    });
  });

  test('503 when PostgreSQL is unreachable', async () => {
    http.database.status = { up: false, latencyMs: 1500, error: 'connect ECONNREFUSED 127.0.0.1:5432' };
    const response = await request(http.baseUrl, '/health/ready');
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: 'not_ready',
      checks: {
        database: { name: 'postgresql', status: 'down', latencyMs: 1500, error: 'connect ECONNREFUSED 127.0.0.1:5432' },
        broker: { name: 'sqs', status: 'up', latencyMs: 1 },
      },
    });
  });

  test('503 when SQS is unreachable', async () => {
    http.broker.status = { up: false, latencyMs: 1500, error: 'timeout' };
    const response = await request<{ status: string; checks: Record<string, { status: string }> }>(
      http.baseUrl,
      '/health/ready',
    );
    expect(response.status).toBe(503);
    expect(response.body.status).toBe('not_ready');
    expect(response.body.checks['broker']?.status).toBe('down');
    expect(response.body.checks['database']?.status).toBe('up');
  });

  test('a probe that throws counts as down', async () => {
    http.database.behaviour = 'throw';
    const response = await request<{ checks: Record<string, { status: string; error?: string }> }>(
      http.baseUrl,
      '/health/ready',
    );
    expect(response.status).toBe(503);
    expect(response.body.checks['database']).toMatchObject({ status: 'down', error: 'postgresql probe crashed' });
  });

  test('a probe that never answers is cut off and counts as down', async () => {
    http.broker.behaviour = 'hang';
    const startedAt = performance.now();
    const response = await request<{ checks: Record<string, { status: string; error?: string }> }>(
      http.baseUrl,
      '/health/ready',
    );
    expect(response.status).toBe(503);
    expect(response.body.checks['broker']).toMatchObject({ status: 'down', error: 'no answer within 2000 ms' });
    expect(performance.now() - startedAt).toBeLessThan(10_000);
  });
});

describe('readiness while draining', () => {
  let http: HttpTestApp;

  beforeAll(async () => {
    http = await startHttpTestApp();
  }, 60_000);

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  test('turns 503 as soon as shutdown starts, while liveness stays 200', async () => {
    expect((await request(http.baseUrl, '/health/ready')).status).toBe(200);
    http.lifecycle.startDraining();

    const ready = await request(http.baseUrl, '/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body).toEqual({ status: 'draining', checks: {} });
    expect((await request(http.baseUrl, '/health/live')).status).toBe(200);
  });
});

describe('HTTP connections while draining', () => {
  let http: HttpTestApp;
  let open = false;

  beforeEach(async () => {
    http = await startHttpTestApp();
    open = true;
  }, 60_000);

  afterEach(async () => {
    if (open) await http.close();
  }, 30_000);

  /** Holds the next GET /wallets/:walletId inside the use case until `release` is called. */
  async function startHeldWalletRequest(): Promise<{
    readonly release: () => void;
    readonly response: Promise<{ readonly status: number; readonly connection: string | null }>;
  }> {
    const gate = Promise.withResolvers<Wallet>();
    http.stubs.getWallet.implement(() => gate.promise);
    const response = fetch(`${http.baseUrl}/wallets/${WALLET_ID}`).then(async (answer) => {
      await answer.text();
      return { status: answer.status, connection: answer.headers.get('connection') };
    });
    await eventually(() => (http.stubs.getWallet.calls.length === 1 ? true : undefined));
    return { release: () => gate.resolve(walletFixture()), response };
  }

  test('once draining starts, every response asks the client to close its connection', async () => {
    const before = await request(http.baseUrl, '/health/live');
    expect(before.headers.get('connection')).not.toBe('close');

    const inFlight = await startHeldWalletRequest();
    http.lifecycle.startDraining();
    inFlight.release();
    expect(await inFlight.response).toEqual({ status: 200, connection: 'close' });

    http.stubs.getWallet.resolves(walletFixture());
    const handled = await request(http.baseUrl, `/wallets/${WALLET_ID}`);
    expect(handled.status).toBe(200);
    expect(handled.headers.get('connection')).toBe('close');

    const problem = await request(http.baseUrl, '/nope');
    expect(problem.status).toBe(404);
    expect(problem.headers.get('content-type')).toStartWith('application/problem+json');
    expect(problem.headers.get('connection')).toBe('close');

    const ready = await request(http.baseUrl, '/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.headers.get('connection')).toBe('close');
  });

  test('closing the server ends once the in-flight request is answered, not after its keep-alive timeout', async () => {
    const inFlight = await startHeldWalletRequest();
    http.lifecycle.startDraining();
    open = false;
    const closed = http.close();

    inFlight.release();
    expect(await inFlight.response).toEqual({ status: 200, connection: 'close' });
    const releasedAt = performance.now();
    await closed;
    // Without `Connection: close` the server would also wait for the keep-alive
    // timeout of that connection (5 s) before closing.
    expect(performance.now() - releasedAt).toBeLessThan(3_000);
  });
});

describe('GET /metrics', () => {
  let http: HttpTestApp;

  beforeAll(async () => {
    http = await startHttpTestApp();
  }, 60_000);

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  test('serves the Prometheus text format with wallet_* series and runtime metrics', async () => {
    const metrics = http.app.get<WalletMetrics>(WALLET_METRICS);
    metrics.transactionCompleted({ kind: 'BET', status: 'PROCESSED', channel: 'http', replay: false });
    metrics.transactionCompleted({ kind: 'BET', status: 'PROCESSED', channel: 'http', replay: false });
    metrics.duplicateDetected({ layer: 'idempotency', channel: 'http' });
    metrics.processingDuration({ channel: 'http', outcome: 'processed' }, 0.012);
    http.stubs.getWallet.resolves(walletFixture());
    await request(http.baseUrl, `/wallets/${WALLET_ID}`);

    const response = await fetch(`${http.baseUrl}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(parseSamples(await response.text()).length).toBeGreaterThan(0);

    const walletRoute = { method: 'GET', route: '/wallets/:walletId', status: '200' };
    const samples = await scrapeUntil(
      http.baseUrl,
      (scraped) => findSample(scraped, 'wallet_http_request_duration_seconds_count', walletRoute) !== undefined,
    );
    expect(
      findSample(samples, 'wallet_wager_transactions_total', {
        kind: 'BET',
        status: 'PROCESSED',
        channel: 'http',
        replay: 'false',
        instance: TEST_INSTANCE_ID,
      })?.value,
    ).toBe(2);
    expect(findSample(samples, 'wallet_duplicates_detected_total', { layer: 'idempotency' })?.value).toBe(1);
    expect(findSample(samples, 'wallet_processing_duration_seconds_count', { outcome: 'processed' })?.value).toBe(1);
    expect(findSample(samples, 'wallet_http_request_duration_seconds_count', walletRoute)?.value).toBe(1);
    expect(findSample(samples, 'wallet_outbox_published_total')?.value).toBe(0);
    expect(findSample(samples, 'process_cpu_user_seconds_total', { instance: TEST_INSTANCE_ID })).toBeDefined();
  });

  test('unmatched routes share one label value (bounded cardinality)', async () => {
    await request(http.baseUrl, '/does/not/exist/1');
    await request(http.baseUrl, '/does/not/exist/2');
    const unmatched = { route: 'unmatched', status: '404' };
    const samples = await scrapeUntil(
      http.baseUrl,
      (scraped) => findSample(scraped, 'wallet_http_request_duration_seconds_count', unmatched)?.value === 2,
    );
    expect(findSample(samples, 'wallet_http_request_duration_seconds_count', unmatched)?.value).toBe(2);
    expect(samples.some((sample) => sample.labels['route']?.startsWith('/does/') === true)).toBe(false);
  });
});

describe('health and metrics are never behind authentication', () => {
  let http: HttpTestApp;
  const refuseEveryone: ProviderIdentityPort = {
    enabled: true,
    authenticate: (_credentials: ProviderCredentials) => Promise.resolve(null),
  };

  beforeAll(async () => {
    http = await startHttpTestApp({ providerIdentity: refuseEveryone });
  }, 60_000);

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  test('probes and scrapes answer without credentials while provider routes require them', async () => {
    expect((await request(http.baseUrl, '/health/live')).status).toBe(200);
    expect((await request(http.baseUrl, '/health/ready')).status).toBe(200);
    expect((await fetch(`${http.baseUrl}/metrics`)).status).toBe(200);
    expect((await request(http.baseUrl, `/wallets/${WALLET_ID}`)).status).toBe(401);
  });
});
