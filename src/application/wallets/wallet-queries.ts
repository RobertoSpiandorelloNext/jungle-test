import { Wallet } from '../../domain/wallet/wallet';
import { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import { InvalidCursorError, WalletNotFoundError } from '../errors';
import { type UnitOfWork } from '../ports/unit-of-work';

export const LEDGER_DEFAULT_PAGE_SIZE = 50;
export const LEDGER_MAX_PAGE_SIZE = 200;

export interface LedgerPageResult {
  readonly items: readonly WalletLedgerEntry[];
  /** Opaque cursor for the next (older) page, or null when this is the last one. */
  readonly nextCursor: string | null;
}

export class GetWalletQuery {
  constructor(private readonly uow: UnitOfWork) {}

  async execute(walletId: string): Promise<Wallet> {
    const wallet = await this.uow.run((scope) => scope.wallets.findById(walletId), { readOnly: true });
    if (wallet === null) throw new WalletNotFoundError(walletId);
    return wallet;
  }
}

/**
 * Ledger statement, newest first. The cursor encodes the wallet version of the
 * last returned entry; versions are immutable and gapless per wallet, so pages
 * stay stable while new entries are appended.
 */
export class ListLedgerEntriesQuery {
  constructor(private readonly uow: UnitOfWork) {}

  async execute(walletId: string, options: { cursor?: string; limit?: number }): Promise<LedgerPageResult> {
    const limit = clampLimit(options.limit);
    const beforeVersion = options.cursor === undefined ? undefined : decodeLedgerCursor(options.cursor);
    return this.uow.run(
      async (scope) => {
        const wallet = await scope.wallets.findById(walletId);
        if (wallet === null) throw new WalletNotFoundError(walletId);
        const rows = await scope.ledger.listByWallet(walletId, { beforeVersion, limit: limit + 1 });
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        const nextCursor = rows.length > limit && last !== undefined ? encodeLedgerCursor(last.walletVersion) : null;
        return { items, nextCursor };
      },
      { readOnly: true },
    );
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return LEDGER_DEFAULT_PAGE_SIZE;
  return Math.min(Math.max(Math.trunc(limit), 1), LEDGER_MAX_PAGE_SIZE);
}

export function encodeLedgerCursor(beforeVersion: number): string {
  return Buffer.from(JSON.stringify({ v: 1, before: beforeVersion }), 'utf8').toString('base64url');
}

export function decodeLedgerCursor(cursor: string): number {
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof decoded === 'object' && decoded !== null) {
      const { v, before } = decoded as { v?: unknown; before?: unknown };
      if (v === 1 && typeof before === 'number' && Number.isSafeInteger(before) && before >= 1) {
        return before;
      }
    }
  } catch {
    // fall through to the domain error below
  }
  throw new InvalidCursorError();
}
