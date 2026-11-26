import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { PROVIDER_IDENTITY, type ProviderIdentityPort } from '../../../application/ports/provider-identity';
import { enrichLogContext } from '../../../shared/log-context';
import { AuthenticationRequiredError } from '../errors/http-errors';
import { type HttpRequest, headerValue } from '../http-types';
import { assertProviderAccess, bindProviderIdentity } from './provider-access';

/**
 * Authentication extension point for provider-facing routes (health and
 * metrics are never guarded). With authentication disabled every request
 * passes. Otherwise the credentials must resolve to a provider identity (401),
 * and a `:providerId` path parameter must be that provider (403). Payload
 * providerIds are compared by the handlers, after validation.
 */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(@Inject(PROVIDER_IDENTITY) private readonly identities: ProviderIdentityPort) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.identities.enabled) return true;

    const request = context.switchToHttp().getRequest<HttpRequest>();
    const authorization = headerValue(request.headers.authorization);
    const identity = await this.identities.authenticate({ authorization });
    if (identity === null) {
      throw new AuthenticationRequiredError(authorization === undefined ? 'missing' : 'invalid');
    }
    bindProviderIdentity(request, identity);
    enrichLogContext({ providerId: identity.providerId });

    const pathProviderId = request.params?.['providerId'];
    if (pathProviderId !== undefined) assertProviderAccess(identity, pathProviderId);
    return true;
  }
}
