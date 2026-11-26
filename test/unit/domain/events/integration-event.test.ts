import { describe, expect, test } from 'bun:test';
import { type EventMetadata, IntegrationEvent } from '../../../../src/domain/events/integration-event';
import { instant } from '../../../support/fakes';

interface ProbeData {
  readonly label: string;
  readonly nested: { readonly values: readonly number[]; readonly amount: { readonly amount: string } };
}

/** Minimal concrete event to exercise the base class contract. */
class ProbeEvent extends IntegrationEvent<ProbeData> {
  override readonly eventType = 'ProbeEvent';
  override readonly version = 3;

  static of(data: ProbeData, meta: EventMetadata, partitionKey?: string): ProbeEvent {
    return new ProbeEvent({ ...meta, aggregateId: 'aggregate-1', data, partitionKey });
  }
}

const OCCURRED_AT = instant('2026-07-29T15:00:00.000Z');
const META: EventMetadata = { eventId: 'event-1', correlationId: 'corr-1', occurredAt: OCCURRED_AT };

function data(): ProbeData {
  return { label: 'probe', nested: { values: [1, 2, 3], amount: { amount: '25.00' } } };
}

describe('IntegrationEvent', () => {
  test('serializes the challenge envelope with an ISO-8601 occurredAt', () => {
    const event = ProbeEvent.of(data(), { ...META, causationId: 'msg-123' });

    expect(event.toJSON()).toEqual({
      eventId: 'event-1',
      eventType: 'ProbeEvent',
      aggregateId: 'aggregate-1',
      correlationId: 'corr-1',
      causationId: 'msg-123',
      occurredAt: '2026-07-29T15:00:00.000Z',
      version: 3,
      data: data(),
    });
  });

  test('omits causationId from the envelope when there is none', () => {
    const envelope = ProbeEvent.of(data(), { ...META, causationId: undefined }).toJSON();

    expect(Object.keys(envelope)).not.toContain('causationId');
    expect(JSON.stringify(envelope)).not.toContain('causationId');
  });

  test('eventType and version come from the type, not from the call site', () => {
    const first = ProbeEvent.of(data(), META);
    const second = ProbeEvent.of(data(), { ...META, eventId: 'event-2' });

    expect([first.eventType, first.version]).toEqual(['ProbeEvent', 3]);
    expect([second.eventType, second.version]).toEqual(['ProbeEvent', 3]);
  });

  test('the partition key defaults to the aggregate id and can be overridden', () => {
    expect(ProbeEvent.of(data(), META).partitionKey).toBe('aggregate-1');
    expect(ProbeEvent.of(data(), META, 'wallet-1').partitionKey).toBe('wallet-1');
  });

  test('data is a deep-frozen copy of the input', () => {
    const input = { label: 'probe', nested: { values: [1, 2, 3], amount: { amount: '25.00' } } };
    const event = ProbeEvent.of(input, META);

    input.label = 'changed';
    input.nested.values.push(4);
    input.nested.amount.amount = '0.00';

    expect(event.data).toEqual(data());
    expect(Object.isFrozen(event.data)).toBe(true);
    expect(Object.isFrozen(event.data.nested)).toBe(true);
    expect(Object.isFrozen(event.data.nested.values)).toBe(true);
    expect(() => Object.assign(event.data.nested.amount, { amount: '1.00' })).toThrow(TypeError);
  });

  test('copies occurredAt, so the caller cannot move the event in time', () => {
    const occurredAt = new Date(OCCURRED_AT.getTime());
    const event = ProbeEvent.of(data(), { ...META, occurredAt });

    occurredAt.setUTCFullYear(2001);

    expect(event.occurredAt).toEqual(OCCURRED_AT);
    expect(event.toJSON().occurredAt).toBe('2026-07-29T15:00:00.000Z');
  });
});
