import { randomUUID } from 'node:crypto';
import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { buildWagerEnvelope, testSqsClient } from '../../../support/sqs';

/*
 * Thin client for the public HTTP API and builders for provider operations, so the
 * very same operation can be sent through HTTP or as an SQS message.
 */

export const PROVIDER_ID = 'provider-e2e';
export const ROUND_ID = 'round-e2e';
export const GAME_ID = 'fortune-chimp';

export interface MoneyBody {
  readonly amount: string;
  readonly currency: string;
}

export interface JsonResponse<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

export interface RequestOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export async function requestJson<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  options: RequestOptions = {},
): Promise<JsonResponse<T>> {
  const headers: Record<string, string> = { ...options.headers };
  let body: string | undefined;
  if (options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    headers['content-type'] ??= 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers, body });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: (text === '' ? {} : JSON.parse(text)) as T };
}

export interface WalletBody {
  readonly id: string;
  readonly playerId: string;
  readonly balance: MoneyBody;
  readonly version: number;
}

export interface OpenWalletOptions {
  readonly playerId?: string;
  readonly currency?: string;
  readonly correlationId?: string;
}

/** POST /wallets for a fresh player; fails the test unless the wallet is created (201). */
export async function openWallet(
  baseUrl: string,
  initialBalance: string,
  options: OpenWalletOptions = {},
): Promise<WalletBody> {
  const response = await requestJson<WalletBody>(baseUrl, '/wallets', {
    method: 'POST',
    body: {
      playerId: options.playerId ?? randomUUID(),
      initialBalance: { amount: initialBalance, currency: options.currency ?? 'BRL' },
    },
    headers: options.correlationId === undefined ? {} : { 'x-correlation-id': options.correlationId },
  });
  if (response.status !== 201) {
    throw new Error(`POST /wallets answered ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

export async function getWallet(baseUrl: string, walletId: string): Promise<WalletBody> {
  const response = await requestJson<WalletBody>(baseUrl, `/wallets/${walletId}`);
  if (response.status !== 200) throw new Error(`GET /wallets/${walletId} answered ${response.status}`);
  return response.body;
}

export interface WagerInput {
  readonly kind: string;
  readonly amount: string;
  readonly externalTransactionId?: string;
  readonly reference?: string;
  readonly roundId?: string;
  readonly currency?: string;
}

/** A provider operation: the HTTP body plus the idempotency key that travels with it. */
export interface WagerOperation {
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly body: Readonly<Record<string, unknown>>;
}

export function wagerOperation(wallet: Pick<WalletBody, 'id' | 'playerId'>, input: WagerInput): WagerOperation {
  const externalTransactionId = input.externalTransactionId ?? `${input.kind.toLowerCase()}-${randomUUID()}`;
  return {
    externalTransactionId,
    idempotencyKey: `${PROVIDER_ID}:${externalTransactionId}`,
    body: {
      providerId: PROVIDER_ID,
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: input.roundId ?? ROUND_ID,
      gameId: GAME_ID,
      kind: input.kind,
      money: { amount: input.amount, currency: input.currency ?? 'BRL' },
      ...(input.reference === undefined ? {} : { referenceExternalTransactionId: input.reference }),
    },
  };
}

/** Answer of POST /wagering/transactions (or a problem+json document on errors). */
export interface TransactionResult {
  readonly transactionId: string;
  readonly status: string;
  readonly balance: MoneyBody | null;
  readonly idempotentReplay: boolean;
  readonly failureCode?: string;
  readonly code?: string;
}

export function submitWager(
  baseUrl: string,
  operation: WagerOperation,
  headers: Readonly<Record<string, string>> = {},
): Promise<JsonResponse<TransactionResult>> {
  return requestJson<TransactionResult>(baseUrl, '/wagering/transactions', {
    method: 'POST',
    body: operation.body,
    headers: { 'idempotency-key': operation.idempotencyKey, ...headers },
  });
}

/** Representation of GET /wagering/transactions/:id. */
export interface TransactionBody {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly failureCode: string | null;
  readonly referenceTransactionId: string | null;
  readonly balance: MoneyBody | null;
  readonly money: MoneyBody;
}

export async function getTransaction(baseUrl: string, transactionId: string): Promise<TransactionBody> {
  const response = await requestJson<TransactionBody>(baseUrl, `/wagering/transactions/${transactionId}`);
  if (response.status !== 200) throw new Error(`GET transaction ${transactionId} answered ${response.status}`);
  return response.body;
}

/** `WagerTransactionRequested` envelope carrying the same operation (data includes the idempotency key). */
export function wagerEnvelope(
  operation: WagerOperation,
  options: { readonly messageId?: string; readonly correlationId?: string } = {},
): Record<string, unknown> {
  return buildWagerEnvelope({
    data: { ...operation.body, idempotencyKey: operation.idempotencyKey },
    ...(options.messageId === undefined ? {} : { messageId: options.messageId }),
    ...(options.correlationId === undefined ? {} : { correlationId: options.correlationId }),
  });
}

/**
 * Sends envelopes of one message group in a single SendMessageBatch (at most 10),
 * so a consumer that polls afterwards receives them together, in order.
 */
export async function sendWagerBatch(
  queueUrl: string,
  groupId: string,
  envelopes: readonly Readonly<Record<string, unknown>>[],
): Promise<void> {
  if (envelopes.length > 10) throw new Error('SendMessageBatch takes at most 10 messages');
  const response = await testSqsClient().send(
    new SendMessageBatchCommand({
      QueueUrl: queueUrl,
      Entries: envelopes.map((envelope, index) => ({
        Id: `m${index}`,
        MessageBody: JSON.stringify(envelope),
        MessageGroupId: groupId,
        MessageDeduplicationId: randomUUID(),
      })),
    }),
  );
  if ((response.Failed ?? []).length > 0) {
    throw new Error(`SendMessageBatch failed: ${JSON.stringify(response.Failed)}`);
  }
}

export function messageIdOf(envelope: Readonly<Record<string, unknown>>): string {
  const { messageId } = envelope;
  if (typeof messageId !== 'string') throw new Error('envelope without messageId');
  return messageId;
}
