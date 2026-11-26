import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { TransientInfrastructureError } from '../../../../src/application/errors';
import { type OutboxMessage } from '../../../../src/domain/messaging/outbox-message';
import { type Wallet } from '../../../../src/domain/wallet/wallet';
import {
  ApplicationHarness,
  type ApplicationHarnessOptions,
  rejectionOf,
  SimulatedCrashError,
} from '../../../support/fakes';

const BACKOFF = { baseDelayMs: 100, maxDelayMs: 1_000 } as const;

let h: ApplicationHarness;
let wallet: Wallet;

/** A wallet opened with a positive balance leaves three events in the outbox. */
async function setUp(options: ApplicationHarnessOptions = {}): Promise<void> {
  h = new ApplicationHarness({ relay: { batchSize: 10, backoff: BACKOFF }, ...options });
  wallet = await h.openWallet('1000.00');
}

beforeEach(() => setUp());

// The final invariant of every test: each wallet balance equals the balance rebuilt from its ledger.
afterEach(() => {
  expect(h.db.ledgerIssuesByWallet()).toEqual({});
});

function outbox(): OutboxMessage[] {
  return h.db.outboxMessages();
}

describe('RelayOutboxUseCase', () => {
  test('publishes the due messages oldest first and marks them published', async () => {
    const pendingIds = outbox().map((message) => message.id);

    expect(await h.relayOutbox.runOnce()).toBe(3);

    expect(h.publisher.publishedIds()).toEqual(pendingIds);
    expect(h.publisher.published.map((event) => event.eventType)).toEqual([
      'WalletOpened',
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    expect(h.publisher.published.every((event) => event.partitionKey === wallet.id)).toBe(true);
    for (const message of outbox()) {
      expect(message.publishedAt).toEqual(h.clock.now());
      expect(message.nextAttemptAt).toBeUndefined();
      expect(message.isPending()).toBe(false);
    }
    expect(h.metrics.sum('outboxPublished')).toBe(3);
    expect(h.metrics.count('outboxPublishFailed')).toBe(0);
    expect(h.metrics.count('retry')).toBe(0);
  });

  test('publishes the envelope stored in the outbox, eventId included', async () => {
    await h.relayOutbox.runOnce();

    const [first] = h.publisher.published;
    expect(first?.payload['eventId']).toBe(first?.id);
    expect(first?.payload['eventType']).toBe('WalletOpened');
    expect(first?.payload['version']).toBe(1);
  });

  test('locks, publishes and records the delivery state in a single transaction', async () => {
    await h.relayOutbox.runOnce();

    expect(h.uow.lastRun?.operations).toEqual([
      { operation: 'outbox.lockDueBatch', locking: true },
      { operation: 'outbox.saveDeliveryState', locking: false },
      { operation: 'commit', locking: false },
    ]);
  });

  test('does not call the broker when nothing is due', async () => {
    await h.relayOutbox.runOnce();

    expect(await h.relayOutbox.runOnce()).toBe(0);
    expect(h.publisher.calls).toHaveLength(1);
  });

  test('reschedules every message with backoff when the broker is unavailable', async () => {
    h.publisher.failNextCalls(new Error('broker unavailable'));

    expect(await h.relayOutbox.runOnce()).toBe(3);

    for (const message of outbox()) {
      expect(message.isPending()).toBe(true);
      expect(message.attempts).toBe(1);
      expect(message.nextAttemptAt).toEqual(new Date(h.clock.now().getTime() + BACKOFF.baseDelayMs));
      expect(message.lastError).toBe('broker unavailable');
    }
    expect(h.metrics.sum('outboxPublished')).toBe(0);
    expect(h.metrics.sum('outboxPublishFailed')).toBe(3);
    expect(h.metrics.count('retry', { component: 'outbox', reason: 'publish_failed' })).toBe(1);
    expect(h.logger.find('outbox publish failed for some messages; rescheduled')?.fields).toEqual({ failed: 3, batch: 3 });

    expect(await h.relayOutbox.runOnce()).toBe(0);
    h.clock.advance(BACKOFF.baseDelayMs);
    expect(await h.relayOutbox.runOnce()).toBe(3);
    expect(outbox().every((message) => !message.isPending())).toBe(true);
  });

  test('reschedules only the entries the broker refused', async () => {
    const refused = outbox()[2];
    if (refused === undefined) throw new Error('expected three outbox messages');
    h.publisher.failEntry(refused.id, 'message too large');

    await h.relayOutbox.runOnce();

    const states = outbox().map((message) => [message.eventType, message.isPending(), message.lastError]);
    expect(states).toEqual([
      ['WalletOpened', false, undefined],
      ['WagerTransactionProcessed', false, undefined],
      ['WalletBalanceChanged', true, 'message too large'],
    ]);
    expect(h.metrics.sum('outboxPublished')).toBe(2);
    expect(h.metrics.sum('outboxPublishFailed')).toBe(1);
  });

  test('treats a message without a publish outcome as not published', async () => {
    const silent = outbox()[0];
    if (silent === undefined) throw new Error('expected outbox messages');
    h.publisher.omitOutcome(silent.id);

    await h.relayOutbox.runOnce();

    const [first] = outbox();
    expect(first?.isPending()).toBe(true);
    expect(first?.lastError).toBe('no publish outcome');
  });

  test('backs off exponentially across consecutive failures, up to the cap, then publishes', async () => {
    h.publisher.failNextCalls(new Error('throttled'), 5);
    const delays: number[] = [];

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const now = h.clock.now().getTime();
      await h.relayOutbox.runOnce();
      const [first] = outbox();
      delays.push((first?.nextAttemptAt?.getTime() ?? Number.NaN) - now);
      h.clock.set(first?.nextAttemptAt ?? h.clock.now());
    }
    await h.relayOutbox.runOnce();

    expect(delays).toEqual([100, 200, 400, 800, 1_000]);
    expect(outbox().every((message) => !message.isPending() && message.attempts === 5)).toBe(true);
  });

  test('relays at most batchSize messages per run, oldest first', async () => {
    await setUp({ relay: { batchSize: 2, backoff: BACKOFF } });
    const ids = outbox().map((message) => message.id);

    expect(await h.relayOutbox.runOnce()).toBe(2);
    expect(h.publisher.publishedIds()).toEqual(ids.slice(0, 2));

    expect(await h.relayOutbox.runOnce()).toBe(1);
    expect(h.publisher.publishedIds()).toEqual(ids);
  });

  test('re-publishes the same event ids after a crash between publishing and committing', async () => {
    const ids = outbox().map((message) => message.id);
    h.faults.arm('outbox:crash-after-publish');

    await rejectionOf(h.relayOutbox.runOnce(), SimulatedCrashError);

    expect(h.publisher.publishedIds()).toEqual(ids);
    expect(outbox().every((message) => message.isPending() && message.attempts === 0)).toBe(true);

    expect(await h.relayOutbox.runOnce()).toBe(3);

    expect(h.publisher.publishedIds()).toEqual([...ids, ...ids]);
    expect(outbox().every((message) => !message.isPending())).toBe(true);
    expect(h.faults.hits).toEqual(['outbox:crash-after-publish', 'outbox:crash-after-publish']);
  });

  test('when recording the delivery state fails, nothing is marked and the batch is published again later', async () => {
    const ids = outbox().map((message) => message.id);
    h.uow.failNext('outbox.saveDeliveryState', new TransientInfrastructureError('DATABASE_UNAVAILABLE', 'connection lost'));

    await rejectionOf(h.relayOutbox.runOnce(), TransientInfrastructureError);

    expect(h.publisher.publishedIds()).toEqual(ids);
    expect(outbox().every((message) => message.isPending() && message.attempts === 0)).toBe(true);
    expect(h.uow.lastRun?.outcome).toBe('rolled-back');

    expect(await h.relayOutbox.runOnce()).toBe(3);

    expect(h.publisher.publishedIds()).toEqual([...ids, ...ids]);
    expect(outbox().every((message) => !message.isPending())).toBe(true);
  });

  test('sampleBacklog reports the pending count and the age of the oldest pending message', async () => {
    h.clock.advance(30_000);

    await h.relayOutbox.sampleBacklog();
    await h.relayOutbox.runOnce();
    await h.relayOutbox.sampleBacklog();

    expect(h.metrics.named('outboxBacklog').map((call) => call.values)).toEqual([
      [3, 30],
      [0, 0],
    ]);
  });
});
