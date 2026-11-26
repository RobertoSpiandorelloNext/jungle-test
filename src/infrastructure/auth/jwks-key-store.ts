import type { AppLogger } from '../../application/ports/logger';
import type { Clock } from '../../shared/clock';
import { type JwtAlgorithm, decodeBase64Url } from './jwt';

export interface VerificationKey {
  readonly kid: string | undefined;
  readonly algorithm: JwtAlgorithm;
  readonly key: CryptoKey;
}

export interface JwksKeyStoreOptions {
  /** OpenID provider issuer; discovery reads `<issuer>/.well-known/openid-configuration`. */
  readonly issuer: string;
  /** Minimum time between two key downloads, also when an unknown key id shows up. */
  readonly minRefreshIntervalMs: number;
  readonly httpTimeoutMs: number;
}

/** Fetches and parses a JSON document; throws on network errors, timeouts and non-2xx answers. */
export type JsonFetcher = (url: string, timeoutMs: number) => Promise<unknown>;

/** RSA keys below 2048 bits are refused (NIST SP 800-131A). */
const MIN_RSA_MODULUS_BYTES = 256;

/**
 * Verification keys of the OpenID provider, from its JWKS document.
 *
 * Nothing is downloaded at start-up (the IdP may still be booting); the first
 * token triggers discovery and the key download. A token signed with a key id
 * the cache does not know (key rotation) triggers a new download, at most once
 * per `minRefreshIntervalMs`, so forged key ids cannot hammer the provider.
 * Concurrent misses share one download, and a failed download keeps the
 * previous keys.
 */
export class JwksKeyStore {
  private keys: readonly VerificationKey[] = [];
  private jwksUri: string | undefined;
  private lastRefreshAt: number | undefined;
  private refreshing: Promise<void> | undefined;

  constructor(
    private readonly options: JwksKeyStoreOptions,
    private readonly clock: Clock,
    private readonly logger: AppLogger,
    private readonly fetchJson: JsonFetcher = fetchJsonDocument,
  ) {}

  /** Key for a token header, or null when no usable key matches (after a refresh, if allowed). */
  async find(kid: string | undefined, algorithm: JwtAlgorithm): Promise<VerificationKey | null> {
    const cached = this.select(kid, algorithm);
    if (cached !== null) return cached;
    if (this.refreshing === undefined && !this.refreshAllowed()) return null;
    await this.refresh();
    return this.select(kid, algorithm);
  }

  private select(kid: string | undefined, algorithm: JwtAlgorithm): VerificationKey | null {
    const candidates = this.keys.filter((key) => key.algorithm === algorithm);
    if (kid !== undefined) return candidates.find((key) => key.kid === kid) ?? null;
    // Without a key id the choice is only unambiguous when a single key fits.
    return candidates.length === 1 ? (candidates[0] ?? null) : null;
  }

  private refreshAllowed(): boolean {
    return (
      this.lastRefreshAt === undefined ||
      this.clock.now().getTime() - this.lastRefreshAt >= this.options.minRefreshIntervalMs
    );
  }

  private refresh(): Promise<void> {
    this.refreshing ??= this.download().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async download(): Promise<void> {
    this.lastRefreshAt = this.clock.now().getTime();
    try {
      const jwksUri = this.jwksUri ?? (await this.discoverJwksUri());
      const document = await this.fetchJson(jwksUri, this.options.httpTimeoutMs);
      const jwks = isRecord(document) && Array.isArray(document['keys']) ? (document['keys'] as unknown[]) : null;
      if (jwks === null) throw new Error('the JWKS document has no "keys" array');
      const imported = await Promise.all(jwks.map((jwk) => importVerificationKey(jwk)));
      const usable = imported.filter((key): key is VerificationKey => key !== null);
      this.jwksUri = jwksUri;
      this.keys = usable;
      this.logger.info({ keys: usable.length, ignored: jwks.length - usable.length }, 'provider signing keys loaded');
    } catch (error) {
      // The JWKS location may have moved: discover it again on the next refresh.
      this.jwksUri = undefined;
      throw error;
    }
  }

  private async discoverJwksUri(): Promise<string> {
    const url = `${this.options.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const document = await this.fetchJson(url, this.options.httpTimeoutMs);
    if (!isRecord(document) || typeof document['jwks_uri'] !== 'string') {
      throw new Error('the OpenID provider configuration has no jwks_uri');
    }
    // OpenID Connect Discovery 1.0, section 4.3: the advertised issuer must be
    // identical to the configured one.
    if (document['issuer'] !== this.options.issuer) {
      throw new Error('the OpenID provider configuration advertises another issuer');
    }
    return document['jwks_uri'];
  }
}

async function importVerificationKey(jwk: unknown): Promise<VerificationKey | null> {
  if (!isRecord(jwk)) return null;
  const { kty, kid, use, alg } = jwk;
  if ((use !== undefined && use !== 'sig') || (kid !== undefined && typeof kid !== 'string')) return null;
  try {
    if (kty === 'RSA' && (alg === undefined || alg === 'RS256')) {
      const { n, e } = jwk;
      if (typeof n !== 'string' || typeof e !== 'string' || decodeBase64Url(n).byteLength < MIN_RSA_MODULUS_BYTES) {
        return null;
      }
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', n, e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      return { kid, algorithm: 'RS256', key };
    }
    if (kty === 'EC' && jwk['crv'] === 'P-256' && (alg === undefined || alg === 'ES256')) {
      const { x, y } = jwk;
      if (typeof x !== 'string' || typeof y !== 'string') return null;
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'EC', crv: 'P-256', x, y, ext: true },
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      return { kid, algorithm: 'ES256', key };
    }
  } catch {
    // A malformed key is skipped; the others stay usable.
    return null;
  }
  return null;
}

async function fetchJsonDocument(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`);
  return response.json();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
