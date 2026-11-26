import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { CreateQueueCommand, DeleteQueueCommand } from '@aws-sdk/client-sqs';
import { RelayOutboxUseCase } from '../../../src/application/outbox/relay-outbox';
import { assertLedgerConsistency, waitForCondition } from '../../support/database';
import { createTestQueues, deleteTestQueues, type TestQueues, testSqsClient } from '../../support/sqs';
import { countDueOutboxRows, countPublishedSince, type OutboxRow, outboxOfWallets } from './support/db';
import { E2eService, stopAllServices } from './support/e2e-service';
import { EventCollector } from './support/events';
import { openWallet, submitWager, wagerOperation } from './support/http';

/*
 * Several outbox relays (one per instance) over the same outbox table. A backlog
 * of committed events is built while no relay runs; then three relays drain it at
 * the same time. Every event must reach the events queue (at least once, with the
 * stored payload, its event id as deduplication id and the wallet id as message
 * group), no row may stay unpublished, and no row may be published by two relays.
 * A relay whose events queue is unavailable keeps the events and retries them
 * with backoff until the queue is back.
 *
 * The test database is shared: the relays also publish rows other suites left
 * unpublished, so per-row checks only look at this file's wallets and the global
 * accounting compares every row the relays published.
 */

const BATCH_SIZE = 5;
let queues: TestQueues;
let producer: E2eService;

beforeAll(async () => {
  queues = await createTestQueues('e2e-relays');
  // HTTP only: the events it commits stay in the outbox until a relay runs.
  producer = await E2eService.start({ name: 'relays-producer', queues, roles: ['api'] });
}, 60_000);

afterAll(async () => {
  await stopAllServices();
  await deleteTestQueues(queues);
}, 60_000);

/** Wallets with an opening balance (3 events each) and `betsPerWallet` BETs (2 events each), all in parallel. */
async function buildBacklog(wallets: number, betsPerWallet: number): Promise<string[]> {
  const opened = await Promise.all(Array.from({ length: wallets }, () => openWallet(producer.url, '500.00')));
  const responses = await Promise.all(
    opened.flatMap((wallet) =>
      Array.from({ length: betsPerWallet }, () =>
        submitWager(producer.url, wagerOperation(wallet, { kind: 'BET', amount: '1.00' })),
      ),
    ),
  );
  expect(responses.map((response) => response.status)).toEqual(responses.map(() => 200));
  return opened.map((wallet) => wallet.id);
}

/** Every stored event of the wallets was received, faithfully; returns the problems found. */
function publicationProblems(collector: EventCollector, walletIds: readonly string[], rows: readonly OutboxRow[]) {
  const problems: string[] = [];
  const received = collector.ofWallets(walletIds);
  const expectedIds = new Set(rows.map((row) => row.id));
  for (const unexpected of received.filter((copy) => !expectedIds.has(copy.event.eventId))) {
    problems.push(`unexpected event ${unexpected.event.eventId} in group ${unexpected.groupId}`);
  }
  for (const row of rows) {
    const copies = received.filter((copy) => copy.event.eventId === row.id);
    if (copies.length === 0) problems.push(`event ${row.id} (${row.eventType}) never reached the queue`);
    for (const copy of copies) {
      if (copy.body !== copies[0]?.body) problems.push(`duplicates of ${row.id} differ`);
      if (!Bun.deepEquals(copy.event, row.payload)) problems.push(`payload of ${row.id} differs from the outbox`);
      if (copy.deduplicationId !== row.id) problems.push(`deduplication id of ${row.id} is ${copy.deduplicationId}`);
      if (copy.groupId !== row.partitionKey) problems.push(`group of ${row.id} is ${copy.groupId}`);
      if (copy.attributes['eventType'] !== row.eventType) problems.push(`eventType attribute of ${row.id}`);
    }
  }
  return problems;
}

/**
 * Distinct walletVersions of the WalletBalanceChanged events of one wallet
 * (duplicates collapsed): every balance change arrives at least once. Arrival
 * order is checked separately by arrivalVersions.
 */
function balanceVersions(collector: EventCollector, walletId: string): number[] {
  const versions = collector
    .ofWallets([walletId])
    .filter((copy) => copy.event.eventType === 'WalletBalanceChanged')
    .map((copy) => Number(copy.event.data['walletVersion']));
  return [...new Set(versions)].sort((left, right) => left - right);
}

/**
 * WalletBalanceChanged versions of one wallet in the order the FIFO group delivered
 * them (first copy of each version). Relays claim wallets exclusively, so the event
 * stream of a wallet must arrive in commit order even with concurrent relays.
 */
function arrivalVersions(collector: EventCollector, walletId: string): number[] {
  const ordered: number[] = [];
  for (const copy of collector.ofWallets([walletId])) {
    if (copy.event.eventType !== 'WalletBalanceChanged') continue;
    const version = Number(copy.event.data['walletVersion']);
    if (!ordered.includes(version)) ordered.push(version);
  }
  return ordered;
}

async function publishedCount(relay: E2eService): Promise<number> {
  return relay.metric('wallet_outbox_published_total');
}

describe('concurrent outbox relays', () => {
  test('three relay instances drain a committed backlog: each event published, none left behind, none published twice', async () => {
    const walletIds = await buildBacklog(6, 5);
    const backlog = await outboxOfWallets(walletIds);
    expect(backlog).toHaveLength(6 * 3 + 6 * 5 * 2);
    expect(backlog.filter((row) => row.published)).toEqual([]);

    const phaseStart = new Date();
    const relays = await Promise.all(
      [1, 2, 3].map((index) =>
        E2eService.start({
          name: `relay-${index}`,
          queues,
          roles: ['outbox-relay'],
          env: { OUTBOX_BATCH_SIZE: String(BATCH_SIZE), OUTBOX_POLL_INTERVAL_MS: '20', DB_POOL_MAX: '3' },
        }),
      ),
    );
    await waitForCondition(
      async () => (await outboxOfWallets(walletIds)).every((row) => row.published),
      'the backlog to be published',
      { timeoutMs: 60_000, intervalMs: 100 },
    );
    const collector = new EventCollector(queues.eventsQueue.url);
    await collector.waitForEventIds(backlog.map((row) => row.id), 60_000);
    await waitForCondition(async () => (await countDueOutboxRows()) === 0, 'the relays to go idle', {
      timeoutMs: 30_000,
    });
    await Promise.all(relays.map((relay) => relay.stop()));
    await collector.drainFor(1_500);

    const published = await outboxOfWallets(walletIds);
    expect(published.filter((row) => !row.published || row.attempts !== 0)).toEqual([]);
    expect(publicationProblems(collector, walletIds, published)).toEqual([]);
    for (const walletId of walletIds) expect(balanceVersions(collector, walletId)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const walletId of walletIds) expect(arrivalVersions(collector, walletId)).toEqual([1, 2, 3, 4, 5, 6]);
    // Each row was taken by exactly one relay: the relays together report as many
    // publications as there are rows published since they started.
    const perRelay = await Promise.all(relays.map(publishedCount));
    expect(perRelay.reduce((total, count) => total + count, 0)).toBe(await countPublishedSince(phaseStart));
    await assertLedgerConsistency(walletIds);
  }, 120_000);

  test('relays polling in lockstep take disjoint batches of the same backlog', async () => {
    const walletIds = await buildBacklog(5, 5);
    const backlog = await outboxOfWallets(walletIds);
    expect(backlog).toHaveLength(5 * 3 + 5 * 5 * 2);
    expect(backlog.filter((row) => row.published)).toEqual([]);

    // Instances without the relay role: the test drives their relays itself, all
    // three at once on every round, so they always compete for the same rows.
    const instances = await Promise.all(
      [1, 2, 3].map((index) =>
        E2eService.start({
          name: `lockstep-${index}`,
          queues,
          roles: [],
          env: { OUTBOX_BATCH_SIZE: String(BATCH_SIZE), DB_POOL_MAX: '3' },
        }),
      ),
    );
    const relays = instances.map((instance) => instance.get<RelayOutboxUseCase>(RelayOutboxUseCase));
    const phaseStart = new Date();
    const rounds: number[][] = [];
    for (;;) {
      const handled = await Promise.all(relays.map((relay) => relay.runOnce()));
      rounds.push(handled);
      if (handled.every((count) => count === 0)) break;
      if (rounds.length > 500) throw new Error('the relays did not drain the outbox');
    }

    // First round: three concurrent transactions, three full batches (SKIP LOCKED).
    expect(rounds[0]).toEqual([BATCH_SIZE, BATCH_SIZE, BATCH_SIZE]);
    const handledTotal = rounds.flat().reduce((total, count) => total + count, 0);
    expect(handledTotal).toBe(await countPublishedSince(phaseStart));
    expect(handledTotal).toBeGreaterThanOrEqual(backlog.length);

    const collector = new EventCollector(queues.eventsQueue.url);
    await collector.waitForEventIds(backlog.map((row) => row.id), 60_000);
    await collector.drainFor(1_000);
    const published = await outboxOfWallets(walletIds);
    expect(published.filter((row) => !row.published || row.attempts !== 0)).toEqual([]);
    expect(publicationProblems(collector, walletIds, published)).toEqual([]);
    for (const walletId of walletIds) expect(balanceVersions(collector, walletId)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const walletId of walletIds) expect(arrivalVersions(collector, walletId)).toEqual([1, 2, 3, 4, 5, 6]);
    await Promise.all(instances.map((instance) => instance.stop()));
    await assertLedgerConsistency(walletIds);
  }, 120_000);

  test('events committed while the events queue is unavailable are retried with backoff and published once it is back', async () => {
    const walletIds = await buildBacklog(2, 2);
    const lateQueueName = `t-e2e-late-${Date.now().toString(36)}${randomUUID().slice(0, 6)}-events.fifo`;
    const relay = await E2eService.start({
      name: 'relay-late',
      queues,
      roles: ['outbox-relay'],
      env: { SQS_EVENTS_QUEUE_NAME: lateQueueName, OUTBOX_RETRY_BASE_MS: '200', OUTBOX_RETRY_MAX_MS: '400' },
    });
    let lateQueueUrl: string | undefined;
    try {
      // The queue does not exist yet: every attempt fails and is rescheduled.
      await waitForCondition(
        async () => (await outboxOfWallets(walletIds)).every((row) => row.attempts >= 2),
        'two failed publication attempts per event',
        { timeoutMs: 20_000, intervalMs: 50 },
      );
      const failing = await outboxOfWallets(walletIds);
      expect(failing.filter((row) => row.published)).toEqual([]);
      expect(failing.filter((row) => !(row.lastError ?? '').includes(lateQueueName))).toEqual([]);
      expect(await relay.metric('wallet_outbox_publish_failures_total')).toBeGreaterThanOrEqual(2 * failing.length);
      const retries = await relay.metric('wallet_retries_total', { component: 'outbox', reason: 'publish_failed' });
      expect(retries).toBeGreaterThan(0);

      const created = await testSqsClient().send(
        new CreateQueueCommand({
          QueueName: lateQueueName,
          Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' },
        }),
      );
      lateQueueUrl = created.QueueUrl ?? '';
      await waitForCondition(
        async () => (await outboxOfWallets(walletIds)).every((row) => row.published),
        'the events to be published once the queue exists',
        { timeoutMs: 20_000, intervalMs: 50 },
      );
      const collector = new EventCollector(lateQueueUrl);
      await collector.waitForEventIds(failing.map((row) => row.id));
      await collector.drainFor(500);
      const published = await outboxOfWallets(walletIds);
      expect(publicationProblems(collector, walletIds, published)).toEqual([]);
      expect(published.filter((row) => row.lastError !== null)).toEqual([]);
    } finally {
      await relay.stop();
      if (lateQueueUrl !== undefined) await testSqsClient().send(new DeleteQueueCommand({ QueueUrl: lateQueueUrl }));
    }
    await assertLedgerConsistency(walletIds);
  }, 60_000);
});
