export const PROVIDER_IDENTITY = Symbol('ProviderIdentityPort');

export interface ProviderIdentity {
  readonly providerId: string;
  /** Subject of the credential (e.g. OIDC client id); for audit only. */
  readonly subject: string;
}

export interface ProviderCredentials {
  /** Raw `Authorization` header, if any. */
  readonly authorization?: string;
}

/**
 * Authentication extension point for game providers.
 *
 * - `enabled = false`: no authentication (challenge default); the providerId in the
 *   payload is trusted and still subject to every domain validation.
 * - `enabled = true`: `authenticate` must return the caller identity or `null`
 *   (401); a payload/path providerId different from the identity is refused (403).
 */
export interface ProviderIdentityPort {
  readonly enabled: boolean;
  authenticate(credentials: ProviderCredentials): Promise<ProviderIdentity | null>;
}
