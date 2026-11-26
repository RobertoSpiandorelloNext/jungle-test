import { randomUUID } from 'node:crypto';
import type { AppInstance } from '../../support/instances';
import { buildWagerEnvelope } from '../../support/sqs';

/*
 * Provider-side client of the HTTP API and builders for wager operations, used
 * by the multi-process tests exactly like an external game provider would.
 */

export type WagerKind = 'BET' | 'WIN' | 'LOSS' | 'REFUND' | 'ROLLBACK';

export interface MoneyBody {
  readonly amount: string;
  readonly currency: string;
}

export interface ApiResponse {
  readonly status: number;
  /** Parsed JSON document of the API under test (asserted field by field). */
  readonly body: any;
  readonly headers: Headers;
  /** `X-Instance-Id` of the process that answered. */
  readonly instanceId: string | null;
}

export interface RequestOptions {
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /**
   * For inspection calls whose repetition is harmless (reads, reconciliation):
   * open a fresh connection and retry on connection errors. After instances are
   * killed and restarted, a pooled keep-alive socket may point at a dead process.
   */
  readonly fresh?: boolean;
}

const CONNECTION_RETRIES = 3;

export async function request(
  target: AppInstance,
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<ApiResponse> {
  const send = (): Promise<Response> =>
    fetch(`${target.url}${path}`, {
      method,
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      ...(options.fresh === true ? { keepalive: false } : {}),
    });
  const response = await sendWithRetries(send, options.fresh === true);
  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body, headers: response.headers, instanceId: response.headers.get('x-instance-id') };
}

// ---- wallets ------------------------------------------------------------------

export interface WalletRef {
  readonly walletId: string;
  readonly playerId: string;
  readonly currency: string;
}

/** POST /wallets with a fresh player; fails the test unless the API answers 201. */
export async function openWallet(target: AppInstance, initialBalance: string, currency = 'BRL'): Promise<WalletRef> {
  const playerId = randomUUID();
  const response = await request(target, 'POST', '/wallets', {
    body: { playerId, initialBalance: { amount: initialBalance, currency } },
  });
  if (response.status !== 201) {
    throw new Error(`POST /wallets answered ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return { walletId: response.body.id as string, playerId, currency };
}

/** Opens `count` wallets in parallel, spread over `targets` round-robin. */
export function openWallets(
  targets: readonly AppInstance[],
  count: number,
  initialBalance: string,
): Promise<WalletRef[]> {
  return Promise.all(
    Array.from({ length: count }, (_, index) => {
      const target = targets[index % targets.length];
      if (target === undefined) throw new Error('no target instance');
      return openWallet(target, initialBalance);
    }),
  );
}

export async function reconcile(target: AppInstance, walletId: string): Promise<ApiResponse> {
  return request(target, 'POST', `/wallets/${walletId}/reconciliation`, { fresh: true });
}

export async function getWallet(target: AppInstance, walletId: string): Promise<ApiResponse> {
  return request(target, 'GET', `/wallets/${walletId}`, { fresh: true });
}

async function sendWithRetries(send: () => Promise<Response>, retry: boolean): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (!retry || attempt >= CONNECTION_RETRIES || !isConnectionError(error)) throw error;
      await Bun.sleep(150 * attempt);
    }
  }
}

function isConnectionError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ConnectionRefused' || code === 'ConnectionClosed';
}

// ---- wager operations -----------------------------------------------------------

/** Business payload of one provider operation (HTTP body; SQS `data` minus the key). */
export interface Wager {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: WagerKind;
  readonly money: MoneyBody;
  readonly referenceExternalTransactionId?: string;
}

export interface WagerOptions {
  /** Referenced operation (or its external id): required for REFUND/ROLLBACK, optional for WIN/LOSS. */
  readonly reference?: Wager | string;
  /** Defaults to the round of the reference, else a fresh round. */
  readonly roundId?: string;
  readonly externalTransactionId?: string;
  readonly providerId?: string;
}

/** Provider id of the multi-process tests (lower-case, within the providerId pattern). */
export const PROVIDER_ID = 'provider-concurrency';

/** A provider operation on `wallet` with fresh, globally unique identifiers. */
export function wager(wallet: WalletRef, kind: WagerKind, amount: string, options: WagerOptions = {}): Wager {
  const reference = options.reference;
  const referenceExternalTransactionId = typeof reference === 'string' ? reference : reference?.externalTransactionId;
  const roundId =
    options.roundId ?? (typeof reference === 'object' ? reference.roundId : `round-${randomUUID()}`);
  return {
    providerId: options.providerId ?? PROVIDER_ID,
    externalTransactionId: options.externalTransactionId ?? `${kind.toLowerCase()}-${randomUUID()}`,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId,
    gameId: 'fortune-chimp',
    kind,
    money: { amount, currency: wallet.currency },
    ...(referenceExternalTransactionId === undefined ? {} : { referenceExternalTransactionId }),
  };
}

/** The recommended idempotency key: `{providerId}:{externalTransactionId}`. */
export function keyOf(operation: Wager): string {
  return `${operation.providerId}:${operation.externalTransactionId}`;
}

/** POST /wagering/transactions with the operation's idempotency key. */
export function submit(target: AppInstance, operation: Wager, key: string = keyOf(operation)): Promise<ApiResponse> {
  return request(target, 'POST', '/wagering/transactions', {
    body: operation,
    headers: { 'Idempotency-Key': key },
  });
}

/** GET /providers/:providerId/wagering/transactions/:externalTransactionId */
export function lookup(target: AppInstance, operation: Wager): Promise<ApiResponse> {
  return request(
    target,
    'GET',
    `/providers/${operation.providerId}/wagering/transactions/${operation.externalTransactionId}`,
    { fresh: true },
  );
}

/** `WagerTransactionRequested` envelope carrying the operation (fresh messageId unless given). */
export function envelopeOf(operation: Wager, messageId?: string): Record<string, unknown> {
  return buildWagerEnvelope({
    data: { ...operation, idempotencyKey: keyOf(operation) },
    ...(messageId === undefined ? {} : { messageId }),
  });
}

/** messageId of an envelope built by envelopeOf. */
export function messageIdOf(envelope: Record<string, unknown>): string {
  const { messageId } = envelope;
  if (typeof messageId !== 'string') throw new Error('envelope without messageId');
  return messageId;
}

/** HTTP statuses after which the provider knows the outcome and must not resend. */
export const DEFINITIVE_STATUSES: ReadonlySet<number> = new Set([200, 202, 422]);

/**
 * Submits like a well-behaved provider: resends the same request (same key and
 * payload) while the outcome is unknown (connection error, 503) until a
 * definitive answer arrives or `deadlineMs` passes.
 */
export async function submitUntilDefinitive(
  targets: () => readonly AppInstance[],
  operation: Wager,
  options: { readonly deadlineMs?: number; readonly startAt?: number } = {},
): Promise<ApiResponse> {
  const deadline = Date.now() + (options.deadlineMs ?? 60_000);
  let attempt = options.startAt ?? 0;
  let last: unknown;
  while (Date.now() < deadline) {
    const candidates = targets();
    const target = candidates[attempt % Math.max(candidates.length, 1)];
    attempt += 1;
    if (target === undefined) {
      await Bun.sleep(200);
      continue;
    }
    try {
      const response = await submit(target, operation);
      if (DEFINITIVE_STATUSES.has(response.status)) return response;
      last = `${response.status} ${JSON.stringify(response.body)}`;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(100);
  }
  throw new Error(`no definitive answer for ${operation.externalTransactionId}: ${String(last)}`);
}
