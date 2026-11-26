import { describe, expect, test } from 'bun:test';
import { InboxMessage } from '../../../../src/domain/messaging/inbox-message';
import { InvariantViolationError } from '../../../../src/domain/shared/domain-error';
import { instant } from '../../../support/fakes';

const RECEIVED_AT = instant('2026-07-29T15:00:00.000Z');
const PROCESSED_AT = instant('2026-07-29T15:00:00.250Z');
const HASH = 'b'.repeat(64);

function receive(): InboxMessage {
  return InboxMessage.receive({
    messageId: 'msg-123',
    consumerName: 'wager-transactions-consumer',
    payloadHash: HASH,
    receivedAt: RECEIVED_AT,
  });
}

describe('InboxMessage', () => {
  test('a received message is not processed yet', () => {
    const message = receive();

    expect(message.messageId).toBe('msg-123');
    expect(message.consumerName).toBe('wager-transactions-consumer');
    expect(message.payloadHash).toBe(HASH);
    expect(message.receivedAt).toEqual(RECEIVED_AT);
    expect(message.processedAt).toBeUndefined();
    expect(message.isProcessed()).toBe(false);
  });

  test.each([
    ['message id', { messageId: '', consumerName: 'consumer' }],
    ['consumer name', { messageId: 'msg-1', consumerName: '' }],
  ])('requires a %s', (_label, identity) => {
    expect(() => InboxMessage.receive({ ...identity, payloadHash: HASH, receivedAt: RECEIVED_AT })).toThrow(
      InvariantViolationError,
    );
  });

  test('markProcessed records when the effects were applied', () => {
    const message = receive();

    message.markProcessed(PROCESSED_AT);

    expect(message.isProcessed()).toBe(true);
    expect(message.processedAt).toEqual(PROCESSED_AT);
  });

  test('a message cannot be processed twice', () => {
    const message = receive();
    message.markProcessed(PROCESSED_AT);

    expect(() => message.markProcessed(PROCESSED_AT)).toThrow(InvariantViolationError);
  });

  test('the same id with another body does not match (a conflict, not a duplicate)', () => {
    const message = receive();

    expect(message.matchesPayload(HASH)).toBe(true);
    expect(message.matchesPayload('c'.repeat(64))).toBe(false);
  });

  test('rehydrate restores a processed message as is', () => {
    const message = InboxMessage.rehydrate({
      messageId: 'msg-123',
      consumerName: 'wager-transactions-consumer',
      payloadHash: HASH,
      receivedAt: RECEIVED_AT,
      processedAt: PROCESSED_AT,
    });

    expect(message.isProcessed()).toBe(true);
    expect(() => message.markProcessed(PROCESSED_AT)).toThrow(InvariantViolationError);
  });
});
