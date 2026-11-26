import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { APP_LOGGER, type AppLogger } from '../../../src/application/ports/logger';
import { WalletNotFoundError } from '../../../src/application/errors';
import { PLAYER_ID, WALLET_ID, transactionFixture, wagerRequestBody, walletFixture } from './support/fixtures';
import { type HttpTestApp, TEST_INSTANCE_ID, request, startHttpTestApp } from './support/http-test-app';
import { type LogRecord, eventually } from './support/log-capture';

interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  retryable: boolean;
  correlationId: string;
  errors?: Array<{ path: string; message: string }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('request context, access log and generic errors', () => {
  let http: HttpTestApp;

  beforeAll(async () => {
    http = await startHttpTestApp();
  }, 60_000);

  afterEach(() => http.reset());

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  const accessLogFor = (correlationId: string): Promise<LogRecord> =>
    eventually(() => http.logs.find((record) => record['msg'] === 'http request' && record['correlationId'] === correlationId));

  describe('correlation id', () => {
    test('echoes a client correlation id and adds the instance id', async () => {
      http.stubs.getWallet.resolves(walletFixture());
      const response = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
        headers: { 'x-correlation-id': 'client-corr-42' },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-correlation-id')).toBe('client-corr-42');
      expect(response.headers.get('x-instance-id')).toBe(TEST_INSTANCE_ID);
    });

    test('creates one (UUIDv7) when the client sends none', async () => {
      http.stubs.getWallet.resolves(walletFixture());
      const response = await request(http.baseUrl, `/wallets/${WALLET_ID}`);
      expect(response.headers.get('x-correlation-id')).toMatch(UUID);
    });

    test('replaces an unusable client value instead of echoing it', async () => {
      http.stubs.getWallet.resolves(walletFixture());
      const response = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
        headers: { 'x-correlation-id': 'x'.repeat(129) },
      });
      expect(response.headers.get('x-correlation-id')).toMatch(UUID);
    });

    test('problem documents carry the same correlation id as the response header', async () => {
      http.stubs.getWallet.rejects(new WalletNotFoundError(WALLET_ID));
      const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}`, {
        headers: { 'x-correlation-id': 'corr-missing-wallet' },
      });
      expect(response.status).toBe(404);
      expect(response.body.correlationId).toBe('corr-missing-wallet');
      expect(response.headers.get('x-correlation-id')).toBe('corr-missing-wallet');
    });

    test('logs written inside the use case carry the request identifiers', async () => {
      const logger = http.app.get<AppLogger>(APP_LOGGER);
      http.stubs.submit.implement(async () => {
        await Bun.sleep(1);
        logger.info({ step: 'inside-use-case' }, 'use case ran');
        return { type: 'completed', transaction: transactionFixture(), idempotentReplay: false };
      });

      const response = await request(http.baseUrl, '/wagering/transactions', {
        method: 'POST',
        body: wagerRequestBody(),
        headers: { 'idempotency-key': 'provider-a:transaction-123', 'x-correlation-id': 'corr-als-1' },
      });

      expect(response.status).toBe(200);
      expect(http.stubs.submit.lastCall[0].correlationId).toBe('corr-als-1');
      const line = http.logs.find((record) => record['step'] === 'inside-use-case');
      expect(line).toMatchObject({
        correlationId: 'corr-als-1',
        providerId: 'provider-a',
        walletId: WALLET_ID,
        service: 'wagering-processor',
        instanceId: TEST_INSTANCE_ID,
      });
    });
  });

  describe('access log', () => {
    test('one line per request with method, route, status and duration, never the body', async () => {
      http.stubs.createWallet.resolves(walletFixture());
      const response = await request(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: PLAYER_ID, initialBalance: { amount: '777.77', currency: 'BRL' } },
        headers: { 'x-correlation-id': 'corr-access-1' },
      });
      expect(response.status).toBe(201);

      const line = await accessLogFor('corr-access-1');
      expect(line).toMatchObject({
        level: 'info',
        method: 'POST',
        route: '/wallets',
        path: '/wallets',
        status: 201,
        walletId: WALLET_ID,
      });
      expect(typeof line['durationMs']).toBe('number');
      expect(line['aborted']).toBeUndefined();
      expect(
        http.logs.filter((record) => record['msg'] === 'http request' && record['correlationId'] === 'corr-access-1'),
      ).toHaveLength(1);
      expect(http.logs.text()).not.toContain('777.77');
    });

    test('uses the route template, not the concrete path, and records the problem code', async () => {
      http.stubs.getWallet.rejects(new WalletNotFoundError(WALLET_ID));
      await request(http.baseUrl, `/wallets/${WALLET_ID}`, { headers: { 'x-correlation-id': 'corr-access-2' } });
      const line = await accessLogFor('corr-access-2');
      expect(line).toMatchObject({
        route: '/wallets/:walletId',
        path: `/wallets/${WALLET_ID}`,
        status: 404,
        code: 'WALLET_NOT_FOUND',
      });
    });

    test('probe endpoints are logged at debug level', async () => {
      await request(http.baseUrl, '/health/live', { headers: { 'x-correlation-id': 'corr-probe' } });
      const line = await accessLogFor('corr-probe');
      expect(line).toMatchObject({ level: 'debug', route: '/health/live', status: 200 });
    });

    test('lines are JSON with service, instance id and an ISO timestamp', async () => {
      await request(http.baseUrl, '/health/live', { headers: { 'x-correlation-id': 'corr-format' } });
      const line = await accessLogFor('corr-format');
      expect(line['service']).toBe('wagering-processor');
      expect(line['instanceId']).toBe(TEST_INSTANCE_ID);
      expect(new Date(String(line['time'])).toISOString()).toBe(String(line['time']));
    });
  });

  describe('framework errors as problem+json', () => {
    test('unknown route → 404 ROUTE_NOT_FOUND', async () => {
      const response = await request<Problem>(http.baseUrl, '/nope', { headers: { 'x-correlation-id': 'corr-404' } });
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toBe('application/problem+json; charset=utf-8');
      expect(response.body).toEqual({
        type: 'urn:wagering:problem:route-not-found',
        title: 'Not Found',
        status: 404,
        code: 'ROUTE_NOT_FOUND',
        detail: 'Cannot GET /nope',
        retryable: false,
        correlationId: 'corr-404',
      });
      expect(response.headers.get('x-instance-id')).toBe(TEST_INSTANCE_ID);
      const line = await accessLogFor('corr-404');
      expect(line).toMatchObject({ route: null, path: '/nope', status: 404, code: 'ROUTE_NOT_FOUND' });
    });

    test('wrong method on a known path → 404 problem as well', async () => {
      const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}`, { method: 'DELETE' });
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('ROUTE_NOT_FOUND');
    });

    test('malformed JSON → 400 MALFORMED_JSON, still correlated and access-logged', async () => {
      const response = await request<Problem>(http.baseUrl, '/wallets', {
        method: 'POST',
        body: '{"playerId": "abc", ',
        headers: { 'x-correlation-id': 'corr-malformed' },
      });
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toStartWith('application/problem+json');
      expect(response.headers.get('x-correlation-id')).toBe('corr-malformed');
      expect(response.headers.get('x-instance-id')).toBe(TEST_INSTANCE_ID);
      expect(response.body).toMatchObject({ code: 'MALFORMED_JSON', status: 400, correlationId: 'corr-malformed' });
      const line = await accessLogFor('corr-malformed');
      expect(line).toMatchObject({ method: 'POST', status: 400, code: 'MALFORMED_JSON' });
    });

    test('an undecodable path parameter → 400 problem, not a 500', async () => {
      const response = await request<Problem>(http.baseUrl, '/wallets/%E0%A4%A');
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toStartWith('application/problem+json');
      expect(response.body).toMatchObject({ code: 'BAD_REQUEST', retryable: false });
    });

    test('a body over 16 KiB → 413 PAYLOAD_TOO_LARGE', async () => {
      const response = await request<Problem>(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: PLAYER_ID, padding: 'x'.repeat(17 * 1024) },
      });
      expect(response.status).toBe(413);
      expect(response.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', retryable: false });
    });

    test.each([
      ['text/plain', '{"playerId":"x"}'],
      ['application/x-www-form-urlencoded', 'playerId=x&initialBalance[amount]=1.00'],
    ])('a %s body → 415 UNSUPPORTED_MEDIA_TYPE', async (contentType, body) => {
      const response = await request<Problem>(http.baseUrl, '/wallets', {
        method: 'POST',
        body,
        headers: { 'content-type': contentType },
      });
      expect(response.status).toBe(415);
      expect(response.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
      expect(http.stubs.createWallet.calls).toHaveLength(0);
    });

    test('unexpected errors are logged with their stack but answered generically', async () => {
      http.stubs.getWallet.rejects(new Error('pool exhausted at db-host-7'));
      const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}`, {
        headers: { 'x-correlation-id': 'corr-500' },
      });
      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        type: 'urn:wagering:problem:internal-error',
        title: 'Internal server error',
        status: 500,
        code: 'INTERNAL_ERROR',
        detail: 'An unexpected error occurred. Quote the correlationId when reporting it.',
        retryable: false,
        correlationId: 'corr-500',
      });
      const logged = http.logs.find((record) => record['msg'] === 'request failed unexpectedly');
      expect(logged).toMatchObject({ level: 'error', correlationId: 'corr-500', code: 'INTERNAL_ERROR', status: 500 });
      expect(JSON.stringify(logged?.['err'])).toContain('pool exhausted at db-host-7');
    });
  });
});
