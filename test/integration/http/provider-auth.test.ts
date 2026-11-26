import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  PROVIDER_IDENTITY,
  type ProviderCredentials,
  type ProviderIdentity,
  type ProviderIdentityPort,
} from '../../../src/application/ports/provider-identity';
import { DisabledProviderIdentity } from '../../../src/infrastructure/auth/disabled-provider-identity';
import { TRANSACTION_ID, WALLET_ID, transactionFixture, wagerRequestBody, walletFixture } from './support/fixtures';
import { type HttpTestApp, request, startHttpTestApp } from './support/http-test-app';
import { type LogRecord, eventually } from './support/log-capture';

interface Problem {
  status: number;
  code: string;
  retryable: boolean;
}

/** Identity port that knows two opaque tokens. */
class KnownTokens implements ProviderIdentityPort {
  readonly enabled = true;
  private readonly identities: Readonly<Record<string, ProviderIdentity>> = {
    'Bearer token-provider-a': { providerId: 'provider-a', subject: 'client-a' },
    'Bearer token-provider-b': { providerId: 'provider-b', subject: 'client-b' },
  };

  authenticate(credentials: ProviderCredentials): Promise<ProviderIdentity | null> {
    return Promise.resolve(this.identities[credentials.authorization ?? ''] ?? null);
  }
}

const AS_PROVIDER_A = { authorization: 'Bearer token-provider-a' };

describe('ProviderAuthGuard with authentication disabled (AUTH_MODE=none, the default)', () => {
  let http: HttpTestApp;
  let startupLogs: LogRecord[];

  beforeAll(async () => {
    http = await startHttpTestApp();
    startupLogs = http.logs.records;
  }, 60_000);

  afterEach(() => http.reset());

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  test('wires DisabledProviderIdentity and warns at start-up that providerIds are trusted', () => {
    const identities = http.app.get<ProviderIdentityPort>(PROVIDER_IDENTITY);
    expect(identities).toBeInstanceOf(DisabledProviderIdentity);
    expect(identities.enabled).toBe(false);
    expect(startupLogs).toContainEqual(expect.objectContaining({ level: 'warn', authMode: 'none' }));
  });

  test('requests need no credentials and any payload or path providerId is accepted', async () => {
    http.stubs.submit.resolves({ type: 'completed', transaction: transactionFixture(), idempotentReplay: false });
    http.stubs.transactionByExternalId.resolves(transactionFixture());

    const submitted = await request(http.baseUrl, '/wagering/transactions', {
      method: 'POST',
      body: wagerRequestBody({ providerId: 'provider-b' }),
      headers: { 'idempotency-key': 'provider-b:transaction-123', authorization: 'Bearer ignored' },
    });
    expect(submitted.status).toBe(200);
    expect(http.stubs.submit.lastCall[0].providerId).toBe('provider-b');

    const lookedUp = await request(http.baseUrl, '/providers/provider-b/wagering/transactions/transaction-123');
    expect(lookedUp.status).toBe(200);
  });
});

describe('ProviderAuthGuard with authentication enabled', () => {
  let http: HttpTestApp;

  beforeAll(async () => {
    http = await startHttpTestApp({ providerIdentity: new KnownTokens() });
  }, 60_000);

  afterEach(() => http.reset());

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  test('no credentials → 401 with a Bearer challenge; nothing runs', async () => {
    const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}`);
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toStartWith('application/problem+json');
    expect(response.headers.get('www-authenticate')).toBe('Bearer realm="wagering-processor"');
    expect(response.body).toMatchObject({ code: 'UNAUTHENTICATED', retryable: false });
    expect(http.stubs.getWallet.calls).toHaveLength(0);
  });

  test('refused credentials → 401 invalid_token', async () => {
    const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}`, {
      headers: { authorization: 'Bearer forged' },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer realm="wagering-processor", error="invalid_token"');
  });

  test('authentication is checked before request validation', async () => {
    const response = await request<Problem>(http.baseUrl, '/wagering/transactions', {
      method: 'POST',
      body: { not: 'valid' },
    });
    expect(response.status).toBe(401);
  });

  test('valid credentials reach the handler; the token is never logged', async () => {
    http.stubs.getWallet.resolves(walletFixture());
    const response = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
      headers: { ...AS_PROVIDER_A, 'x-correlation-id': 'corr-auth-ok' },
    });
    expect(response.status).toBe(200);
    const line = await eventually(() =>
      http.logs.find((record) => record['msg'] === 'http request' && record['correlationId'] === 'corr-auth-ok'),
    );
    expect(line['providerId']).toBe('provider-a');
    expect(http.logs.text()).not.toContain('token-provider-a');
  });

  test('POST /wagering/transactions: body providerId must be the authenticated provider', async () => {
    http.stubs.submit.resolves({ type: 'completed', transaction: transactionFixture(), idempotentReplay: false });
    const headers = { ...AS_PROVIDER_A, 'idempotency-key': 'provider-a:transaction-123' };

    const own = await request(http.baseUrl, '/wagering/transactions', { method: 'POST', body: wagerRequestBody(), headers });
    expect(own.status).toBe(200);

    const foreign = await request<Problem>(http.baseUrl, '/wagering/transactions', {
      method: 'POST',
      body: wagerRequestBody({ providerId: 'provider-b' }),
      headers,
    });
    expect(foreign.status).toBe(403);
    expect(foreign.body).toMatchObject({ code: 'PROVIDER_MISMATCH', retryable: false });
    expect(http.stubs.submit.calls).toHaveLength(1);
  });

  test('GET /providers/:providerId/...: the path provider must be the authenticated provider', async () => {
    http.stubs.transactionByExternalId.resolves(transactionFixture());

    const own = await request(http.baseUrl, '/providers/provider-a/wagering/transactions/transaction-123', {
      headers: AS_PROVIDER_A,
    });
    expect(own.status).toBe(200);

    const foreign = await request<Problem>(http.baseUrl, '/providers/provider-b/wagering/transactions/transaction-123', {
      headers: AS_PROVIDER_A,
    });
    expect(foreign.status).toBe(403);
    expect(foreign.body.code).toBe('PROVIDER_MISMATCH');
    expect(http.stubs.transactionByExternalId.calls).toHaveLength(1);
  });

  test("GET /wagering/transactions/:id: another provider's transaction is refused", async () => {
    http.stubs.transactionById.resolves(transactionFixture({ providerId: 'provider-b' }));
    const response = await request<Problem>(http.baseUrl, `/wagering/transactions/${TRANSACTION_ID}`, {
      headers: AS_PROVIDER_A,
    });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('PROVIDER_MISMATCH');
  });
});
