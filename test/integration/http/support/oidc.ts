type SigningAlgorithm = 'RS256' | 'ES256';

/** Public key as published in a JWKS document. */
export interface PublishedJwk {
  readonly kid: string;
  readonly alg: SigningAlgorithm;
  readonly use: 'sig';
  readonly [member: string]: unknown;
}

const encoder = new TextEncoder();

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Key pair created in the test process that signs JWTs the way an OpenID provider does. */
export class TestSigningKey {
  private constructor(
    readonly kid: string,
    readonly alg: SigningAlgorithm,
    private readonly privateKey: CryptoKey,
    readonly publicJwk: PublishedJwk,
  ) {}

  static async create(alg: SigningAlgorithm, kid: string, rsaModulusLength = 2048): Promise<TestSigningKey> {
    const algorithm =
      alg === 'RS256'
        ? {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: rsaModulusLength,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
          }
        : { name: 'ECDSA', namedCurve: 'P-256' };
    const pair = (await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    return new TestSigningKey(kid, alg, pair.privateKey, { ...jwk, kid, alg, use: 'sig' });
  }

  /** Compact JWS; `header` overrides or adds header members (e.g. a different kid or alg). */
  async sign(claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
    const signingInput = `${base64UrlJson({ alg: this.alg, typ: 'JWT', kid: this.kid, ...header })}.${base64UrlJson(claims)}`;
    const signature =
      this.alg === 'RS256'
        ? await crypto.subtle.sign('RSASSA-PKCS1-v1_5', this.privateKey, encoder.encode(signingInput))
        : await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.privateKey, encoder.encode(signingInput));
    return `${signingInput}.${Buffer.from(signature).toString('base64url')}`;
  }
}

/** Minimal OpenID provider: discovery document and JWKS, with request counters. */
export class FakeOidcIssuer {
  readonly hits = { discovery: 0, jwks: 0 };
  /** Overrides the `issuer` advertised by discovery (to test the mismatch check). */
  advertisedIssuer: string | undefined;
  /** When set, the JWKS endpoint answers this status instead of the keys. */
  jwksFailureStatus: number | undefined;
  private keys: PublishedJwk[] = [];

  private constructor(private readonly server: ReturnType<typeof Bun.serve>) {}

  static start(): FakeOidcIssuer {
    let issuer: FakeOidcIssuer | undefined;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        if (issuer === undefined) return new Response('starting', { status: 503 });
        return issuer.handle(request);
      },
    });
    issuer = new FakeOidcIssuer(server);
    return issuer;
  }

  get issuer(): string {
    return this.server.url.origin;
  }

  publish(...keys: TestSigningKey[]): void {
    this.keys = keys.map((key) => key.publicJwk);
  }

  reset(): void {
    this.hits.discovery = 0;
    this.hits.jwks = 0;
    this.advertisedIssuer = undefined;
    this.jwksFailureStatus = undefined;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  private handle(request: Request): Response {
    const { pathname } = new URL(request.url);
    if (pathname === '/.well-known/openid-configuration') {
      this.hits.discovery += 1;
      return Response.json({
        issuer: this.advertisedIssuer ?? this.issuer,
        jwks_uri: `${this.issuer}/protocol/openid-connect/certs`,
        id_token_signing_alg_values_supported: ['RS256', 'ES256'],
      });
    }
    if (pathname === '/protocol/openid-connect/certs') {
      this.hits.jwks += 1;
      if (this.jwksFailureStatus !== undefined) return new Response('unavailable', { status: this.jwksFailureStatus });
      return Response.json({ keys: this.keys });
    }
    return new Response('not found', { status: 404 });
  }
}
