import { expect } from 'bun:test';
import { fromMinorUnits, toMinorUnits, waitForCondition, withAdminSql } from '../../support/database';
import type { AppInstance } from '../../support/instances';
import { queueDepth } from '../../support/sqs';
import { reconcile } from './api';

/*
 * Read-back of the shared PostgreSQL state (as the superuser, bypassing the
 * application) and the end-of-test invariants of the multi-process suite.
 */

export interface WalletState {
  readonly id: string;
  readonly balance: string;
  readonly version: number;
}

export interface TransactionState {
  readonly id: string;
  readonly provider_id: string;
  readonly external_transaction_id: string;
  readonly idempotency_key: string;
  readonly wallet_id: string;
  readonly kind: string;
  readonly status: string;
  readonly failure_code: string | null;
  readonly amount: string;
  readonly reference_transaction_id: string | null;
  readonly result_balance_amount: string | null;
}

export interface LedgerEntryState {
  readonly id: string;
  readonly wallet_id: string;
  readonly transaction_id: string;
  readonly direction: 'DEBIT' | 'CREDIT';
  readonly amount: string;
  readonly balance_before: string;
  readonly balance_after: string;
  readonly wallet_version: number;
}

export interface OutboxState {
  readonly id: string;
  readonly partition_key: string;
  readonly event_type: string;
  readonly published: boolean;
  readonly attempts: number;
  /** jsonb rendered as text by PostgreSQL. */
  readonly payload: string;
}

export async function walletsOf(walletIds: readonly string[]): Promise<Map<string, WalletState>> {
  const rows = await withAdminSql(
    (sql) => sql<WalletState[]>`
      SELECT id::text AS id, balance::text AS balance, version
        FROM wallets
       WHERE id = ANY(${sql.array([...walletIds], 'UUID')})`,
  );
  return new Map(rows.map((row) => [row.id, row]));
}

export async function walletOf(walletId: string): Promise<WalletState> {
  const wallet = (await walletsOf([walletId])).get(walletId);
  if (wallet === undefined) throw new Error(`wallet ${walletId} not found`);
  return wallet;
}

/** Provider transactions (OPENING excluded) of the wallets. */
export function transactionsOf(walletIds: readonly string[]): Promise<TransactionState[]> {
  return withAdminSql(
    (sql) => sql<TransactionState[]>`
      SELECT id::text AS id, provider_id, external_transaction_id, idempotency_key, wallet_id::text AS wallet_id,
             kind, status, failure_code, amount::text AS amount,
             reference_transaction_id::text AS reference_transaction_id,
             result_balance_amount::text AS result_balance_amount
        FROM wager_transactions
       WHERE wallet_id = ANY(${sql.array([...walletIds], 'UUID')})
         AND kind <> 'OPENING'
       ORDER BY created_at, id`,
  );
}

export function ledgerOf(walletIds: readonly string[]): Promise<LedgerEntryState[]> {
  return withAdminSql(
    (sql) => sql<LedgerEntryState[]>`
      SELECT l.id::text AS id, l.wallet_id::text AS wallet_id, l.transaction_id::text AS transaction_id,
             l.direction, l.amount::text AS amount, l.balance_before::text AS balance_before,
             l.balance_after::text AS balance_after, l.wallet_version
        FROM wallet_ledger_entries l
       WHERE l.wallet_id = ANY(${sql.array([...walletIds], 'UUID')})
       ORDER BY l.wallet_id, l.wallet_version`,
  );
}

/** Ledger entries of the provider transactions of the wallets (the OPENING credit excluded). */
export async function movementsOf(walletIds: readonly string[]): Promise<LedgerEntryState[]> {
  const openings = await withAdminSql(
    (sql) => sql<{ id: string }[]>`
      SELECT id::text AS id FROM wager_transactions
       WHERE wallet_id = ANY(${sql.array([...walletIds], 'UUID')}) AND kind = 'OPENING'`,
  );
  const opening = new Set(openings.map((row) => row.id));
  return (await ledgerOf(walletIds)).filter((entry) => !opening.has(entry.transaction_id));
}

/** Inbox rows of the wager consumer for the given envelope message ids. */
export function inboxRowsOf(messageIds: readonly string[]): Promise<Array<{ message_id: string; consumer_name: string }>> {
  return withAdminSql(
    (sql) => sql<Array<{ message_id: string; consumer_name: string }>>`
      SELECT message_id, consumer_name
        FROM inbox_messages
       WHERE message_id = ANY(${sql.array([...messageIds], 'TEXT')})`,
  );
}

/** Outbox rows of the wallets (every event is partitioned by wallet id). */
export function outboxOf(walletIds: readonly string[]): Promise<OutboxState[]> {
  return withAdminSql(
    (sql) => sql<OutboxState[]>`
      SELECT id::text AS id, partition_key, event_type, published_at IS NOT NULL AS published, attempts,
             payload::text AS payload
        FROM outbox_messages
       WHERE partition_key = ANY(${sql.array([...walletIds], 'TEXT')})
       ORDER BY occurred_at, id`,
  );
}

export async function countUnsettled(walletIds: readonly string[]): Promise<number> {
  const [row] = await withAdminSql(
    (sql) => sql<{ unsettled: number }[]>`
      SELECT count(*)::int AS unsettled
        FROM wager_transactions
       WHERE wallet_id = ANY(${sql.array([...walletIds], 'UUID')})
         AND status IN ('PENDING', 'PENDING_REFERENCE')`,
  );
  return row?.unsettled ?? 0;
}

export async function countUnpublished(walletIds: readonly string[]): Promise<number> {
  const [row] = await withAdminSql(
    (sql) => sql<{ unpublished: number }[]>`
      SELECT count(*)::int AS unpublished
        FROM outbox_messages
       WHERE partition_key = ANY(${sql.array([...walletIds], 'TEXT')})
         AND published_at IS NULL`,
  );
  return row?.unpublished ?? 0;
}

// ---- waiting --------------------------------------------------------------------

export function waitUntil(
  condition: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 30_000,
  intervalMs = 100,
): Promise<void> {
  return waitForCondition(condition, description, { timeoutMs, intervalMs });
}

/** Waits until the queue holds nothing: no visible, in-flight or delayed message (twice in a row). */
export async function waitForEmptyQueue(queueUrl: string, timeoutMs = 60_000): Promise<void> {
  let emptyBefore = false;
  await waitUntil(
    async () => {
      const depth = await queueDepth(queueUrl);
      const empty = depth.visible + depth.inFlight + depth.delayed === 0;
      const settled = empty && emptyBefore;
      emptyBefore = empty;
      return settled;
    },
    `queue ${queueUrl} to be empty`,
    timeoutMs,
    250,
  );
}

/**
 * Waits until the work of these wallets is fully settled: the wager queue is
 * empty, no transaction is PENDING/PENDING_REFERENCE and every outbox event of
 * the wallets is published.
 */
export async function waitForSettlement(
  walletIds: readonly string[],
  queueUrl: string | undefined,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(deadline - Date.now(), 1_000);
  if (queueUrl !== undefined) await waitForEmptyQueue(queueUrl, remaining());
  await waitUntil(async () => (await countUnsettled(walletIds)) === 0, 'no PENDING/PENDING_REFERENCE transaction', remaining());
  await waitUntil(async () => (await countUnpublished(walletIds)) === 0, 'every outbox event published', remaining());
}

// ---- invariants -------------------------------------------------------------------

/**
 * Identity and bookkeeping invariants for a set of wallets (each test then ends
 * with assertLedgerConsistency, the final invariant of the challenge):
 * - one transaction per (provider, idempotency key) and per (provider, external id);
 * - a ledger entry exists exactly for the PROCESSED transactions that move the
 *   balance (every kind but LOSS), and there is at most one per transaction;
 * - no REFUND/ROLLBACK reverses the same transaction twice.
 */
export async function assertWalletInvariants(walletIds: readonly string[]): Promise<void> {
  const transactions = await transactionsOf(walletIds);
  const entries = await movementsOf(walletIds);

  const duplicates = (values: readonly string[]): string[] =>
    [...countBy(values).entries()].filter(([, count]) => count > 1).map(([value]) => value);
  expect(duplicates(transactions.map((tx) => `${tx.provider_id}|${tx.idempotency_key}`))).toEqual([]);
  expect(duplicates(transactions.map((tx) => `${tx.provider_id}|${tx.external_transaction_id}`))).toEqual([]);
  expect(duplicates(entries.map((entry) => entry.transaction_id))).toEqual([]);

  const entryByTransaction = new Set(entries.map((entry) => entry.transaction_id));
  const known = new Set(transactions.map((tx) => tx.id));
  const problems: string[] = [];
  for (const tx of transactions) {
    const movesBalance = tx.status === 'PROCESSED' && tx.kind !== 'LOSS';
    if (movesBalance !== entryByTransaction.has(tx.id)) {
      problems.push(`${tx.kind} ${tx.external_transaction_id} (${tx.status}) has ${movesBalance ? 'no' : 'a'} ledger entry`);
    }
  }
  for (const entry of entries) {
    if (!known.has(entry.transaction_id)) problems.push(`ledger entry ${entry.id} has no transaction of these wallets`);
  }
  const reversals = transactions.filter(
    (tx) => tx.status === 'PROCESSED' && (tx.kind === 'REFUND' || tx.kind === 'ROLLBACK'),
  );
  expect(duplicates(reversals.map((tx) => tx.reference_transaction_id ?? 'missing'))).toEqual([]);
  expect(problems).toEqual([]);
}

/**
 * POST /wallets/:id/reconciliation for every wallet, spread over `targets`:
 * the API must report the stored balance equal to the ledger-rebuilt one.
 */
export async function assertReconciled(targets: readonly AppInstance[], walletIds: readonly string[]): Promise<void> {
  const entries = countBy((await ledgerOf(walletIds)).map((entry) => entry.wallet_id));
  const wallets = await walletsOf(walletIds);
  const reports = await Promise.all(
    walletIds.map((walletId, index) => {
      const target = targets[index % targets.length];
      if (target === undefined) throw new Error('no target instance');
      return reconcile(target, walletId);
    }),
  );
  reports.forEach((report, index) => {
    const walletId = walletIds[index] ?? '';
    expect(report.status).toBe(200);
    expect(report.body).toMatchObject({
      walletId,
      consistent: true,
      issues: [],
      difference: { amount: '0.00' },
      storedBalance: { amount: wallets.get(walletId)?.balance },
      calculatedBalance: { amount: wallets.get(walletId)?.balance },
      checkedEntries: entries.get(walletId) ?? 0,
    });
  });
}

// ---- money --------------------------------------------------------------------------

/** Exact sum of two-decimal amounts ("-" allowed). */
export function addAmounts(...amounts: readonly string[]): string {
  return fromMinorUnits(amounts.reduce((total, amount) => total + toMinorUnits(amount), 0n));
}

export function negate(amount: string): string {
  return fromMinorUnits(-toMinorUnits(amount));
}

// ---- metrics ----------------------------------------------------------------------------

/** Sum of the samples of `name` whose labels include `labels` (Prometheus text format). */
export function metricSum(text: string, name: string, labels: Readonly<Record<string, string>> = {}): number {
  let total = 0;
  for (const line of text.split('\n')) {
    const sample = parseSample(line.trim());
    if (sample?.name !== name) continue;
    if (Object.entries(labels).every(([key, value]) => sample.labels.get(key) === value)) total += sample.value;
  }
  return total;
}

interface Sample {
  readonly name: string;
  readonly labels: ReadonlyMap<string, string>;
  readonly value: number;
}

/** `name{label="value",...} 12` or `name 12`; comments and blank lines give undefined. */
function parseSample(line: string): Sample | undefined {
  if (line.length === 0 || line.startsWith('#')) return undefined;
  const brace = line.indexOf('{');
  const space = line.indexOf(' ');
  if (space < 0) return undefined;
  if (brace < 0 || brace > space) {
    return { name: line.slice(0, space), labels: new Map(), value: firstNumber(line.slice(space + 1)) };
  }
  const close = line.indexOf('}', brace);
  if (close < 0) return undefined;
  return {
    name: line.slice(0, brace),
    labels: parseLabels(line.slice(brace + 1, close)),
    value: firstNumber(line.slice(close + 1)),
  };
}

/** `a="x",b="y"`; label values of these metrics never contain quotes (codes, kinds, queue names). */
function parseLabels(text: string): Map<string, string> {
  const labels = new Map<string, string>();
  let rest = text;
  for (;;) {
    const equals = rest.indexOf('="');
    const end = equals < 0 ? -1 : rest.indexOf('"', equals + 2);
    if (end < 0) return labels;
    const key = rest.slice(0, equals).trim();
    labels.set(key.startsWith(',') ? key.slice(1).trim() : key, rest.slice(equals + 2, end));
    rest = rest.slice(end + 1);
  }
}

function firstNumber(text: string): number {
  return Number(text.trim().split(' ')[0]);
}

export async function scrape(target: AppInstance): Promise<string> {
  // Fresh connection: the target may have been restarted since the last scrape.
  const response = await fetch(`${target.url}/metrics`, { signal: AbortSignal.timeout(10_000), keepalive: false });
  return response.text();
}

/** Sum of a metric over every given instance. */
export async function clusterMetric(
  targets: readonly AppInstance[],
  name: string,
  labels: Readonly<Record<string, string>> = {},
): Promise<number> {
  const texts = await Promise.all(targets.map((target) => scrape(target)));
  return texts.reduce((total, text) => total + metricSum(text, name, labels), 0);
}

export function countBy<T>(values: readonly T[]): Map<T, number> {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}
