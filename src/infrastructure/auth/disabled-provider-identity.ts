import type {
  ProviderCredentials,
  ProviderIdentity,
  ProviderIdentityPort,
} from '../../application/ports/provider-identity';

/**
 * AUTH_MODE=none (the challenge default): every request is allowed and the
 * providerId in the payload is trusted; it still goes through every domain
 * validation. This is the explicit extension point for authentication.
 */
export class DisabledProviderIdentity implements ProviderIdentityPort {
  readonly enabled = false;

  authenticate(_credentials: ProviderCredentials): Promise<ProviderIdentity | null> {
    return Promise.resolve(null);
  }
}
