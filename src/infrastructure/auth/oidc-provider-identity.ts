import type { AppLogger } from '../../application/ports/logger';
import type {
  ProviderCredentials,
  ProviderIdentity,
  ProviderIdentityPort,
} from '../../application/ports/provider-identity';
import type { Clock } from '../../shared/clock';
import { JwksKeyStore } from './jwks-key-store';
import { type JwtClaims, decodeJwt, isSupportedJwtAlgorithm, verifyJwtSignature } from './jwt';

export interface OidcProviderIdentityOptions {
  /** Expected `iss` claim; also the base URL for OpenID provider discovery. */
  readonly issuer: string;
  /** Expected `aud` (string or array member). Not checked when absent. */
  readonly audience?: string | undefined;
  /** Claim carrying the provider id; `azp` (the OAuth client id) is the fallback. */
  readonly providerClaim: string;
  /** Allowed clock skew for `exp` and `nbf`. Default 30 s. */
  readonly clockToleranceSeconds?: number;
  /** Minimum time between two JWKS downloads. Default 30 s. */
  readonly jwksRefreshIntervalMs?: number;
  /** Timeout of discovery and JWKS requests. Default 3 s. */
  readonly httpTimeoutMs?: number;
}

const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;
const DEFAULT_JWKS_REFRESH_INTERVAL_MS = 30_000;
const DEFAULT_HTTP_TIMEOUT_MS = 3_000;
const MAX_CLAIM_LENGTH = 128;
const BEARER = /^Bearer[ \t]+([^\s]+)[ \t]*$/i;

/**
 * Provider authentication with OAuth 2.0 bearer tokens issued by an external
 * OpenID Connect provider (e.g. Keycloak, client-credentials grant).
 *
 * A token is accepted when its RS256/ES256 signature verifies against the
 * provider's published keys and `iss`, `aud` (when configured), `exp` and `nbf`
 * hold. The provider id comes from the configured claim (or `azp`). Any failure
 * yields `null` (401); the reason is logged, the token never is.
 */
export class OidcProviderIdentity implements ProviderIdentityPort {
  readonly enabled = true;

  private readonly keys: JwksKeyStore;
  private readonly toleranceSeconds: number;

  constructor(
    private readonly options: OidcProviderIdentityOptions,
    private readonly clock: Clock,
    private readonly logger: AppLogger,
    keys?: JwksKeyStore,
  ) {
    this.toleranceSeconds = options.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
    this.keys =
      keys ??
      new JwksKeyStore(
        {
          issuer: options.issuer,
          minRefreshIntervalMs: options.jwksRefreshIntervalMs ?? DEFAULT_JWKS_REFRESH_INTERVAL_MS,
          httpTimeoutMs: options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
        },
        clock,
        logger,
      );
  }

  async authenticate(credentials: ProviderCredentials): Promise<ProviderIdentity | null> {
    const token = bearerToken(credentials.authorization);
    if (token === null) return null;
    try {
      return await this.verify(token);
    } catch (error) {
      return this.refuse(error instanceof Error ? error.message : String(error));
    }
  }

  private async verify(token: string): Promise<ProviderIdentity | null> {
    const jwt = decodeJwt(token);
    const { alg, kid } = jwt.header;
    if (!isSupportedJwtAlgorithm(alg)) return this.refuse('unsupported signature algorithm');

    const key = await this.keys.find(kid, alg);
    if (key === null) return this.refuse('unknown signing key');
    if (!(await verifyJwtSignature(jwt, key.key, alg))) return this.refuse('invalid signature');

    const claimProblem = this.checkClaims(jwt.claims);
    if (claimProblem !== null) return this.refuse(claimProblem);

    const providerId = stringClaim(jwt.claims, this.options.providerClaim) ?? stringClaim(jwt.claims, 'azp');
    if (providerId === undefined) return this.refuse('provider id claim missing');
    const subject = stringClaim(jwt.claims, 'sub') ?? stringClaim(jwt.claims, 'azp') ?? providerId;
    return { providerId, subject };
  }

  private checkClaims(claims: JwtClaims): string | null {
    if (claims['iss'] !== this.options.issuer) return 'issuer mismatch';
    const { audience } = this.options;
    if (audience !== undefined && !audienceIncludes(claims['aud'], audience)) return 'audience mismatch';

    const now = this.clock.now().getTime() / 1000;
    const exp = claims['exp'];
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return 'expiration missing';
    if (now >= exp + this.toleranceSeconds) return 'token expired';
    const nbf = claims['nbf'];
    if (nbf !== undefined && (typeof nbf !== 'number' || now + this.toleranceSeconds < nbf)) {
      return 'token not valid yet';
    }
    return null;
  }

  private refuse(reason: string): null {
    this.logger.warn({ reason }, 'provider credentials refused');
    return null;
  }
}

function bearerToken(authorization: string | undefined): string | null {
  if (authorization === undefined) return null;
  return BEARER.exec(authorization)?.[1] ?? null;
}

function audienceIncludes(aud: unknown, audience: string): boolean {
  if (typeof aud === 'string') return aud === audience;
  return Array.isArray(aud) && aud.includes(audience);
}

function stringClaim(claims: JwtClaims, name: string): string | undefined {
  const value = claims[name];
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CLAIM_LENGTH ? value : undefined;
}
