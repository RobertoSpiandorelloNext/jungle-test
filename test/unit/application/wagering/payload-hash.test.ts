import { describe, expect, test } from 'bun:test';
import {
  openingPayloadHash,
  type WagerPayloadFields,
  wagerPayloadHash,
} from '../../../../src/application/wagering/payload-hash';
import { type SubmitWagerTransactionCommand } from '../../../../src/application/wagering/submit-wager-transaction';
import {
  wagerTransactionMessageSchema,
  wagerTransactionRequestSchema,
} from '../../../../src/interfaces/contracts/wager-transaction-request';
import { sha256Hex } from '../../../../src/shared/canonical-json';
import { PLAYER_ID, WALLET_ID } from '../../../support/fakes';

/** Business fields of the challenge example (POST /wagering/transactions body). */
const EXAMPLE: WagerPayloadFields = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: PLAYER_ID,
  walletId: WALLET_ID,
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: { amount: '25.00', currency: 'BRL' },
};

/** Canonical JSON of EXAMPLE: keys sorted by UTF-16 code units, no whitespace, no absent reference. */
const EXAMPLE_CANONICAL_JSON =
  '{"externalTransactionId":"transaction-123","gameId":"fortune-chimp","kind":"BET",' +
  '"money":{"amount":"25.00","currency":"BRL"},"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",' +
  '"providerId":"provider-a","roundId":"round-987","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37"}';

/** Computed independently (sha256sum of EXAMPLE_CANONICAL_JSON); pins the algorithm. */
const EXAMPLE_HASH = '629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344';

describe('wagerPayloadHash', () => {
  test('is a stable, known SHA-256 for the challenge example payload', () => {
    expect(sha256Hex(EXAMPLE_CANONICAL_JSON)).toBe(EXAMPLE_HASH);
    expect(wagerPayloadHash(EXAMPLE)).toBe(EXAMPLE_HASH);
  });

  test('does not depend on the order of the fields', () => {
    const reordered: WagerPayloadFields = {
      money: { currency: 'BRL', amount: '25.00' },
      kind: 'BET',
      gameId: 'fortune-chimp',
      roundId: 'round-987',
      walletId: WALLET_ID,
      playerId: PLAYER_ID,
      externalTransactionId: 'transaction-123',
      providerId: 'provider-a',
    };

    expect(wagerPayloadHash(reordered)).toBe(EXAMPLE_HASH);
  });

  test('excludes transport metadata (idempotency key, message id, occurredAt, headers, channel)', () => {
    const withTransport = {
      ...EXAMPLE,
      idempotencyKey: 'provider-a:transaction-123',
      messageId: 'msg-123',
      type: 'WagerTransactionRequested',
      occurredAt: '2026-07-29T15:00:00.000Z',
      correlationId: 'corr-1',
      causationId: 'msg-123',
      channel: 'sqs',
      headers: { 'x-correlation-id': 'corr-1' },
    };

    expect(wagerPayloadHash(withTransport)).toBe(EXAMPLE_HASH);
  });

  test('omits an absent reference instead of hashing it as a value', () => {
    expect(wagerPayloadHash({ ...EXAMPLE, referenceExternalTransactionId: undefined })).toBe(EXAMPLE_HASH);
  });

  test('includes the reference when present', () => {
    const refund: WagerPayloadFields = { ...EXAMPLE, kind: 'REFUND', referenceExternalTransactionId: 'transaction-100' };
    const expectedJson = EXAMPLE_CANONICAL_JSON.replace('"kind":"BET"', '"kind":"REFUND"').replace(
      '"providerId":"provider-a",',
      '"providerId":"provider-a","referenceExternalTransactionId":"transaction-100",',
    );

    expect(wagerPayloadHash(refund)).toBe(sha256Hex(expectedJson));
  });

  test.each([
    ['providerId', { providerId: 'provider-b' }],
    ['externalTransactionId', { externalTransactionId: 'transaction-124' }],
    ['playerId', { playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a2' }],
    ['walletId', { walletId: '0192f291-27dd-7d3f-8071-5f8685deef38' }],
    ['roundId', { roundId: 'round-988' }],
    ['gameId', { gameId: 'other-game' }],
    ['kind', { kind: 'WIN' }],
    ['money.amount', { money: { amount: '25.01', currency: 'BRL' } }],
    ['money.currency', { money: { amount: '25.00', currency: 'USD' } }],
    ['referenceExternalTransactionId', { referenceExternalTransactionId: 'transaction-100' }],
  ])('changes when the business field %s changes', (_field, change: Partial<WagerPayloadFields>) => {
    expect(wagerPayloadHash({ ...EXAMPLE, ...change })).not.toBe(EXAMPLE_HASH);
  });

  test('is 64 lowercase hex characters', () => {
    expect(wagerPayloadHash(EXAMPLE)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('is equal for the HTTP-shaped and the SQS-shaped command of the same operation', () => {
    const httpBody = wagerTransactionRequestSchema.parse({
      providerId: 'provider-a',
      externalTransactionId: 'transaction-123',
      playerId: PLAYER_ID,
      walletId: WALLET_ID,
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: { amount: '25.00', currency: 'BRL' },
    });
    const message = wagerTransactionMessageSchema.parse({
      messageId: 'msg-123',
      type: 'WagerTransactionRequested',
      occurredAt: '2026-07-29T15:00:00.000Z',
      data: {
        providerId: 'provider-a',
        externalTransactionId: 'transaction-123',
        idempotencyKey: 'provider-a:transaction-123',
        playerId: PLAYER_ID,
        walletId: WALLET_ID,
        roundId: 'round-987',
        gameId: 'fortune-chimp',
        kind: 'BET',
        money: { amount: '25.00', currency: 'BRL' },
      },
    });
    const httpCommand: SubmitWagerTransactionCommand = {
      ...httpBody,
      idempotencyKey: 'provider-a:transaction-123',
      channel: 'http',
      correlationId: 'corr-http',
    };
    const { idempotencyKey, ...data } = message.data;
    const sqsCommand: SubmitWagerTransactionCommand = {
      ...data,
      idempotencyKey,
      channel: 'sqs',
      correlationId: message.messageId,
      causationId: message.messageId,
      inbox: { consumerName: 'wager-transactions-consumer', messageId: message.messageId, payloadHash: 'f'.repeat(64) },
    };

    // Exactly how SubmitWagerTransactionUseCase derives the hash from a command.
    const hashOf = (command: SubmitWagerTransactionCommand): string =>
      wagerPayloadHash({ ...command, money: command.money.toJSON() });

    expect(hashOf(httpCommand)).toBe(EXAMPLE_HASH);
    expect(hashOf(sqsCommand)).toBe(EXAMPLE_HASH);
  });
});

describe('openingPayloadHash', () => {
  test('is deterministic and distinct from any provider payload', () => {
    const hash = openingPayloadHash(WALLET_ID, PLAYER_ID, { amount: '1000.00', currency: 'BRL' });

    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(openingPayloadHash(WALLET_ID, PLAYER_ID, { amount: '1000.00', currency: 'BRL' })).toBe(hash);
    expect(openingPayloadHash(WALLET_ID, PLAYER_ID, { amount: '999.99', currency: 'BRL' })).not.toBe(hash);
    expect(hash).not.toBe(EXAMPLE_HASH);
  });
});
