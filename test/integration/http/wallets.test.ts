import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { InvalidCursorError, WalletAlreadyExistsError, WalletNotFoundError } from '../../../src/application/errors';
import { encodeLedgerCursor } from '../../../src/application/wallets/wallet-queries';
import { Money } from '../../../src/domain/money/money';
import { LedgerDirection } from '../../../src/domain/wallet/wallet-ledger-entry';
import {
  PLAYER_ID,
  WALLET_ID,
  brl,
  ledgerEntryFixture,
  reconciliationFixture,
  walletFixture,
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

describe('wallet endpoints', () => {
  let http: HttpTestApp;

  beforeAll(async () => {
    http = await startHttpTestApp();
  }, 60_000);

  afterEach(() => http.reset());

  afterAll(async () => {
    await http?.close();
  }, 30_000);

  describe('POST /wallets', () => {
    test('opens a wallet: 201, Location and the challenge response body', async () => {
      http.stubs.createWallet.resolves(walletFixture({ balance: '1000.00' }));

      const response = await request(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: PLAYER_ID, initialBalance: { amount: '1000.00', currency: 'BRL' } },
        headers: { 'x-correlation-id': 'corr-wallet-1' },
      });

      expect(response.status).toBe(201);
      expect(response.headers.get('location')).toBe(`/wallets/${WALLET_ID}`);
      expect(response.body).toEqual({
        id: WALLET_ID,
        playerId: PLAYER_ID,
        balance: { amount: '1000.00', currency: 'BRL' },
        version: 1,
      });
      const [command] = http.stubs.createWallet.lastCall;
      expect(command.playerId).toBe(PLAYER_ID);
      expect(command.initialBalance.equals(brl('1000.00'))).toBe(true);
      expect(command.correlationId).toBe('corr-wallet-1');
    });

    test('accepts a zero initial balance', async () => {
      http.stubs.createWallet.resolves(walletFixture({ balance: '0.00' }));
      const response = await request(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: PLAYER_ID, initialBalance: { amount: '0.00', currency: 'BRL' } },
      });
      expect(response.status).toBe(201);
      expect(http.stubs.createWallet.lastCall[0].initialBalance.isZero()).toBe(true);
    });

    test.each([
      ['no decimals', '10'],
      ['one decimal', '10.5'],
      ['three decimals', '10.005'],
      ['negative', '-1.00'],
      ['explicit sign', '+1.00'],
      ['scientific notation', '1e3'],
      ['NaN', 'NaN'],
      ['Infinity', 'Infinity'],
      ['empty', ''],
      ['surrounding whitespace', ' 1.00'],
      ['leading zero', '010.00'],
      ['missing integer part', '.50'],
      ['more than 18 integer digits', '1234567890123456789.00'],
    ])('rejects an initial balance with %s (%p) as VALIDATION_ERROR', async (_case, amount) => {
      const response = await request<Problem>(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: PLAYER_ID, initialBalance: { amount, currency: 'BRL' } },
      });
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toStartWith('application/problem+json');
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.errors?.[0]?.path).toBe('initialBalance');
      expect(http.stubs.createWallet.calls).toHaveLength(0);
    });

    test('rejects an amount sent as a JSON number (money is never a number)', async () => {
      const response = await request<Problem>(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: PLAYER_ID, initialBalance: { amount: 10.0, currency: 'BRL' } },
      });
      expect(response.status).toBe(400);
      expect(response.body.errors).toContainEqual(expect.objectContaining({ path: 'initialBalance.amount' }));
    });

    test.each([['brl'], ['BR'], ['BRLL'], ['']])('rejects currency %p', async (currency) => {
      const response = await request<Problem>(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: PLAYER_ID, initialBalance: { amount: '1.00', currency } },
      });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    });

    test('reports every invalid or unknown field', async () => {
      const response = await request<Problem>(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: 'not-a-uuid', initialBalance: { amount: '1.00', currency: 'BRL', extra: true }, admin: true },
      });
      expect(response.status).toBe(400);
      expect(response.body.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'playerId' }),
          { path: 'admin', message: 'unknown field' },
          { path: 'initialBalance.extra', message: 'unknown field' },
        ]),
      );
    });

    test('requires a JSON body', async () => {
      const response = await request<Problem>(http.baseUrl, '/wallets', { method: 'POST' });
      expect(response.status).toBe(400);
      expect(response.body.errors).toEqual([{ path: 'body', message: 'a JSON object body is required' }]);
    });

    test('duplicate wallet for the same player and currency is a 409 conflict', async () => {
      http.stubs.createWallet.rejects(new WalletAlreadyExistsError(PLAYER_ID, 'BRL'));
      const response = await request<Problem>(http.baseUrl, '/wallets', {
        method: 'POST',
        body: { playerId: PLAYER_ID, initialBalance: { amount: '1.00', currency: 'BRL' } },
      });
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: 'WALLET_ALREADY_EXISTS', retryable: false, status: 409 });
    });
  });

  describe('GET /wallets/:walletId', () => {
    test('returns the wallet view', async () => {
      http.stubs.getWallet.resolves(walletFixture({ balance: '975.00', version: 2 }));
      const response = await request(http.baseUrl, `/wallets/${WALLET_ID}`);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        id: WALLET_ID,
        playerId: PLAYER_ID,
        balance: { amount: '975.00', currency: 'BRL' },
        version: 2,
        createdAt: '2026-07-29T15:00:00.000Z',
        updatedAt: '2026-07-29T15:00:00.250Z',
      });
      expect(http.stubs.getWallet.lastCall).toEqual([WALLET_ID]);
    });

    test('unknown wallet is 404 WALLET_NOT_FOUND', async () => {
      http.stubs.getWallet.rejects(new WalletNotFoundError(WALLET_ID));
      const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}`);
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'WALLET_NOT_FOUND', retryable: false });
    });

    test('a wallet id that is not a UUID is a 400 before any lookup', async () => {
      const response = await request<Problem>(http.baseUrl, '/wallets/123');
      expect(response.status).toBe(400);
      expect(response.body.errors).toEqual([expect.objectContaining({ path: 'walletId' })]);
      expect(http.stubs.getWallet.calls).toHaveLength(0);
    });
  });

  describe('GET /wallets/:walletId/ledger', () => {
    test('returns a page of entries with the next cursor', async () => {
      const nextCursor = encodeLedgerCursor(2);
      http.stubs.listLedger.resolves({
        items: [ledgerEntryFixture(3, LedgerDirection.Credit), ledgerEntryFixture(2)],
        nextCursor,
      });

      const response = await request<{ items: unknown[]; nextCursor: string | null }>(
        http.baseUrl,
        `/wallets/${WALLET_ID}/ledger?limit=2&cursor=${encodeLedgerCursor(4)}`,
      );

      expect(response.status).toBe(200);
      expect(response.body.nextCursor).toBe(nextCursor);
      expect(response.body.items).toEqual([
        {
          id: '0192f2a0-0000-7000-8000-000000000003',
          transactionId: '0192f298-345e-7e38-af88-e43f851a819d',
          direction: 'CREDIT',
          money: { amount: '25.00', currency: 'BRL' },
          balanceBefore: { amount: '1000.00', currency: 'BRL' },
          balanceAfter: { amount: '1025.00', currency: 'BRL' },
          walletVersion: 3,
          createdAt: '2026-07-29T15:00:00.250Z',
        },
        expect.objectContaining({ walletVersion: 2, direction: 'DEBIT' }),
      ]);
      expect(http.stubs.listLedger.lastCall).toEqual([WALLET_ID, { cursor: encodeLedgerCursor(4), limit: 2 }]);
    });

    test('defaults: no cursor and no limit are passed as undefined', async () => {
      http.stubs.listLedger.resolves({ items: [], nextCursor: null });
      const response = await request(http.baseUrl, `/wallets/${WALLET_ID}/ledger`);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ items: [], nextCursor: null });
      expect(http.stubs.listLedger.lastCall).toEqual([WALLET_ID, { cursor: undefined, limit: undefined }]);
    });

    test.each([['0'], ['201'], ['-1'], ['abc'], ['1.5'], ['1e2'], ['05'], ['']])(
      'rejects limit=%p',
      async (limit) => {
        const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}/ledger?limit=${limit}`);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('VALIDATION_ERROR');
        expect(response.body.errors?.[0]?.path).toBe('limit');
        expect(http.stubs.listLedger.calls).toHaveLength(0);
      },
    );

    test('rejects a repeated limit and unknown query parameters', async () => {
      const repeated = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}/ledger?limit=1&limit=2`);
      expect(repeated.status).toBe(400);
      const unknown = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}/ledger?page=2`);
      expect(unknown.status).toBe(400);
      expect(unknown.body.errors).toEqual([{ path: 'page', message: 'unknown field' }]);
    });

    test('an invalid cursor is 400 INVALID_CURSOR', async () => {
      http.stubs.listLedger.rejects(new InvalidCursorError());
      const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}/ledger?cursor=garbage`);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'INVALID_CURSOR', retryable: false });
    });

    test.each([
      ['empty', ''],
      ['oversized', 'a'.repeat(513)],
    ])('an %s cursor is the same 400 INVALID_CURSOR, without reaching the query', async (_case, cursor) => {
      const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}/ledger?cursor=${cursor}`);
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toStartWith('application/problem+json');
      expect(response.body).toMatchObject({ code: 'INVALID_CURSOR', retryable: false });
      expect(http.stubs.listLedger.calls).toHaveLength(0);
    });

    test('a cursor of the maximum length is handed to the query', async () => {
      http.stubs.listLedger.resolves({ items: [], nextCursor: null });
      const cursor = 'a'.repeat(512);
      const response = await request(http.baseUrl, `/wallets/${WALLET_ID}/ledger?cursor=${cursor}`);
      expect(response.status).toBe(200);
      expect(http.stubs.listLedger.lastCall).toEqual([WALLET_ID, { cursor, limit: undefined }]);
    });
  });

  describe('POST /wallets/:walletId/reconciliation', () => {
    test('returns the challenge body plus reconciliationId, walletVersion, issues and checkedAt', async () => {
      http.stubs.reconcile.resolves(reconciliationFixture());
      const response = await request(http.baseUrl, `/wallets/${WALLET_ID}/reconciliation`, { method: 'POST' });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        walletId: WALLET_ID,
        storedBalance: { amount: '975.00', currency: 'BRL' },
        calculatedBalance: { amount: '975.00', currency: 'BRL' },
        difference: { amount: '0.00', currency: 'BRL' },
        consistent: true,
        checkedEntries: 42,
        reconciliationId: '0192f2b0-0000-7000-8000-000000000001',
        walletVersion: 43,
        issues: [],
        checkedAt: '2026-07-29T15:00:00.250Z',
      });
    });

    test('a divergence is flagged in the response, with a negative difference when needed', async () => {
      http.stubs.reconcile.resolves(
        reconciliationFixture({
          storedBalance: brl('975.00'),
          calculatedBalance: brl('1000.00'),
          difference: Money.fromMinorUnits(-2500n, 'BRL'),
          consistent: false,
          issues: ['BALANCE_MISMATCH'],
        }),
      );
      const response = await request(http.baseUrl, `/wallets/${WALLET_ID}/reconciliation`, { method: 'POST' });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        consistent: false,
        difference: { amount: '-25.00', currency: 'BRL' },
        issues: ['BALANCE_MISMATCH'],
      });
    });

    test('unknown wallet is 404', async () => {
      http.stubs.reconcile.rejects(new WalletNotFoundError(WALLET_ID));
      const response = await request<Problem>(http.baseUrl, `/wallets/${WALLET_ID}/reconciliation`, {
        method: 'POST',
      });
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('WALLET_NOT_FOUND');
    });
  });
});
