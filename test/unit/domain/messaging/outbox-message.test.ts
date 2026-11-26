import { describe, expect, test } from 'bun:test';
import { WagerTransactionProcessed } from '../../../../src/domain/events/wagering-events';
import { WalletOpened } from '../../../../src/domain/events/wallet-events';
import { DEFAULT_OUTBOX_BACKOFF, OutboxMessage } from '../../../../src/domain/messaging/outbox-message';
import { InvariantViolationError } from '../../../../src/domain/shared/domain-error';
import { aWagerTransaction, aWallet, brl, instant, WALLET_ID } from '../../../support/fakes';

const OCCURRED_AT = instant('2026-07-29T15:00:00.000Z');
const EVENT_ID = '0192f2a0-0000-7000-8000-000000000001';

function walletOpened(): WalletOpened {
  return WalletOpened.from(aWallet(), { eventId: EVENT_ID, correlationId: 'corr-1', occurredAt: OCCURRED_AT });
}

function message(): OutboxMessage {
  return OutboxMessage.enqueue(walletOpened());
}

function at(offsetMs: number): Date {
  return new Date(OCCURRED_AT.getTime() + offsetMs);
}

describe('OutboxMessage', () => {
  describe('enqueue', () => {
    test('captures the event envelope and schedules it for immediate delivery', () => {
      const event = walletOpened();
      const outbox = OutboxMessage.enqueue(event);

      expect(outbox.id).toBe(EVENT_ID);
      expect(outbox.aggregateId).toBe(WALLET_ID);
      expect(outbox.partitionKey).toBe(WALLET_ID);
      expect(outbox.eventType).toBe('WalletOpened');
      expect(outbox.eventVersion).toBe(1);
      expect(outbox.payload).toEqual({ ...event.toJSON() });
      expect(outbox.occurredAt).toEqual(OCCURRED_AT);
      expect(outbox.attempts).toBe(0);
      expect(outbox.nextAttemptAt).toEqual(OCCURRED_AT);
      expect(outbox.publishedAt).toBeUndefined();
      expect(outbox.lastError).toBeUndefined();
      expect(outbox.isPending()).toBe(true);
    });

    test('the payload is a frozen, JSON-stable envelope', () => {
      const outbox = message();

      expect(Object.isFrozen(outbox.payload)).toBe(true);
      expect(JSON.parse(JSON.stringify(outbox.payload))).toEqual({ ...outbox.payload });
      expect(outbox.payload['occurredAt']).toBe('2026-07-29T15:00:00.000Z');
    });

    test('uses the partition key of the event (wallet id for transaction events)', () => {
      const tx = aWagerTransaction();
      tx.markProcessed(undefined, OCCURRED_AT, brl('975.00'));

      const outbox = OutboxMessage.enqueue(
        WagerTransactionProcessed.from(tx, { eventId: EVENT_ID, correlationId: 'corr-1', occurredAt: OCCURRED_AT }),
      );

      expect(outbox.aggregateId).toBe(tx.id);
      expect(outbox.partitionKey).toBe(WALLET_ID);
    });
  });

  describe('isDue', () => {
    test('is due from nextAttemptAt on, never before', () => {
      const outbox = message();

      expect(outbox.isDue(at(-1))).toBe(false);
      expect(outbox.isDue(at(0))).toBe(true);
      expect(outbox.isDue(at(60_000))).toBe(true);
    });
  });

  describe('markPublished', () => {
    test('records the publication and leaves nothing scheduled', () => {
      const outbox = message();
      outbox.scheduleRetry(at(0), 'broker down');

      outbox.markPublished(at(5_000));

      expect(outbox.publishedAt).toEqual(at(5_000));
      expect(outbox.nextAttemptAt).toBeUndefined();
      expect(outbox.lastError).toBeUndefined();
      expect(outbox.isPending()).toBe(false);
      expect(outbox.isDue(at(10 * 60_000))).toBe(false);
    });

    test('cannot publish twice', () => {
      const outbox = message();
      outbox.markPublished(at(0));

      expect(() => outbox.markPublished(at(1))).toThrow(InvariantViolationError);
    });
  });

  describe('scheduleRetry', () => {
    test('backs off exponentially from 500 ms up to 60 s by default', () => {
      const outbox = message();
      const delays: number[] = [];

      for (let attempt = 1; attempt <= 9; attempt += 1) {
        const now = at(attempt * 1_000_000);
        outbox.scheduleRetry(now, `failure ${attempt}`);
        expect(outbox.attempts).toBe(attempt);
        delays.push((outbox.nextAttemptAt?.getTime() ?? Number.NaN) - now.getTime());
      }

      expect(DEFAULT_OUTBOX_BACKOFF).toEqual({ baseDelayMs: 500, maxDelayMs: 60_000 });
      expect(delays).toEqual([500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    });

    test('honours a custom backoff', () => {
      const outbox = message();
      const backoff = { baseDelayMs: 100, maxDelayMs: 250 };

      outbox.scheduleRetry(at(0), 'x', backoff);
      expect(outbox.nextAttemptAt).toEqual(at(100));
      outbox.scheduleRetry(at(0), 'x', backoff);
      expect(outbox.nextAttemptAt).toEqual(at(200));
      outbox.scheduleRetry(at(0), 'x', backoff);
      expect(outbox.nextAttemptAt).toEqual(at(250));
    });

    test('is not due again until the backoff elapses', () => {
      const outbox = message();

      outbox.scheduleRetry(at(0), 'timeout');

      expect(outbox.isDue(at(499))).toBe(false);
      expect(outbox.isDue(at(500))).toBe(true);
      expect(outbox.isPending()).toBe(true);
    });

    test('keeps the last error, truncated to the column size', () => {
      const outbox = message();

      outbox.scheduleRetry(at(0), 'e'.repeat(1_500));
      expect(outbox.lastError?.length).toBe(1_000);

      outbox.scheduleRetry(at(0));
      expect(outbox.lastError).toBeUndefined();
    });

    test('cannot reschedule a published message', () => {
      const outbox = message();
      outbox.markPublished(at(0));

      expect(() => outbox.scheduleRetry(at(1), 'late failure')).toThrow(InvariantViolationError);
      expect(outbox.attempts).toBe(0);
    });
  });

  test('rehydrate restores the persisted delivery state', () => {
    const outbox = message();
    outbox.scheduleRetry(at(0), 'broker down');

    const copy = OutboxMessage.rehydrate(outbox.toState());

    expect(copy.toState()).toEqual(outbox.toState());
    expect(copy.attempts).toBe(1);
    expect(copy.lastError).toBe('broker down');
  });
});
