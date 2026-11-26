import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { InvalidCursorError, WalletNotFoundError } from '../../../../src/application/errors';
import {
  decodeLedgerCursor,
  encodeLedgerCursor,
  LEDGER_DEFAULT_PAGE_SIZE,
  LEDGER_MAX_PAGE_SIZE,
  type LedgerPageResult,
} from '../../../../src/application/wallets/wallet-queries';
import { Wallet } from '../../../../src/domain/wallet/wallet';
import { LedgerDirection, WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry';
import {
  ApplicationHarness,
  cents,
  httpCommand,
  OTHER_PLAYER_ID,
  OTHER_WALLET_ID,
  rejectionOf,
  thrownBy,
  UNKNOWN_ID,
} from '../../../support/fakes';

let h: ApplicationHarness;
let wallet: Wallet;

beforeEach(async () => {
  h = new ApplicationHarness();
  wallet = await h.openWallet('1000.00');
});

// The final invariant of every test: each wallet balance equals the balance rebuilt from its ledger.
afterEach(() => {
  expect(h.db.ledgerIssuesByWallet()).toEqual({});
});

async function placeBets(count: number, from = 1): Promise<void> {
  for (let i = from; i < from + count; i += 1) {
    await h.submitWagerTransaction.execute(httpCommand({ walletId: wallet.id, externalTransactionId: `bet-${i}`, amount: '1.00' }));
  }
}

function versions(page: LedgerPageResult): number[] {
  return page.items.map((entry) => entry.walletVersion);
}

function base64url(json: string): string {
  return Buffer.from(json, 'utf8').toString('base64url');
}

/** A wallet with `count` credits of 0.01 seeded directly, for page-size checks. */
function seedLongLedger(count: number): void {
  h.db.seedWallet(
    Wallet.rehydrate({
      id: OTHER_WALLET_ID,
      playerId: OTHER_PLAYER_ID,
      currency: 'BRL',
      balance: cents(BigInt(count)),
      version: count,
      createdAt: h.clock.now(),
      updatedAt: h.clock.now(),
    }),
  );
  for (let version = 1; version <= count; version += 1) {
    const suffix = version.toString(16).padStart(12, '0');
    h.db.seedLedgerEntry(
      WalletLedgerEntry.rehydrate({
        id: `0192f2c0-0000-7000-8000-${suffix}`,
        walletId: OTHER_WALLET_ID,
        transactionId: `0192f2c1-0000-7000-8000-${suffix}`,
        direction: LedgerDirection.Credit,
        money: cents(1n),
        balanceBefore: cents(BigInt(version - 1)),
        balanceAfter: cents(BigInt(version)),
        walletVersion: version,
        createdAt: h.clock.now(),
      }),
    );
  }
}

describe('GetWalletQuery', () => {
  test('returns the stored wallet through a read-only transaction', async () => {
    const found = await h.getWallet.execute(wallet.id);

    expect(found.toState()).toEqual(wallet.toState());
    expect(h.uow.lastRun?.options).toEqual({ readOnly: true });
  });

  test('fails with WalletNotFoundError for an unknown wallet', async () => {
    const error = await rejectionOf(h.getWallet.execute(UNKNOWN_ID), WalletNotFoundError);

    expect(error.code).toBe('WALLET_NOT_FOUND');
  });

  test('a malformed wallet id is not found either (never a database error)', async () => {
    const error = await rejectionOf(h.getWallet.execute('not-a-uuid'), WalletNotFoundError);

    expect(error.walletId).toBe('not-a-uuid');
  });
});

describe('ListLedgerEntriesQuery', () => {
  test('returns the newest entries first', async () => {
    await placeBets(4);

    const page = await h.listLedgerEntries.execute(wallet.id, {});

    expect(versions(page)).toEqual([5, 4, 3, 2, 1]);
    expect(page.items[0]?.balanceAfter.toString()).toBe('996.00');
    expect(page.nextCursor).toBeNull();
    expect(h.uow.lastRun?.options).toEqual({ readOnly: true });
  });

  test('pages with an opaque cursor until the last page', async () => {
    await placeBets(4);

    const first = await h.listLedgerEntries.execute(wallet.id, { limit: 2 });
    const second = await h.listLedgerEntries.execute(wallet.id, { limit: 2, cursor: first.nextCursor ?? undefined });
    const third = await h.listLedgerEntries.execute(wallet.id, { limit: 2, cursor: second.nextCursor ?? undefined });

    expect([versions(first), versions(second), versions(third)]).toEqual([[5, 4], [3, 2], [1]]);
    expect(first.nextCursor).toBe(encodeLedgerCursor(4));
    expect(third.nextCursor).toBeNull();
  });

  test('pages stay stable while new entries are appended', async () => {
    await placeBets(4);
    const first = await h.listLedgerEntries.execute(wallet.id, { limit: 2 });

    await placeBets(3, 100);
    const second = await h.listLedgerEntries.execute(wallet.id, { limit: 2, cursor: first.nextCursor ?? undefined });

    expect(versions(first)).toEqual([5, 4]);
    expect(versions(second)).toEqual([3, 2]);
  });

  test('a page of exactly the remaining entries has no next cursor', async () => {
    await placeBets(1);

    const page = await h.listLedgerEntries.execute(wallet.id, { limit: 2 });

    expect(versions(page)).toEqual([2, 1]);
    expect(page.nextCursor).toBeNull();
  });

  test(`defaults to ${LEDGER_DEFAULT_PAGE_SIZE} entries and never returns more than ${LEDGER_MAX_PAGE_SIZE}`, async () => {
    seedLongLedger(LEDGER_MAX_PAGE_SIZE + 5);

    const byDefault = await h.listLedgerEntries.execute(OTHER_WALLET_ID, {});
    const capped = await h.listLedgerEntries.execute(OTHER_WALLET_ID, { limit: 10_000 });

    expect(byDefault.items).toHaveLength(LEDGER_DEFAULT_PAGE_SIZE);
    expect(byDefault.nextCursor).toBe(encodeLedgerCursor(LEDGER_MAX_PAGE_SIZE + 5 - LEDGER_DEFAULT_PAGE_SIZE + 1));
    expect(capped.items).toHaveLength(LEDGER_MAX_PAGE_SIZE);
    expect(capped.nextCursor).not.toBeNull();
  });

  test.each([
    [0, 1],
    [-5, 1],
    [2.7, 2],
  ])('normalizes the limit %p to %p', async (limit, expected) => {
    await placeBets(4);

    const page = await h.listLedgerEntries.execute(wallet.id, { limit });

    expect(page.items).toHaveLength(expected);
  });

  test.each([[Number.NaN], [Number.POSITIVE_INFINITY]])(
    'falls back to the default page size for the non-finite limit %p',
    async (limit) => {
      seedLongLedger(LEDGER_MAX_PAGE_SIZE + 5);

      const page = await h.listLedgerEntries.execute(OTHER_WALLET_ID, { limit });

      expect(page.items).toHaveLength(LEDGER_DEFAULT_PAGE_SIZE);
      expect(page.nextCursor).not.toBeNull();
    },
  );

  test('a cursor before the first version returns an empty last page', async () => {
    const page = await h.listLedgerEntries.execute(wallet.id, { cursor: encodeLedgerCursor(1) });

    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  test('rejects a malformed cursor before reading anything', async () => {
    const runsBefore = h.uow.runs.length;

    const error = await rejectionOf(h.listLedgerEntries.execute(wallet.id, { cursor: 'garbage' }), InvalidCursorError);

    expect(error.code).toBe('INVALID_CURSOR');
    expect(h.uow.runs).toHaveLength(runsBefore);
  });

  test.each([[UNKNOWN_ID], ['not-a-uuid']])('fails with WalletNotFoundError for the unknown wallet %p', async (walletId) => {
    const error = await rejectionOf(h.listLedgerEntries.execute(walletId, {}), WalletNotFoundError);

    expect(error.walletId).toBe(walletId);
  });
});

describe('ledger cursor', () => {
  test.each([[1], [42], [Number.MAX_SAFE_INTEGER]])('round-trips the version %p', (version) => {
    expect(decodeLedgerCursor(encodeLedgerCursor(version))).toBe(version);
  });

  test('is versioned, URL-safe base64 of {v:1, before}', () => {
    const cursor = encodeLedgerCursor(42);

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toEqual({ v: 1, before: 42 });
  });

  test.each([
    ['an empty string', ''],
    ['text that is not base64 JSON', 'garbage'],
    ['another cursor version', base64url('{"v":2,"before":5}')],
    ['a missing version', base64url('{"before":5}')],
    ['version zero', base64url('{"v":1,"before":0}')],
    ['a negative version', base64url('{"v":1,"before":-1}')],
    ['a fractional version', base64url('{"v":1,"before":1.5}')],
    ['a version beyond the safe integer range', base64url('{"v":1,"before":9007199254740992}')],
    ['a version as a string', base64url('{"v":1,"before":"5"}')],
    ['JSON null', base64url('null')],
    ['a JSON array', base64url('[1,5]')],
    ['a JSON number', base64url('5')],
  ])('rejects %s', (_label, cursor) => {
    expect(thrownBy(() => decodeLedgerCursor(cursor), InvalidCursorError).retryable).toBe(false);
  });
});
