import type { AppLogger } from '../../application/ports/logger';
import type { ProviderIdentityPort } from '../../application/ports/provider-identity';
import type { AppConfig } from '../../config/app-config';
import type { Clock } from '../../shared/clock';
import { DisabledProviderIdentity } from './disabled-provider-identity';
import { OidcProviderIdentity } from './oidc-provider-identity';

/** Selects the provider authentication adapter from AUTH_MODE. */
export function createProviderIdentity(config: AppConfig, clock: Clock, logger: AppLogger): ProviderIdentityPort {
  const { auth } = config;
  if (auth.mode === 'none') {
    logger.warn(
      { authMode: auth.mode },
      'provider authentication is disabled (AUTH_MODE=none): the providerId sent in each request is trusted',
    );
    return new DisabledProviderIdentity();
  }
  if (auth.issuer === undefined) {
    throw new Error('OIDC_ISSUER is required when AUTH_MODE=oidc');
  }
  const audience = auth.audience === undefined || auth.audience === '' ? undefined : auth.audience;
  logger.info(
    { authMode: auth.mode, issuer: auth.issuer, audience, providerClaim: auth.providerClaim },
    'provider authentication enabled',
  );
  return new OidcProviderIdentity({ issuer: auth.issuer, audience, providerClaim: auth.providerClaim }, clock, logger);
}
