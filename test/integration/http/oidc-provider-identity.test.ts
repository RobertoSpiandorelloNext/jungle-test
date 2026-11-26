import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PROVIDER_IDENTITY, type ProviderIdentityPort } from '../../../src/application/ports/provider-identity';
import { OidcProviderIdentity } from '../../../src/infrastructure/auth/oidc-provider-identity';
import { WALLET_ID, transactionFixture, wagerRequestBody, walletFixture } from './support/fixtures';
import { type HttpTestApp, ManualClock, request, startHttpTestApp } from './support/http-test-app';
import { FakeOidcIssuer, TestSigningKey } from './support/oidc';
import { RecordingLogger } from './support/recording-logger';

const AUDIENCE = 'wagering-api';
const START = new Date('2026-11-25T12:00:00.000Z');

describe('OidcProviderIdentity (JWT bearer tokens verified with WebCrypto)', () => {
  let issuer: FakeOidcIssuer;
  let rsaKey: TestSigningKey;
  let rotatedKey: TestSigningKey;
  let ecKey: TestSigningKey;
  let clock: ManualClock;
  let logger: RecordingLogger;

  const nowSeconds = (): number => Math.floor(clock.now().getTime() / 1000);
  const claims = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    iss: issuer.issuer,
    aud: AUDIENCE,
    sub: 'service-account-provider-a',
    azp: 'provider-a-client',
    provider_id: 'provider-a',
    iat: nowSeconds(),
    exp: nowSeconds() + 300,
    ...overrides,
  });
  const adapter = (options: { audience?: string } = { audience: AUDIENCE }) =>
    new OidcProviderIdentity({ issuer: issuer.issuer, audience: options.audience, providerClaim: 'provider_id' }, clock, logger);
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  beforeAll(async () => {
    issuer = FakeOidcIssuer.start();
    [rsaKey, rotatedKey, ecKey] = await Promise.all([
      TestSigningKey.create('RS256', 'rsa-key-1'),
      TestSigningKey.create('RS256', 'rsa-key-2'),
      TestSigningKey.create('ES256', 'ec-key-1'),
    ]);
  }, 60_000);

  beforeEach(() => {
    issuer.reset();
    issuer.publish(rsaKey, ecKey);
    clock = new ManualClock(START);
    logger = new RecordingLogger();
  });

  afterAll(async () => {
    await issuer?.stop();
  }, 30_000);

  test('a valid RS256 token yields the provider identity; keys are fetched once and cached', async () => {
    const identities = adapter();
    const token = await rsaKey.sign(claims());

    expect(await identities.authenticate(bearer(token))).toEqual({
      providerId: 'provider-a',
      subject: 'service-account-provider-a',
    });
    expect(await identities.authenticate(bearer(token))).not.toBeNull();
    expect(issuer.hits).toEqual({ discovery: 1, jwks: 1 });
    expect(identities.enabled).toBe(true);
  });

  test('a valid ES256 token is accepted as well', async () => {
    expect(await adapter().authenticate(bearer(await ecKey.sign(claims())))).toMatchObject({ providerId: 'provider-a' });
  });

  test('the audience may be one member of an array', async () => {
    const token = await rsaKey.sign(claims({ aud: ['account', AUDIENCE] }));
    expect(await adapter().authenticate(bearer(token))).not.toBeNull();
  });

  test('wrong audience → null', async () => {
    const token = await rsaKey.sign(claims({ aud: 'another-api' }));
    expect(await adapter().authenticate(bearer(token))).toBeNull();
    expect(logger.reasons()).toContain('audience mismatch');
  });

  test('audience is not checked when none is configured', async () => {
    const token = await rsaKey.sign(claims({ aud: 'another-api' }));
    expect(await adapter({}).authenticate(bearer(token))).not.toBeNull();
  });

  test('wrong issuer → null', async () => {
    const token = await rsaKey.sign(claims({ iss: 'http://evil.example' }));
    expect(await adapter().authenticate(bearer(token))).toBeNull();
    expect(logger.reasons()).toContain('issuer mismatch');
  });

  test('expiry honours a 30 s clock tolerance', async () => {
    const identities = adapter();
    expect(await identities.authenticate(bearer(await rsaKey.sign(claims({ exp: nowSeconds() - 29 }))))).not.toBeNull();
    expect(await identities.authenticate(bearer(await rsaKey.sign(claims({ exp: nowSeconds() - 31 }))))).toBeNull();
    expect(logger.reasons()).toContain('token expired');
  });

  test('a token without exp is refused', async () => {
    const token = await rsaKey.sign(claims({ exp: undefined }));
    expect(await adapter().authenticate(bearer(token))).toBeNull();
    expect(logger.reasons()).toContain('expiration missing');
  });

  test('not-before honours the same tolerance', async () => {
    const identities = adapter();
    expect(await identities.authenticate(bearer(await rsaKey.sign(claims({ nbf: nowSeconds() + 20 }))))).not.toBeNull();
    expect(await identities.authenticate(bearer(await rsaKey.sign(claims({ nbf: nowSeconds() + 60 }))))).toBeNull();
    expect(logger.reasons()).toContain('token not valid yet');
  });

  test('the provider id falls back to azp; without either the token is refused', async () => {
    const identities = adapter();
    const viaAzp = await identities.authenticate(bearer(await rsaKey.sign(claims({ provider_id: undefined }))));
    expect(viaAzp).toEqual({ providerId: 'provider-a-client', subject: 'service-account-provider-a' });
    const none = await identities.authenticate(
      bearer(await rsaKey.sign(claims({ provider_id: undefined, azp: undefined }))),
    );
    expect(none).toBeNull();
  });

  test('a tampered payload fails signature verification', async () => {
    const [header, , signature] = (await rsaKey.sign(claims())).split('.');
    const forgedPayload = Buffer.from(JSON.stringify(claims({ provider_id: 'provider-b' }))).toString('base64url');
    expect(await adapter().authenticate(bearer(`${header}.${forgedPayload}.${signature}`))).toBeNull();
    expect(logger.reasons()).toContain('invalid signature');
  });

  test('"none" and HMAC algorithms are refused', async () => {
    const identities = adapter();
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims())).toString('base64url');
    expect(await identities.authenticate(bearer(`${header}.${payload}.`))).toBeNull();

    const hmac = await rsaKey.sign(claims(), { alg: 'HS256' });
    expect(await identities.authenticate(bearer(hmac))).toBeNull();
    expect(logger.reasons()).toContain('unsupported signature algorithm');
  });

  test('a token cannot pick a key of another algorithm (no key confusion)', async () => {
    const identities = adapter();
    expect(await identities.authenticate(bearer(await rsaKey.sign(claims())))).not.toBeNull();
    // EC signature presented under the RSA key id.
    const confused = await ecKey.sign(claims(), { kid: rsaKey.kid });
    expect(await identities.authenticate(bearer(confused))).toBeNull();
  });

  test('malformed credentials are refused without contacting the provider', async () => {
    const identities = adapter();
    for (const authorization of [undefined, 'Basic dXNlcjpwYXNz', 'Bearer', 'Bearer not-a-jwt', 'Bearer a.b.c.d']) {
      expect(await identities.authenticate({ authorization })).toBeNull();
    }
    expect(issuer.hits).toEqual({ discovery: 0, jwks: 0 });
  });

  test('an unknown key id triggers a JWKS refresh, at most once per 30 s', async () => {
    const identities = adapter();
    expect(await identities.authenticate(bearer(await rsaKey.sign(claims())))).not.toBeNull();
    expect(issuer.hits.jwks).toBe(1);

    issuer.publish(rsaKey, rotatedKey, ecKey);
    expect(await identities.authenticate(bearer(await rotatedKey.sign(claims())))).toBeNull();
    expect(issuer.hits.jwks).toBe(1);
    expect(logger.reasons()).toContain('unknown signing key');

    clock.advance(30_000);
    expect(await identities.authenticate(bearer(await rotatedKey.sign(claims())))).toMatchObject({
      providerId: 'provider-a',
    });
    expect(issuer.hits.jwks).toBe(2);

    // A forged key id right after a refresh does not reach the provider again.
    expect(await identities.authenticate(bearer(await rotatedKey.sign(claims(), { kid: 'forged-kid' })))).toBeNull();
    expect(issuer.hits).toEqual({ discovery: 1, jwks: 2 });
  });

  test('concurrent first requests share one discovery and one key download', async () => {
    const identities = adapter();
    const token = await rsaKey.sign(claims());
    const results = await Promise.all(Array.from({ length: 5 }, () => identities.authenticate(bearer(token))));
    expect(results.every((identity) => identity?.providerId === 'provider-a')).toBe(true);
    expect(issuer.hits).toEqual({ discovery: 1, jwks: 1 });
  });

  test('a failing key endpoint yields null, and recovers on the next allowed refresh', async () => {
    const identities = adapter();
    const token = await rsaKey.sign(claims());
    issuer.jwksFailureStatus = 503;
    expect(await identities.authenticate(bearer(token))).toBeNull();

    issuer.jwksFailureStatus = undefined;
    clock.advance(30_000);
    expect(await identities.authenticate(bearer(await rsaKey.sign(claims())))).not.toBeNull();
  });

  test('a discovery document advertising another issuer is refused', async () => {
    issuer.advertisedIssuer = 'http://other-issuer.example';
    expect(await adapter().authenticate(bearer(await rsaKey.sign(claims())))).toBeNull();
    expect(logger.reasons()).toContain('the OpenID provider configuration advertises another issuer');
  });

  test('RSA keys shorter than 2048 bits are ignored', async () => {
    const weak = await TestSigningKey.create('RS256', 'weak-key', 1024);
    issuer.publish(weak);
    expect(await adapter().authenticate(bearer(await weak.sign(claims())))).toBeNull();
  });

  test('the token itself never reaches the logs', async () => {
    const token = await rsaKey.sign(claims({ aud: 'another-api' }));
    await adapter().authenticate(bearer(token));
    expect(JSON.stringify(logger.entries)).not.toContain(token.split('.')[2] ?? token);
  });
});

describe('HTTP API with AUTH_MODE=oidc', () => {
  let issuer: FakeOidcIssuer;
  let signingKey: TestSigningKey;
  let rotatedKey: TestSigningKey;
  let http: HttpTestApp;
  const clock = new ManualClock(START);

  const nowSeconds = (): number => Math.floor(clock.now().getTime() / 1000);
  const tokenFor = (
    providerId: string,
    overrides: Record<string, unknown> = {},
    key: TestSigningKey = signingKey,
  ): Promise<string> =>
    key.sign({
      iss: issuer.issuer,
      aud: AUDIENCE,
      sub: `service-account-${providerId}`,
      provider_id: providerId,
      exp: nowSeconds() + 300,
      ...overrides,
    });

  beforeAll(async () => {
    issuer = FakeOidcIssuer.start();
    [signingKey, rotatedKey] = await Promise.all([
      TestSigningKey.create('RS256', 'realm-key-1'),
      TestSigningKey.create('RS256', 'realm-key-2'),
    ]);
    issuer.publish(signingKey);
    http = await startHttpTestApp({
      env: { AUTH_MODE: 'oidc', OIDC_ISSUER: issuer.issuer, OIDC_AUDIENCE: AUDIENCE },
      clock,
    });
  }, 60_000);

  afterEach(() => http.reset());

  afterAll(async () => {
    await http?.close();
    await issuer?.stop();
  }, 30_000);

  test('AUTH_MODE=oidc wires the OIDC adapter as PROVIDER_IDENTITY', () => {
    const identities = http.app.get<ProviderIdentityPort>(PROVIDER_IDENTITY);
    expect(identities).toBeInstanceOf(OidcProviderIdentity);
    expect(identities.enabled).toBe(true);
  });

  test('no token → 401; a valid token → 200', async () => {
    expect((await request(http.baseUrl, `/wallets/${WALLET_ID}`)).status).toBe(401);

    http.stubs.getWallet.resolves(walletFixture());
    const response = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
      headers: { authorization: `Bearer ${await tokenFor('provider-a')}` },
    });
    expect(response.status).toBe(200);
  });

  test('an expired token → 401 invalid_token', async () => {
    const token = await tokenFor('provider-a', { exp: nowSeconds() - 60 });
    const response = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  test('a token for another audience → 401', async () => {
    const token = await tokenFor('provider-a', { aud: 'another-api' });
    const response = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(401);
  });

  test('provider mismatch between the token and the body or path → 403 PROVIDER_MISMATCH', async () => {
    const authorization = `Bearer ${await tokenFor('provider-a')}`;
    http.stubs.submit.resolves({ type: 'completed', transaction: transactionFixture(), idempotentReplay: false });

    const body = await request(http.baseUrl, '/wagering/transactions', {
      method: 'POST',
      body: wagerRequestBody({ providerId: 'provider-b' }),
      headers: { authorization, 'idempotency-key': 'provider-b:transaction-123' },
    });
    expect(body.status).toBe(403);
    expect(body.body).toMatchObject({ code: 'PROVIDER_MISMATCH' });

    const path = await request(http.baseUrl, '/providers/provider-b/wagering/transactions/transaction-123', {
      headers: { authorization },
    });
    expect(path.status).toBe(403);
    expect(http.stubs.submit.calls).toHaveLength(0);
    expect(http.stubs.transactionByExternalId.calls).toHaveLength(0);
  });

  test('key rotation: an unknown kid is accepted once the 30 s refresh window allows a new download', async () => {
    http.stubs.getWallet.resolves(walletFixture());
    // Known starting point whatever ran before: with the refresh window open, a
    // token signed with the not yet published key forces a download that lacks
    // it, which also closes the window for the next 30 s.
    issuer.publish(signingKey);
    clock.advance(31_000);
    const warm = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
      headers: { authorization: `Bearer ${await tokenFor('provider-a', {}, rotatedKey)}` },
    });
    expect(warm.status).toBe(401);

    issuer.publish(signingKey, rotatedKey);
    const jwksBefore = issuer.hits.jwks;
    const early = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
      headers: { authorization: `Bearer ${await tokenFor('provider-a', {}, rotatedKey)}` },
    });
    expect(early.status).toBe(401);
    expect(issuer.hits.jwks).toBe(jwksBefore);

    clock.advance(31_000);
    const later = await request(http.baseUrl, `/wallets/${WALLET_ID}`, {
      headers: { authorization: `Bearer ${await tokenFor('provider-a', {}, rotatedKey)}` },
    });
    expect(later.status).toBe(200);
    expect(issuer.hits.jwks).toBe(jwksBefore + 1);
  });

  test('health and metrics stay open', async () => {
    expect((await request(http.baseUrl, '/health/live')).status).toBe(200);
    expect((await request(http.baseUrl, '/health/ready')).status).toBe(200);
    expect((await fetch(`${http.baseUrl}/metrics`)).status).toBe(200);
  });
});
