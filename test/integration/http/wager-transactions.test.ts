import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  PermanentInfrastructureError,
  TransactionNotFoundError,
  TransientInfrastructureError,
  UniqueViolationError,
  WalletNotFoundError,
} from '../../../src/application/errors';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import {
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../src/domain/wagering/wager-transaction';
import {
  PLAYER_ID,
  PROCESSED_AT,
  PROVIDER_ID,
  REFERENCED_TRANSACTION_ID,
  TRANSACTION_ID,
  WALLET_ID,
  brl,
  rejectedTransaction,
  transactionFixture,
  wagerRequestBody,
} from './support/fixtures';
import { type HttpTestApp, request, startHttpTestApp } from './support/http-test-app';

interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  retryable: boolean;
  correlationId: string;
  errors?: Array<{ path: string; message: string }>;
}

const IDEMPOTENCY_KEY = 'provider-a:transaction-123';

describe('wagering endpoints', () => {
  let http: HttpTestApp;

  beforeAll(async () => {
    http = await startHttpTestApp();
  }, 60_000);

  afterEach(() => http.reset());

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  const submit = (body: unknown, headers: Record<string, string> = { 'idempotency-key': IDEMPOTENCY_KEY }) =>
    request(http.baseUrl, '/wagering/transactions', { method: 'POST', body, headers });

  describe('POST /wagering/transactions: outcome to status code', () => {
    test('PROCESSED → 200 with the challenge response body', async () => {
      http.stubs.submit.resolves({ type: 'completed', transaction: transactionFixture(), idempotentReplay: false });

      const response = await submit(wagerRequestBody(), {
        'idempotency-key': IDEMPOTENCY_KEY,
        'x-correlation-id': 'corr-bet-1',
      });

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toStartWith('application/json');
      expect(response.headers.get('location')).toBe(`/wagering/transactions/${TRANSACTION_ID}`);
      expect(response.body).toEqual({
        transactionId: TRANSACTION_ID,
        status: 'PROCESSED',
        balance: { amount: '975.00', currency: 'BRL' },
        idempotentReplay: false,
      });
    });

    test('maps the request into the shared use-case command', async () => {
      http.stubs.submit.resolves({ type: 'completed', transaction: transactionFixture(), idempotentReplay: false });
      await submit(wagerRequestBody({ kind: 'WIN', referenceExternalTransactionId: 'transaction-100' }), {
        'idempotency-key': IDEMPOTENCY_KEY,
        'x-correlation-id': 'corr-win-1',
      });

      const [command] = http.stubs.submit.lastCall;
      expect(command).toMatchObject({
        providerId: PROVIDER_ID,
        externalTransactionId: 'transaction-123',
        idempotencyKey: IDEMPOTENCY_KEY,
        playerId: PLAYER_ID,
        walletId: WALLET_ID,
        roundId: 'round-987',
        gameId: 'fortune-chimp',
        kind: WagerTransactionKind.Win,
        referenceExternalTransactionId: 'transaction-100',
        channel: 'http',
        correlationId: 'corr-win-1',
      });
      expect(command.money.equals(brl('25.00'))).toBe(true);
      expect(command.inbox).toBeUndefined();
    });

    test('an idempotent replay returns the original outcome with idempotentReplay=true', async () => {
      http.stubs.submit.resolves({ type: 'completed', transaction: transactionFixture(), idempotentReplay: true });
      const response = await submit(wagerRequestBody());
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        transactionId: TRANSACTION_ID,
        status: 'PROCESSED',
        balance: { amount: '975.00', currency: 'BRL' },
        idempotentReplay: true,
      });
    });

    test('PENDING_REFERENCE → 202 Accepted', async () => {
      const pending = transactionFixture({
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: 'transaction-100',
        status: WagerTransactionStatus.PendingReference,
        resultBalance: brl('1000.00'),
        nextReferenceAttemptAt: new Date('2026-07-29T15:00:01.000Z'),
      });
      http.stubs.submit.resolves({ type: 'completed', transaction: pending, idempotentReplay: false });

      const response = await submit(wagerRequestBody({ kind: 'REFUND', referenceExternalTransactionId: 'transaction-100' }));

      expect(response.status).toBe(202);
      expect(response.body).toEqual({
        transactionId: TRANSACTION_ID,
        status: 'PENDING_REFERENCE',
        balance: { amount: '1000.00', currency: 'BRL' },
        idempotentReplay: false,
      });
    });

    test('REJECTED → 422 with the failure code and the balance observed at decision time', async () => {
      http.stubs.submit.resolves({
        type: 'completed',
        transaction: rejectedTransaction(FailureCode.InsufficientFunds, '20.00'),
        idempotentReplay: false,
      });
      const response = await submit(wagerRequestBody({ money: { amount: '80.00', currency: 'BRL' } }));
      expect(response.status).toBe(422);
      expect(response.body).toEqual({
        transactionId: TRANSACTION_ID,
        status: 'REJECTED',
        balance: { amount: '20.00', currency: 'BRL' },
        idempotentReplay: false,
        failureCode: 'INSUFFICIENT_FUNDS',
      });
    });

    test('a reversal that would overdraw keeps its own failure code', async () => {
      http.stubs.submit.resolves({
        type: 'completed',
        transaction: rejectedTransaction(FailureCode.ReversalInsufficientFunds),
        idempotentReplay: true,
      });
      const response = await submit(wagerRequestBody());
      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ failureCode: 'REVERSAL_INSUFFICIENT_FUNDS', idempotentReplay: true });
    });

    test('FAILED (terminal infrastructure failure, on replay) → 500 with failureCode and retryable=false', async () => {
      const failed = transactionFixture({
        status: WagerTransactionStatus.Failed,
        failureCode: FailureCode.ProcessingFailed,
      });
      http.stubs.submit.resolves({ type: 'completed', transaction: failed, idempotentReplay: true });
      const response = await submit(wagerRequestBody());
      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        transactionId: TRANSACTION_ID,
        status: 'FAILED',
        balance: { amount: '975.00', currency: 'BRL' },
        idempotentReplay: true,
        failureCode: 'PROCESSING_FAILED',
        retryable: false,
      });
    });
  });

  describe('POST /wagering/transactions: Idempotency-Key header', () => {
    test('missing → 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
      const response = await request<Problem>(http.baseUrl, '/wagering/transactions', {
        method: 'POST',
        body: wagerRequestBody(),
      });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED', retryable: false });
      expect(http.stubs.submit.calls).toHaveLength(0);
    });

    test('missing key is reported before body errors', async () => {
      const response = await request<Problem>(http.baseUrl, '/wagering/transactions', {
        method: 'POST',
        body: { kind: 'OPENING' },
      });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    });

    test.each([
      ['too long', 'k'.repeat(256)],
      ['with spaces', 'provider a:transaction 1'],
      ['non-ASCII', 'chave-ação'],
    ])('invalid (%s) → 400 VALIDATION_ERROR on the header', async (_case, key) => {
      const response = await request<Problem>(http.baseUrl, '/wagering/transactions', {
        method: 'POST',
        body: wagerRequestBody(),
        headers: { 'idempotency-key': key },
      });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.errors?.[0]?.path).toBe('Idempotency-Key');
      expect(http.stubs.submit.calls).toHaveLength(0);
    });

    test('accepts the longest allowed key (255 visible ASCII characters)', async () => {
      http.stubs.submit.resolves({ type: 'completed', transaction: transactionFixture(), idempotentReplay: false });
      const response = await submit(wagerRequestBody(), { 'idempotency-key': 'k'.repeat(255) });
      expect(response.status).toBe(200);
      expect(http.stubs.submit.lastCall[0].idempotencyKey).toBe('k'.repeat(255));
    });
  });

  describe('POST /wagering/transactions: body validation', () => {
    test('OPENING cannot be submitted', async () => {
      const response = await submit(wagerRequestBody({ kind: 'OPENING' }));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect((response.body as unknown as Problem).errors?.[0]?.path).toBe('kind');
      expect(http.stubs.submit.calls).toHaveLength(0);
    });

    test.each([
      ['amount without decimals', { amount: '25', currency: 'BRL' }],
      ['amount with three decimals', { amount: '25.000', currency: 'BRL' }],
      ['negative amount', { amount: '-25.00', currency: 'BRL' }],
      ['amount as number', { amount: 25, currency: 'BRL' }],
      ['scientific notation', { amount: '2.5e1', currency: 'BRL' }],
      ['lower-case currency', { amount: '25.00', currency: 'brl' }],
      ['missing currency', { amount: '25.00' }],
      ['extra money field', { amount: '25.00', currency: 'BRL', scale: 2 }],
      ['money as a string', '25.00'],
    ])('rejects %s', async (_case, money) => {
      const response = await submit(wagerRequestBody({ money }));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(http.stubs.submit.calls).toHaveLength(0);
    });

    test.each([
      ['an unknown field', { amountInCents: 2500 }, 'amountInCents'],
      ['an invalid providerId', { providerId: 'Provider A' }, 'providerId'],
      ['an invalid playerId', { playerId: '42' }, 'playerId'],
      ['an invalid walletId', { walletId: 'wallet-1' }, 'walletId'],
      ['an empty roundId', { roundId: '' }, 'roundId'],
      ['an externalTransactionId with spaces', { externalTransactionId: 'tx 1' }, 'externalTransactionId'],
      ['an overlong gameId', { gameId: 'g'.repeat(129) }, 'gameId'],
      ['an unknown kind', { kind: 'JACKPOT' }, 'kind'],
    ])('rejects %s', async (_case, overrides, path) => {
      const response = await submit(wagerRequestBody(overrides));
      expect(response.status).toBe(400);
      const problem = response.body as unknown as Problem;
      expect(problem.code).toBe('VALIDATION_ERROR');
      expect(problem.errors?.map((error) => error.path)).toContain(path);
    });

    test('a missing required field is reported with its path', async () => {
      const body = wagerRequestBody();
      delete body['roundId'];
      const response = await submit(body);
      expect(response.status).toBe(400);
      expect((response.body as unknown as Problem).errors).toEqual([expect.objectContaining({ path: 'roundId' })]);
    });

    test('domain rules checked by the use case surface as 400 with their own code', async () => {
      http.stubs.submit.rejects(
        new InvalidWagerTransactionError('REFERENCE_REQUIRED', 'REFUND requires referenceExternalTransactionId'),
      );
      const response = await submit(wagerRequestBody({ kind: 'REFUND' }));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        code: 'REFERENCE_REQUIRED',
        detail: 'REFUND requires referenceExternalTransactionId',
        retryable: false,
      });
    });
  });

  describe('POST /wagering/transactions: error mapping', () => {
    test.each([
      ['idempotency conflict', new IdempotencyConflictError(IDEMPOTENCY_KEY, TRANSACTION_ID), 409, 'IDEMPOTENCY_KEY_CONFLICT'],
      [
        'external id conflict',
        new ExternalTransactionConflictError(PROVIDER_ID, 'transaction-123', TRANSACTION_ID),
        409,
        'EXTERNAL_TRANSACTION_CONFLICT',
      ],
      ['unknown wallet', new WalletNotFoundError(WALLET_ID), 404, 'WALLET_NOT_FOUND'],
    ])('%s → %d %s', async (_case, error, status, code) => {
      http.stubs.submit.rejects(error);
      const response = await submit(wagerRequestBody());
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toStartWith('application/problem+json');
      expect(response.body).toMatchObject({ status, code, retryable: false });
      expect(response.headers.get('retry-after')).toBeNull();
    });

    test('lock timeout → 503 LOCK_TIMEOUT, retryable, with Retry-After', async () => {
      http.stubs.submit.rejects(new TransientInfrastructureError('LOCK_TIMEOUT', 'canceling statement due to lock timeout'));
      const response = await submit(wagerRequestBody());
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(response.body).toMatchObject({ code: 'LOCK_TIMEOUT', retryable: true });
      expect(JSON.stringify(response.body)).not.toContain('canceling statement');
    });

    test.each([['DATABASE_UNAVAILABLE'], ['DEADLOCK'], ['SERIALIZATION_FAILURE'], ['CONCURRENCY_CONFLICT'], ['BROKER_UNAVAILABLE']] as const)(
      'transient %s → 503 SERVICE_UNAVAILABLE with Retry-After',
      async (reason) => {
        http.stubs.submit.rejects(new TransientInfrastructureError(reason, 'connect ECONNREFUSED 10.0.0.7:5432'));
        const response = await submit(wagerRequestBody());
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('1');
        expect(response.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
        expect(JSON.stringify(response.body)).not.toContain('10.0.0.7');
      },
    );

    test.each([
      ['permanent infrastructure error', new PermanentInfrastructureError('relation "wallets" does not exist')],
      ['unresolved unique violation', new UniqueViolationError('uq_ledger_wallet_version')],
      ['domain programming error', new InvalidTransactionStateError(TRANSACTION_ID, WagerTransactionStatus.Processed, 'be processed')],
      ['unexpected error', new TypeError("Cannot read properties of undefined (reading 'secret')")],
    ])('%s → 500 INTERNAL_ERROR without internals', async (_case, error) => {
      http.stubs.submit.rejects(error);
      const response = await submit(wagerRequestBody());
      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR', retryable: false });
      const text = JSON.stringify(response.body);
      expect(text).not.toContain(error.message);
      expect(text).not.toContain('stack');
    });
  });

  describe('GET /wagering/transactions/:transactionId', () => {
    test('returns every field of the transaction', async () => {
      http.stubs.transactionById.resolves(
        transactionFixture({
          kind: WagerTransactionKind.Rollback,
          referenceExternalTransactionId: 'transaction-100',
          referenceTransactionId: REFERENCED_TRANSACTION_ID,
          resultBalance: brl('1000.00'),
        }),
      );
      const response = await request(http.baseUrl, `/wagering/transactions/${TRANSACTION_ID}`);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        id: TRANSACTION_ID,
        providerId: PROVIDER_ID,
        externalTransactionId: 'transaction-123',
        walletId: WALLET_ID,
        playerId: PLAYER_ID,
        roundId: 'round-987',
        gameId: 'fortune-chimp',
        kind: 'ROLLBACK',
        money: { amount: '25.00', currency: 'BRL' },
        status: 'PROCESSED',
        failureCode: null,
        referenceExternalTransactionId: 'transaction-100',
        referenceTransactionId: REFERENCED_TRANSACTION_ID,
        balance: { amount: '1000.00', currency: 'BRL' },
        createdAt: '2026-07-29T15:00:00.000Z',
        updatedAt: PROCESSED_AT.toISOString(),
        processedAt: PROCESSED_AT.toISOString(),
      });
      expect(http.stubs.transactionById.lastCall).toEqual([TRANSACTION_ID]);
    });

    test('a rejected transaction is still a 200 read with its failure code', async () => {
      http.stubs.transactionById.resolves(rejectedTransaction(FailureCode.ReferenceNotFound));
      const response = await request(http.baseUrl, `/wagering/transactions/${TRANSACTION_ID}`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND', processedAt: null });
    });

    test('unknown id → 404 TRANSACTION_NOT_FOUND; malformed id → 400', async () => {
      http.stubs.transactionById.rejects(new TransactionNotFoundError(TRANSACTION_ID));
      const missing = await request<Problem>(http.baseUrl, `/wagering/transactions/${TRANSACTION_ID}`);
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe('TRANSACTION_NOT_FOUND');

      const malformed = await request<Problem>(http.baseUrl, '/wagering/transactions/not-a-uuid');
      expect(malformed.status).toBe(400);
      expect(malformed.body.errors).toEqual([expect.objectContaining({ path: 'transactionId' })]);
    });
  });

  describe('GET /providers/:providerId/wagering/transactions/:externalTransactionId', () => {
    test('looks the transaction up by provider and external id', async () => {
      http.stubs.transactionByExternalId.resolves(transactionFixture());
      const response = await request(http.baseUrl, `/providers/${PROVIDER_ID}/wagering/transactions/transaction-123`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ id: TRANSACTION_ID, externalTransactionId: 'transaction-123' });
      expect(http.stubs.transactionByExternalId.lastCall).toEqual([PROVIDER_ID, 'transaction-123']);
    });

    test('external ids may contain ":" (e.g. composite ids)', async () => {
      http.stubs.transactionByExternalId.resolves(transactionFixture());
      const response = await request(http.baseUrl, `/providers/${PROVIDER_ID}/wagering/transactions/round-1:bet-2`);
      expect(response.status).toBe(200);
      expect(http.stubs.transactionByExternalId.lastCall).toEqual([PROVIDER_ID, 'round-1:bet-2']);
    });

    test('unknown → 404; invalid provider or external id → 400', async () => {
      http.stubs.transactionByExternalId.rejects(new TransactionNotFoundError(`${PROVIDER_ID}/missing`));
      const missing = await request<Problem>(http.baseUrl, `/providers/${PROVIDER_ID}/wagering/transactions/missing`);
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe('TRANSACTION_NOT_FOUND');

      const badProvider = await request<Problem>(http.baseUrl, '/providers/Provider_A/wagering/transactions/tx-1');
      expect(badProvider.status).toBe(400);
      expect(badProvider.body.errors).toEqual([expect.objectContaining({ path: 'providerId' })]);

      const badExternal = await request<Problem>(http.baseUrl, `/providers/${PROVIDER_ID}/wagering/transactions/tx%20one`);
      expect(badExternal.status).toBe(400);
      expect(badExternal.body.errors).toEqual([expect.objectContaining({ path: 'externalTransactionId' })]);
    });
  });
});
