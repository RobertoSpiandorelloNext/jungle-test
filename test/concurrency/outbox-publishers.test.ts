import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import { assertLedgerConsistency, withAdminSql } from '../support/database';
import type { AppInstance } from '../support/instances';
import { createTestQueues, deleteTestQueues, drainQueue, messageAttribute, type TestQueues } from '../support/sqs';
import { openWallets, submit, wager, type WalletRef } from './support/api';
import { API_ONLY, type ConcurrencyEnvironment, createEnvironment, parseLogLines, runUntilCrash } from './support/environment';
import {
  assertWalletInvariants,
  clusterMetric,
  countBy,
  countUnpublished,
  outboxOf,
  type OutboxState,
  waitUntil,
} from './support/inspect';

/*
 * Challenge §11 and §13 "Concorrência" #6: several publishers over the same
 * outbox, one of which dies after the broker accepted a batch and before it
 * recorded the publication. The batch stays unpublished in the database (its row
 * locks die with the process), the other publishers publish it again with the
 * same eventId, nothing is lost and no event is left unpublished.
 */

const RELAY = 'api,outbox-relay';
const CRASH_BATCH = 40;
let environment: ConcurrencyEnvironment;
let drainQueues: TestQueues | undefined;
let producer: AppInstance;

beforeAll(async () => {
  environment = await createEnvironment('outbox-publishers', { env: { OUTBOX_BATCH_SIZE: '5' } });
  // Publish whatever older events other suites left in the shared outbox, to a scratch
  // queue, so that the publishers below start from the events of this test.
  drainQueues = await createTestQueues('conc-outbox-drain');
  const drainer = await environment.add('drainer', {
    APP_ROLES: RELAY,
    OUTBOX_BATCH_SIZE: '200',
    SQS_EVENTS_QUEUE_NAME: drainQueues.eventsQueue.name,
  });
  const startedAt = new Date();
  await waitUntil(
    async () => {
      const [row] = await withAdminSql(
        (sql) => sql<{ due: number }[]>`
          SELECT count(*)::int AS due FROM outbox_messages
           WHERE published_at IS NULL AND occurred_at <= ${startedAt} AND next_attempt_at <= now()`,
      );
      return (row?.due ?? 0) === 0;
    },
    'older outbox events published',
    90_000,
    250,
  );
  await drainer.stop();
  // Serves HTTP only: its events stay in the outbox until a relay runs.
  producer = await environment.add('producer', { APP_ROLES: API_ONLY });
}, 180_000);

afterAll(async () => {
  await environment?.close();
  if (drainQueues !== undefined) await deleteTestQueues(drainQueues);
}, 120_000);

interface Delivery {
  readonly eventId: string;
  readonly body: unknown;
  readonly groupId: string | undefined;
  readonly eventType: string | undefined;
}

function toDeliveries(messages: readonly Message[]): Delivery[] {
  return messages.map((message) => ({
    eventId: (JSON.parse(message.Body ?? '{}') as { eventId: string }).eventId,
    body: JSON.parse(message.Body ?? '{}'),
    groupId: message.Attributes?.MessageGroupId,
    eventType: messageAttribute(message, 'eventType'),
  }));
}

async function produce(wallets: readonly WalletRef[], betsPerWallet: number): Promise<void> {
  const responses = await Promise.all(
    wallets.flatMap((wallet) => Array.from({ length: betsPerWallet }, () => submit(producer, wager(wallet, 'BET', '1.00')))),
  );
  expect(responses.filter((response) => response.status !== 200)).toEqual([]);
}

describe('publishers over the same outbox', () => {
  test('a publisher dies after publishing; the others republish its batch with the same eventIds; nothing is lost', async () => {
    const wallets = await openWallets([producer], 20, '1000.00');
    const walletIds = wallets.map((wallet) => wallet.walletId);
    await produce(wallets, 3);
    const backlog = await outboxOf(walletIds);
    expect(backlog.length).toBe(20 * 9);
    expect(backlog.filter((event) => event.published)).toEqual([]);

    // Publisher 1 takes a batch, the broker accepts it, and the process dies before
    // committing the publication (it may die before it even reports ready).
    const crashed = await runUntilCrash(
      environment,
      'crashing-relay',
      { APP_ROLES: RELAY, FAULT_INJECTION: 'outbox:crash-after-publish', OUTBOX_BATCH_SIZE: String(CRASH_BATCH) },
      async () => undefined,
    );
    expect(parseLogLines(crashed.logs).filter((entry) => entry.msg === 'fault injected').map((entry) => entry.point)).toEqual([
      'outbox:crash-after-publish',
    ]);

    // Everything on the events queue so far was sent by the dead publisher...
    const published = toDeliveries(await drainQueue(environment.queues.eventsQueue.url, { waitMs: 1_500 }));
    expect(published).toHaveLength(CRASH_BATCH);
    // ...and the database still has that batch unpublished, with no attempt recorded.
    const crashedIds = new Set(published.map((delivery) => delivery.eventId));
    const [state] = await withAdminSql(
      (sql) => sql<{ unpublished: number; attempts: number }[]>`
        SELECT count(*) FILTER (WHERE published_at IS NULL)::int AS unpublished, coalesce(sum(attempts), 0)::int AS attempts
          FROM outbox_messages WHERE id = ANY(${sql.array([...crashedIds], 'UUID')})`,
    );
    expect(state).toEqual({ unpublished: CRASH_BATCH, attempts: 0 });

    // Publishers 2 and 3 start together while new events keep being committed.
    const relays = await environment.start(2, 'relay', () => ({ APP_ROLES: RELAY }));
    await waitUntil(
      async () => {
        await produce(wallets.slice(0, 4), 1);
        const counts = await Promise.all(relays.map((relay) => clusterMetric([relay], 'wallet_outbox_published_total')));
        return counts.every((count) => count > 0);
      },
      'both publishers publishing',
      30_000,
      50,
    );
    await waitUntil(async () => (await countUnpublished(walletIds)) === 0, 'every event of the test published', 30_000);

    const republished = toDeliveries(await drainQueue(environment.queues.eventsQueue.url, { waitMs: 1_500 }));
    const deliveries = [...published, ...republished];
    const events = await outboxOf(walletIds);
    const byId = new Map<string, OutboxState>(events.map((event) => [event.id, event]));
    expect(events.length).toBeGreaterThan(backlog.length);
    expect(events.filter((event) => !event.published)).toEqual([]);
    // The crashed batch was published again by the others (no failure recorded on the way).
    expect(events.filter((event) => crashedIds.has(event.id) && event.attempts !== 0)).toEqual([]);

    // Every event reached the broker at least once...
    const delivered = countBy(deliveries.map((delivery) => delivery.eventId));
    expect(events.filter((event) => !delivered.has(event.id))).toEqual([]);
    // ...as the very payload stored in the outbox (same eventId, same body, its wallet as
    // message group): a duplicate is indistinguishable and safe to drop by eventId.
    for (const delivery of deliveries) {
      const event = byId.get(delivery.eventId);
      if (event === undefined) continue;
      expect(delivery.body).toEqual(JSON.parse(event.payload));
      expect(delivery.groupId).toBe(event.partition_key);
      expect(delivery.eventType).toBe(event.event_type);
    }
    // Bounded duplicates: only the events of the crashed batch could be sent twice
    // (FIFO de-duplication by eventId usually drops the second copy).
    expect([...delivered.entries()].filter(([id, count]) => count > (crashedIds.has(id) ? 2 : 1))).toEqual([]);
    await assertWalletInvariants(walletIds);
    await assertLedgerConsistency(walletIds);
  }, 180_000);
});
