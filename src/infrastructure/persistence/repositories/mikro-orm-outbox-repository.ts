import { type QueryResult } from '@mikro-orm/core';
import { type EntityManager } from '@mikro-orm/postgresql';
import { PermanentInfrastructureError } from '../../../application/errors';
import { type OutboxRepository, type OutboxStats } from '../../../application/ports/repositories';
import { OutboxMessage } from '../../../domain/messaging/outbox-message';
import { toOutboxMessage, toOutboxMessageRecord } from '../mappers/outbox-message-mapper';
import { OutboxMessageRecord } from '../records/outbox-message-record';
import { requirePositiveInteger } from './arguments';

const STATS_SQL = `
  SELECT count(*)::int AS pending,
         coalesce(extract(epoch FROM (?::timestamptz - min(occurred_at))), 0)::float8 AS oldest_age_seconds
    FROM outbox_messages
   WHERE published_at IS NULL`;

/**
 * Bounded scan of the due index per claim, relative to the batch size (10k rows
 * for the default batch of 50): keeps the claim cheap however large the backlog is.
 */
const DUE_WINDOW_FACTOR = 200;

/**
 * Due messages examined for partition locks per claim, relative to the batch size:
 * wide enough for a relay to find wallets other relays are not publishing (e.g.
 * behind a hot wallet).
 */
const CANDIDATE_WINDOW_FACTOR = 20;

interface StatsRow {
  readonly pending: number;
  readonly oldest_age_seconds: number;
}

/** Transactional outbox of one SQL transaction. */
export class MikroOrmOutboxRepository implements OutboxRepository {
  constructor(private readonly em: EntityManager) {}

  async add(messages: readonly OutboxMessage[]): Promise<void> {
    if (messages.length === 0) return;
    await this.em.insertMany(messages.map(toOutboxMessageRecord));
  }

  /**
   * Claims a batch of due messages, exclusively per partition (wallet), in `seq`
   * order (assigned by PostgreSQL at INSERT, under the wallet lock: commit order
   * within a wallet, independent of instance clocks).
   *
   * 1. `due`: a bounded prefix of the due-index range (next_attempt_at, seq), so the
   *    cost of a claim does not grow with the size of the backlog;
   * 2. `ranked` / `candidates`: that window reordered partition by partition (the
   *    partition with the oldest pending message first, then its messages in order),
   *    with at most one batch per partition so a backlogged hot wallet cannot fill
   *    the whole window;
   * 3. `claimed`: walks the candidates in that order and keeps a message only if
   *    this relay holds, or now obtains, the transaction-scoped advisory lock of its
   *    partition (`pg_try_advisory_xact_lock` never waits and is re-entrant within
   *    the transaction). The CTE is materialized because the function is volatile,
   *    and its LIMIT stops the walk once the batch is full: a relay fills its batch
   *    from as few partitions as possible and only locks partitions it publishes;
   * 4. those rows `FOR UPDATE SKIP LOCKED`, repeating the due predicate on the
   *    locked relation: under READ COMMITTED the row is re-checked against its
   *    latest version, which drops rows another relay published after this
   *    statement's snapshot was taken.
   *
   * Two relays therefore never publish the same wallet at the same time, which
   * keeps the per-wallet order of the event stream; different wallets are still
   * published in parallel. The locks are released at COMMIT, after the delivery
   * state is recorded. A message waiting for a retry does not block newer ones of
   * its wallet (no head-of-line blocking, so a poison event never stalls a wallet):
   * only a failed-and-retried event can arrive after newer events of its wallet.
   */
  async lockDueBatch(now: Date, limit: number): Promise<OutboxMessage[]> {
    const batchSize = requirePositiveInteger(limit, 'limit');
    const rows = await this.em.execute<Array<{ id: string }>>(
      `WITH due AS MATERIALIZED (
         SELECT id, partition_key, seq
           FROM outbox_messages
          WHERE published_at IS NULL AND next_attempt_at <= ?::timestamptz
          ORDER BY next_attempt_at, seq
          LIMIT ?::int
       ), ranked AS (
         SELECT id, partition_key,
                min(seq) OVER by_partition AS head_seq,
                row_number() OVER (by_partition ORDER BY seq) AS position
           FROM due
         WINDOW by_partition AS (PARTITION BY partition_key)
       ), candidates AS (
         SELECT id, partition_key
           FROM ranked
          WHERE position <= ?::int
          ORDER BY head_seq, position
          LIMIT ?::int
       ), claimed AS (
         SELECT id
           FROM candidates
          WHERE pg_try_advisory_xact_lock(hashtextextended('outbox-partition:' || partition_key, 0))
          LIMIT ?::int
       )
       SELECT o.id
         FROM outbox_messages o
         JOIN claimed c ON c.id = o.id
        WHERE o.published_at IS NULL AND o.next_attempt_at <= ?::timestamptz
        ORDER BY o.seq
          FOR UPDATE OF o SKIP LOCKED`,
      [now, batchSize * DUE_WINDOW_FACTOR, batchSize, batchSize * CANDIDATE_WINDOW_FACTOR, batchSize, now],
    );
    if (rows.length === 0) return [];
    const records = await this.em.find(
      OutboxMessageRecord,
      { id: { $in: rows.map((row) => row.id) } },
      { disableIdentityMap: true },
    );
    // Keep the claim's `seq` order (the reload has no ordering guarantee).
    const position = new Map(rows.map((row, index) => [row.id, index]));
    records.sort((left, right) => (position.get(left.id) ?? 0) - (position.get(right.id) ?? 0));
    return records.map(toOutboxMessage);
  }

  /** Records attempts, schedule, publication and last error of a whole batch in one statement. */
  async saveDeliveryState(messages: readonly OutboxMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const rows = messages.map(() => '(?::uuid, ?::integer, ?::timestamptz, ?::timestamptz, ?::varchar)').join(', ');
    const params = messages.flatMap((message) => [
      message.id,
      message.attempts,
      message.nextAttemptAt ?? null,
      message.publishedAt ?? null,
      message.lastError ?? null,
    ]);
    const result = await this.em.execute<QueryResult>(
      `UPDATE outbox_messages AS o
          SET attempts = v.attempts,
              next_attempt_at = v.next_attempt_at,
              published_at = v.published_at,
              last_error = v.last_error
         FROM (VALUES ${rows}) AS v (id, attempts, next_attempt_at, published_at, last_error)
        WHERE o.id = v.id`,
      params,
      'run',
    );
    if (result.affectedRows !== messages.length) {
      throw new PermanentInfrastructureError(
        `Outbox delivery state matched ${result.affectedRows} of ${messages.length} messages`,
      );
    }
  }

  async stats(now: Date): Promise<OutboxStats> {
    const [row] = await this.em.execute<StatsRow[]>(STATS_SQL, [now]);
    return {
      pending: row?.pending ?? 0,
      oldestPendingAgeSeconds: Math.max(0, row?.oldest_age_seconds ?? 0),
    };
  }
}
