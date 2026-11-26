import { beforeAll, describe, expect, test } from 'bun:test';
import { type SQL } from 'bun';
import {
  createWalletRow,
  ensureTestDatabase,
  fixtureHash,
  sqlState,
  violatedConstraint,
  type WalletRow,
  withAdminSql,
} from '../../support/database';

/*
 * The schema guarantees, exercised with direct SQL (no application code), as a
 * superuser that could otherwise write anything. Every attempt must fail with
 * the expected SQLSTATE and constraint name. Deferred checks fail at COMMIT.
 */

type Kind = 'OPENING' | 'BET' | 'WIN' | 'LOSS' | 'REFUND' | 'ROLLBACK';
type Status = 'PENDING_REFERENCE' | 'PROCESSED' | 'REJECTED' | 'FAILED';
type Direction = 'DEBIT' | 'CREDIT';

interface TransactionRowOptions {
  readonly wallet: WalletRow;
  readonly kind: Kind;
  readonly amount: string;
  readonly status?: Status;
  readonly currency?: string;
  readonly providerId?: string;
  readonly externalId?: string;
  readonly idempotencyKey?: string;
  readonly referenceExternalId?: string | null;
  readonly referenceTransactionId?: string | null;
  readonly failureCode?: string | null;
}

interface LedgerRowOptions {
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: Direction;
  readonly amount: string;
  readonly before: string;
  readonly after: string;
  readonly version: number;
  readonly currency?: string;
}

const PROVIDER = `provider-${Date.now().toString(36)}`;

async function insertTransactionRow(sql: SQL, options: TransactionRowOptions): Promise<string> {
  const id = Bun.randomUUIDv7();
  const status = options.status ?? 'PROCESSED';
  const externalId = options.externalId ?? `ext-${id}`;
  const requiresReference = options.kind === 'REFUND' || options.kind === 'ROLLBACK';
  const referenceExternalId =
    options.referenceExternalId === undefined ? (requiresReference ? `ref-${id}` : null) : options.referenceExternalId;
  const failed = status === 'REJECTED' || status === 'FAILED';
  const failureCode =
    options.failureCode === undefined ? (failed ? 'INSUFFICIENT_FUNDS' : null) : options.failureCode;
  await sql`
    INSERT INTO wager_transactions (
      id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id,
      game_id, kind, amount, currency, reference_external_transaction_id, reference_transaction_id, status,
      failure_code, next_reference_attempt_at, created_at, updated_at, processed_at)
    VALUES (
      ${id}, ${options.providerId ?? PROVIDER}, ${externalId}, ${options.idempotencyKey ?? `${PROVIDER}:${externalId}`},
      ${fixtureHash(id)}, ${options.wallet.walletId}, ${options.wallet.playerId}, 'round-1', 'game-1', ${options.kind},
      ${options.amount}, ${options.currency ?? options.wallet.currency}, ${referenceExternalId},
      ${options.referenceTransactionId ?? null}, ${status}, ${failureCode},
      ${status === 'PENDING_REFERENCE' ? new Date() : null}, now(), now(), ${status === 'PROCESSED' ? new Date() : null})`;
  return id;
}

async function insertLedgerRow(sql: SQL, options: LedgerRowOptions): Promise<string> {
  const id = Bun.randomUUIDv7();
  await sql`
    INSERT INTO wallet_ledger_entries (
      id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, wallet_version, created_at)
    VALUES (
      ${id}, ${options.walletId}, ${options.transactionId}, ${options.direction}, ${options.amount},
      ${options.currency ?? 'BRL'}, ${options.before}, ${options.after}, ${options.version}, now())`;
  return id;
}

/** A complete, consistent balance movement: PROCESSED transaction + wallet update + ledger entry. */
async function applyMovement(
  sql: SQL,
  wallet: WalletRow,
  movement: { kind: Kind; direction: Direction; amount: string; before: string; after: string; version: number },
): Promise<string> {
  return sql.begin(async (tx) => {
    const transactionId = await insertTransactionRow(tx, { wallet, kind: movement.kind, amount: movement.amount });
    await tx`UPDATE wallets SET balance = ${movement.after}, version = ${movement.version}, updated_at = now()
              WHERE id = ${wallet.walletId}`;
    await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, ...movement });
    return transactionId;
  });
}

async function expectViolation(operation: PromiseLike<unknown>, expected: { sqlState: string; constraint: string }) {
  const error = await Promise.resolve(operation).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (error === undefined) throw new Error(`expected ${expected.constraint} (${expected.sqlState}) to be violated`);
  expect({ sqlState: sqlState(error), constraint: violatedConstraint(error) }).toEqual(expected);
}

const CHECK = '23514';
const UNIQUE = '23505';
const FOREIGN_KEY = '23503';
const RESTRICT = '23001';

describe('database guarantees (direct SQL)', () => {
  beforeAll(() => ensureTestDatabase(), 60_000);

  describe('wallets', () => {
    test('a consistent wallet with an opening credit is accepted', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        const [row] = await sql<{ balance: string; version: number }[]>`
          SELECT balance::text AS balance, version FROM wallets WHERE id = ${wallet.walletId}`;
        expect(row).toEqual({ balance: '100.00', version: 1 });
      });
    });

    test('the balance can never be negative', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql);
        await expectViolation(sql`UPDATE wallets SET balance = -0.01 WHERE id = ${wallet.walletId}`, {
          sqlState: CHECK,
          constraint: 'ck_wallets_balance_non_negative',
        });
        await expectViolation(
          sql`INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
              VALUES (${Bun.randomUUIDv7()}, ${Bun.randomUUIDv7()}, 'BRL', -5.00, 1, now(), now())`,
          { sqlState: CHECK, constraint: 'ck_wallets_balance_non_negative' },
        );
      });
    });

    test('a player has at most one wallet per currency', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { currency: 'BRL' });
        await expectViolation(createWalletRow(sql, { playerId: wallet.playerId, currency: 'BRL' }), {
          sqlState: UNIQUE,
          constraint: 'uq_wallets_player_currency',
        });
        const other = await createWalletRow(sql, { playerId: wallet.playerId, currency: 'USD' });
        expect(other.currency).toBe('USD');
      });
    });

    test('wallets are never deleted and keep their owner and currency', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql);
        await expectViolation(sql`DELETE FROM wallets WHERE id = ${wallet.walletId}`, {
          sqlState: RESTRICT,
          constraint: 'wallets_no_delete',
        });
        await expectViolation(sql`TRUNCATE wallets CASCADE`, { sqlState: RESTRICT, constraint: 'wallets_no_delete' });
        await expectViolation(sql`UPDATE wallets SET currency = 'USD' WHERE id = ${wallet.walletId}`, {
          sqlState: RESTRICT,
          constraint: 'wallets_identity_guard',
        });
        await expectViolation(sql`UPDATE wallets SET player_id = ${Bun.randomUUIDv7()} WHERE id = ${wallet.walletId}`, {
          sqlState: RESTRICT,
          constraint: 'wallets_identity_guard',
        });
      });
    });

    test('a balance change without its ledger entry is rejected at COMMIT', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        await expectViolation(
          sql.begin(async (tx) => {
            await tx`UPDATE wallets SET balance = balance + 10, version = version + 1 WHERE id = ${wallet.walletId}`;
          }),
          { sqlState: CHECK, constraint: 'wallet_ledger_consistency' },
        );
        await expectViolation(
          sql.begin(async (tx) => {
            await tx`UPDATE wallets SET balance = 90.00 WHERE id = ${wallet.walletId}`;
          }),
          { sqlState: CHECK, constraint: 'wallet_ledger_consistency' },
        );
        await expectViolation(
          sql`INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
              VALUES (${Bun.randomUUIDv7()}, ${Bun.randomUUIDv7()}, 'BRL', 10.00, 1, now(), now())`,
          { sqlState: CHECK, constraint: 'wallet_ledger_consistency' },
        );
        const [row] = await sql<{ balance: string }[]>`SELECT balance::text AS balance FROM wallets WHERE id = ${wallet.walletId}`;
        expect(row?.balance).toBe('100.00');
      });
    });
  });

  describe('ledger', () => {
    test('consistent movements are accepted, including the first one of a zero-balance wallet', async () => {
      await withAdminSql(async (sql) => {
        const funded = await createWalletRow(sql, { initialBalance: '100.00' });
        await applyMovement(sql, funded, { kind: 'BET', direction: 'DEBIT', amount: '30.00', before: '100.00', after: '70.00', version: 2 });
        await applyMovement(sql, funded, { kind: 'WIN', direction: 'CREDIT', amount: '5.50', before: '70.00', after: '75.50', version: 3 });

        const empty = await createWalletRow(sql);
        await applyMovement(sql, empty, { kind: 'WIN', direction: 'CREDIT', amount: '12.00', before: '0.00', after: '12.00', version: 2 });

        const rows = await sql<{ id: string; balance: string; version: number }[]>`
          SELECT id::text AS id, balance::text AS balance, version FROM wallets
           WHERE id IN (${funded.walletId}, ${empty.walletId})`;
        expect(new Map(rows.map((row) => [row.id, [row.balance, row.version]]))).toEqual(
          new Map([
            [funded.walletId, ['75.50', 3]],
            [empty.walletId, ['12.00', 2]],
          ]),
        );
      });
    });

    test('entries can never be updated, deleted or truncated', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '50.00' });
        const expected = { sqlState: RESTRICT, constraint: 'ledger_append_only' };
        await expectViolation(sql`UPDATE wallet_ledger_entries SET created_at = now() WHERE wallet_id = ${wallet.walletId}`, expected);
        await expectViolation(sql`DELETE FROM wallet_ledger_entries WHERE wallet_id = ${wallet.walletId}`, expected);
        await expectViolation(sql`TRUNCATE wallet_ledger_entries`, expected);
      });
    });

    test('an entry must be arithmetically balanced', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'BET', amount: '10.00' });
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '100.00', after: '95.00', version: 2 });
          }),
          { sqlState: CHECK, constraint: 'ck_ledger_balanced' },
        );
      });
    });

    test('an entry must use the currency of its wallet', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00', currency: 'BRL' });
        await expectViolation(
          sql.begin(async (tx) => {
            // The transaction itself may carry another currency (it would be REJECTED by the policy).
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'BET', amount: '10.00', currency: 'USD' });
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '100.00', after: '90.00', version: 2, currency: 'USD' });
          }),
          { sqlState: FOREIGN_KEY, constraint: 'fk_ledger_wallet_currency' },
        );
      });
    });

    test('an entry must carry the amount (and wallet) of its transaction', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'BET', amount: '25.00' });
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '100.00', after: '90.00', version: 2 });
          }),
          { sqlState: FOREIGN_KEY, constraint: 'fk_ledger_transaction' },
        );
        const other = await createWalletRow(sql, { initialBalance: '100.00' });
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'BET', amount: '10.00' });
            await insertLedgerRow(tx, { walletId: other.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '100.00', after: '90.00', version: 2 });
          }),
          { sqlState: FOREIGN_KEY, constraint: 'fk_ledger_transaction' },
        );
      });
    });

    test('a transaction has at most one ledger entry', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        const transactionId = await applyMovement(sql, wallet, { kind: 'BET', direction: 'DEBIT', amount: '10.00', before: '100.00', after: '90.00', version: 2 });
        await expectViolation(
          sql.begin(async (tx) => {
            await tx`UPDATE wallets SET balance = 80.00, version = 3 WHERE id = ${wallet.walletId}`;
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '90.00', after: '80.00', version: 3 });
          }),
          { sqlState: UNIQUE, constraint: 'uq_ledger_transaction' },
        );
      });
    });

    test('versions are unique and gapless per wallet', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'BET', amount: '10.00' });
            await tx`UPDATE wallets SET balance = 90.00, version = 3 WHERE id = ${wallet.walletId}`;
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '100.00', after: '90.00', version: 3 });
          }),
          { sqlState: CHECK, constraint: 'ledger_chain_integrity' },
        );
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'WIN', amount: '10.00' });
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'CREDIT', amount: '10.00', before: '0.00', after: '10.00', version: 1 });
          }),
          { sqlState: UNIQUE, constraint: 'uq_ledger_wallet_version' },
        );
      });
    });

    test('each entry continues the balance of the previous version, and its successor continues it', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'WIN', amount: '10.00' });
            await tx`UPDATE wallets SET balance = 60.00, version = 2 WHERE id = ${wallet.walletId}`;
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'CREDIT', amount: '10.00', before: '50.00', after: '60.00', version: 2 });
          }),
          { sqlState: CHECK, constraint: 'ledger_chain_integrity' },
        );

        // A zero-balance wallet starts its ledger at version 2; a late version-1 entry would break the chain.
        const empty = await createWalletRow(sql);
        await applyMovement(sql, empty, { kind: 'WIN', direction: 'CREDIT', amount: '20.00', before: '0.00', after: '20.00', version: 2 });
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet: empty, kind: 'WIN', amount: '5.00' });
            await insertLedgerRow(tx, { walletId: empty.walletId, transactionId, direction: 'CREDIT', amount: '5.00', before: '0.00', after: '5.00', version: 1 });
          }),
          { sqlState: CHECK, constraint: 'ledger_chain_integrity' },
        );
      });
    });

    test('an entry without the matching wallet update is rejected at COMMIT', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'BET', amount: '10.00' });
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '100.00', after: '90.00', version: 2 });
          }),
          { sqlState: CHECK, constraint: 'ledger_chain_integrity' },
        );
        // Same disagreement, wallet written first: the wallet-side check (queued first) reports it.
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'BET', amount: '10.00' });
            await tx`UPDATE wallets SET balance = 85.00, version = 2 WHERE id = ${wallet.walletId}`;
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '100.00', after: '90.00', version: 2 });
          }),
          { sqlState: CHECK, constraint: 'wallet_ledger_consistency' },
        );
        // Ledger written first: the entry-side check reports it.
        await expectViolation(
          sql.begin(async (tx) => {
            const transactionId = await insertTransactionRow(tx, { wallet, kind: 'BET', amount: '10.00' });
            await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'DEBIT', amount: '10.00', before: '100.00', after: '90.00', version: 2 });
            await tx`UPDATE wallets SET balance = 85.00, version = 2 WHERE id = ${wallet.walletId}`;
          }),
          { sqlState: CHECK, constraint: 'ledger_chain_integrity' },
        );
      });
    });

    test('only PROCESSED transactions can move the balance', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '100.00' });
        for (const status of ['REJECTED', 'PENDING_REFERENCE'] as const) {
          await expectViolation(
            sql.begin(async (tx) => {
              const transactionId = await insertTransactionRow(tx, { wallet, kind: 'WIN', amount: '10.00', status, referenceExternalId: 'bet-1' });
              await tx`UPDATE wallets SET balance = 110.00, version = 2 WHERE id = ${wallet.walletId}`;
              await insertLedgerRow(tx, { walletId: wallet.walletId, transactionId, direction: 'CREDIT', amount: '10.00', before: '100.00', after: '110.00', version: 2 });
            }),
            { sqlState: CHECK, constraint: 'ledger_chain_integrity' },
          );
        }
      });
    });
  });

  describe('wager transactions', () => {
    test('idempotency key and external id are unique per provider', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql);
        const externalId = `ext-${Bun.randomUUIDv7()}`;
        await insertTransactionRow(sql, { wallet, kind: 'LOSS', amount: '0.00', externalId, idempotencyKey: `key-${externalId}` });
        await expectViolation(
          insertTransactionRow(sql, { wallet, kind: 'LOSS', amount: '0.00', idempotencyKey: `key-${externalId}` }),
          { sqlState: UNIQUE, constraint: 'uq_wager_tx_provider_idempotency' },
        );
        await expectViolation(insertTransactionRow(sql, { wallet, kind: 'LOSS', amount: '0.00', externalId }), {
          sqlState: UNIQUE,
          constraint: 'uq_wager_tx_provider_external',
        });
        // Other providers have their own namespace.
        await insertTransactionRow(sql, { wallet, kind: 'LOSS', amount: '0.00', externalId, idempotencyKey: `key-${externalId}`, providerId: `${PROVIDER}-b` });
      });
    });

    test('a reference is reversed at most once (REFUND and ROLLBACK combined)', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql);
        const bet = await insertTransactionRow(sql, { wallet, kind: 'BET', amount: '10.00' });
        await insertTransactionRow(sql, { wallet, kind: 'REFUND', amount: '10.00', referenceTransactionId: bet });
        await expectViolation(insertTransactionRow(sql, { wallet, kind: 'ROLLBACK', amount: '10.00', referenceTransactionId: bet }), {
          sqlState: UNIQUE,
          constraint: 'uq_wager_tx_single_reversal',
        });
        // A rejected second reversal stays auditable.
        await insertTransactionRow(sql, { wallet, kind: 'ROLLBACK', amount: '10.00', status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED' });
      });
    });

    test('a wallet has at most one OPENING transaction', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '10.00' });
        await expectViolation(insertTransactionRow(sql, { wallet, kind: 'OPENING', amount: '10.00' }), {
          sqlState: UNIQUE,
          constraint: 'uq_wager_tx_opening_per_wallet',
        });
      });
    });

    test('row-level rules of the state machine are checked', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql);
        const cases: Array<[TransactionRowOptions, string]> = [
          [{ wallet, kind: 'BET', amount: '0.00' }, 'ck_wager_tx_amount'],
          [
            { wallet, kind: 'REFUND', amount: '5.00', referenceExternalId: null, status: 'PENDING_REFERENCE' },
            'ck_wager_tx_reference_required',
          ],
          [{ wallet, kind: 'BET', amount: '5.00', referenceExternalId: 'other' }, 'ck_wager_tx_reference_forbidden'],
          [{ wallet, kind: 'ROLLBACK', amount: '5.00' }, 'ck_wager_tx_processed_reversal_resolved'],
          [{ wallet, kind: 'LOSS', amount: '0.00', status: 'REJECTED', failureCode: null }, 'ck_wager_tx_failure_code'],
          [{ wallet, kind: 'LOSS', amount: '0.00', failureCode: 'INSUFFICIENT_FUNDS' }, 'ck_wager_tx_failure_code'],
          [{ wallet, kind: 'BET', amount: '1.00', currency: 'brl' }, 'ck_wager_tx_currency'],
        ];
        for (const [options, constraint] of cases) {
          await expectViolation(insertTransactionRow(sql, options), { sqlState: CHECK, constraint });
        }
        const selfReferencing = Bun.randomUUIDv7();
        await expectViolation(
          sql`INSERT INTO wager_transactions (
                id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id,
                game_id, kind, amount, currency, reference_external_transaction_id, reference_transaction_id, status,
                created_at, updated_at, processed_at)
              VALUES (${selfReferencing}, ${PROVIDER}, ${`ext-${selfReferencing}`}, ${`key-${selfReferencing}`},
                ${fixtureHash(selfReferencing)}, ${wallet.walletId}, ${wallet.playerId}, 'round-1', 'game-1', 'WIN', 1.00,
                'BRL', 'bet-x', ${selfReferencing}, 'PROCESSED', now(), now(), now())`,
          { sqlState: CHECK, constraint: 'ck_wager_tx_no_self_reference' },
        );
      });
    });

    test('terminal transactions are immutable', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '10.00' });
        const expected = { sqlState: RESTRICT, constraint: 'wager_tx_state_guard' };
        await expectViolation(sql`UPDATE wager_transactions SET updated_at = now() WHERE id = ${wallet.openingTransactionId}`, expected);
        const rejected = await insertTransactionRow(sql, { wallet, kind: 'BET', amount: '50.00', status: 'REJECTED' });
        await expectViolation(
          sql`UPDATE wager_transactions SET status = 'PROCESSED', failure_code = NULL, processed_at = now() WHERE id = ${rejected}`,
          expected,
        );
      });
    });

    test('business columns are immutable and PENDING_REFERENCE never goes back to PENDING', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql);
        const pending = await insertTransactionRow(sql, { wallet, kind: 'REFUND', amount: '10.00', status: 'PENDING_REFERENCE' });
        const expected = { sqlState: RESTRICT, constraint: 'wager_tx_state_guard' };
        await expectViolation(sql`UPDATE wager_transactions SET amount = 99.00 WHERE id = ${pending}`, expected);
        await expectViolation(sql`UPDATE wager_transactions SET idempotency_key = 'changed' WHERE id = ${pending}`, expected);
        await expectViolation(
          sql`UPDATE wager_transactions SET status = 'PENDING', next_reference_attempt_at = NULL WHERE id = ${pending}`,
          expected,
        );
        // Attempts only grow: the guard fires before the CHECK (reference_attempts >= 0) is evaluated.
        await expectViolation(sql`UPDATE wager_transactions SET reference_attempts = -1 WHERE id = ${pending}`, expected);

        // The processing state itself may evolve.
        await sql`UPDATE wager_transactions
                     SET reference_attempts = 1, next_reference_attempt_at = now() + interval '1 minute', updated_at = now()
                   WHERE id = ${pending}`;
        await sql`UPDATE wager_transactions
                     SET status = 'REJECTED', failure_code = 'REFERENCE_NOT_FOUND', next_reference_attempt_at = NULL
                   WHERE id = ${pending}`;
        await expectViolation(sql`UPDATE wager_transactions SET reference_attempts = 2 WHERE id = ${pending}`, expected);
      });
    });

    test('transactions are never deleted', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '10.00' });
        const expected = { sqlState: RESTRICT, constraint: 'wager_tx_state_guard' };
        await expectViolation(sql`DELETE FROM wager_transactions WHERE id = ${wallet.openingTransactionId}`, expected);
        await expectViolation(sql`TRUNCATE wager_transactions CASCADE`, expected);
      });
    });
  });

  describe('outbox and reconciliations', () => {
    async function insertOutboxRow(sql: SQL): Promise<string> {
      const id = Bun.randomUUIDv7();
      await sql`
        INSERT INTO outbox_messages (id, aggregate_id, partition_key, event_type, event_version, payload, occurred_at, next_attempt_at)
        VALUES (${id}, ${id}, ${id}, 'WalletOpened', 1, ${{ eventId: id, data: { a: 1 } }}, now(), now())`;
      return id;
    }

    test('the event of an outbox message is immutable; only its delivery state changes, once', async () => {
      await withAdminSql(async (sql) => {
        const id = await insertOutboxRow(sql);
        const expected = { sqlState: RESTRICT, constraint: 'outbox_immutable' };
        await expectViolation(sql`UPDATE outbox_messages SET payload = '{"tampered": true}' WHERE id = ${id}`, expected);
        await expectViolation(sql`UPDATE outbox_messages SET event_type = 'Other' WHERE id = ${id}`, expected);
        await expectViolation(sql`DELETE FROM outbox_messages WHERE id = ${id}`, expected);
        await expectViolation(sql`TRUNCATE outbox_messages`, expected);
        await expectViolation(sql`UPDATE outbox_messages SET next_attempt_at = NULL WHERE id = ${id}`, {
          sqlState: CHECK,
          constraint: 'ck_outbox_schedule',
        });

        await sql`UPDATE outbox_messages SET attempts = 1, last_error = 'broker down', next_attempt_at = now() WHERE id = ${id}`;
        await sql`UPDATE outbox_messages SET published_at = now(), next_attempt_at = NULL, last_error = NULL WHERE id = ${id}`;
        await expectViolation(sql`UPDATE outbox_messages SET published_at = NULL, next_attempt_at = now() WHERE id = ${id}`, expected);
        await expectViolation(sql`UPDATE outbox_messages SET published_at = now() + interval '1 second' WHERE id = ${id}`, expected);
        // Published messages may be pruned.
        await sql`DELETE FROM outbox_messages WHERE id = ${id}`;
      });
    });

    test('reconciliation results are append-only and arithmetically consistent', async () => {
      await withAdminSql(async (sql) => {
        const wallet = await createWalletRow(sql, { initialBalance: '10.00' });
        const insert = (difference: string) => {
          const id = Bun.randomUUIDv7();
          return {
            id,
            query: sql`
              INSERT INTO wallet_reconciliations (
                id, wallet_id, currency, stored_balance, calculated_balance, difference, consistent, checked_entries,
                wallet_version, issues, checked_at)
              VALUES (${id}, ${wallet.walletId}, 'BRL', 10.00, 12.50, ${difference}, false, 1, 1, '["BALANCE_MISMATCH"]', now())`,
          };
        };
        await expectViolation(insert('2.50').query, { sqlState: CHECK, constraint: 'ck_reconciliation_difference' });
        const valid = insert('-2.50');
        await valid.query;
        const expected = { sqlState: RESTRICT, constraint: 'reconciliation_append_only' };
        await expectViolation(sql`UPDATE wallet_reconciliations SET consistent = true WHERE id = ${valid.id}`, expected);
        await expectViolation(sql`DELETE FROM wallet_reconciliations WHERE id = ${valid.id}`, expected);
      });
    });
  });
});
