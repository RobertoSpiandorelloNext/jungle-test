import { type ExecutionContext, createParamDecorator } from '@nestjs/common';
import type { ProviderIdentity } from '../../../application/ports/provider-identity';
import { ProviderMismatchError } from '../errors/http-errors';

const identities = new WeakMap<object, ProviderIdentity>();

export function bindProviderIdentity(request: object, identity: ProviderIdentity): void {
  identities.set(request, identity);
}

export function providerIdentityOf(request: object): ProviderIdentity | undefined {
  return identities.get(request);
}

/** Identity authenticated by ProviderAuthGuard; `undefined` when authentication is disabled. */
export const AuthenticatedProvider = createParamDecorator(
  (_data: unknown, context: ExecutionContext): ProviderIdentity | undefined =>
    providerIdentityOf(context.switchToHttp().getRequest<object>()),
);

/**
 * 403 PROVIDER_MISMATCH when the caller is authenticated as a provider other
 * than `providerId`. No-op when authentication is disabled (`identity` absent).
 */
export function assertProviderAccess(identity: ProviderIdentity | undefined, providerId: string): void {
  if (identity !== undefined && identity.providerId !== providerId) {
    throw new ProviderMismatchError();
  }
}
