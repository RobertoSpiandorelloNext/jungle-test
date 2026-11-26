import { describe, expect, test } from 'bun:test';
import { type EventMetadata } from '../../../../src/domain/events/integration-event';
import { WalletBalanceChanged, WalletOpened } from '../../../../src/domain/events/wallet-events';
import { Money } from '../../../../src/domain/money/money';
import { Wallet } from '../../../../src/domain/wallet/wallet';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry';
import { brl, instant, PLAYER_ID, WALLET_ID } from '../../../support/fakes';
import { expectJsonSafe } from './json-safety';

const OPENED_AT = instant('2026-07-29T15:00:00.000Z');
const MOVED_AT = instant('2026-07-29T15:00:05.000Z');
const META: EventMetadata = { eventId: 'event-1', correlationId: 'corr-1', causationId: 'msg-1', occurredAt: MOVED_AT };
const OPENING = { transactionId: '0192f298-0000-7000-8000-000000000001', entryId: '0192f298-0000-7000-8000-000000000002' };

function openWallet(amount = '1000.00'): Wallet {
  return Wallet.open({ id: WALLET_ID, playerId: PLAYER_ID, initialBalance: brl(amount), openedAt: OPENED_AT, opening: OPENING })
    .wallet;
}

describe('WalletOpened', () => {
  test('describes the opened wallet', () => {
    const event = WalletOpened.from(openWallet(), META);

    expect(event.eventType).toBe('WalletOpened');
    expect(event.version).toBe(1);
    expect(event.aggregateId).toBe(WALLET_ID);
    expect(event.partitionKey).toBe(WALLET_ID);
    expect(event.data).toEqual({
      walletId: WALLET_ID,
      playerId: PLAYER_ID,
      currency: 'BRL',
      initialBalance: { amount: '1000.00', currency: 'BRL' },
      walletVersion: 1,
      openedAt: '2026-07-29T15:00:00.000Z',
    });
  });

  test('carries MoneyProps, never Money', () => {
    const event = WalletOpened.from(openWallet(), META);

    expect(event.data.initialBalance).not.toBeInstanceOf(Money);
    expectJsonSafe(event.data);
  });
});

describe('WalletBalanceChanged', () => {
  test('carries the challenge payload of the movement', () => {
    const wallet = openWallet();
    const entry = wallet.debit({
      entryId: '0192f299-0000-7000-8000-000000000001',
      transactionId: '0192f29a-0000-7000-8000-000000000001',
      money: brl('25.00'),
      at: MOVED_AT,
    });

    const event = WalletBalanceChanged.from(wallet, entry, META);

    expect(event.eventType).toBe('WalletBalanceChanged');
    expect(event.version).toBe(1);
    expect(event.aggregateId).toBe(WALLET_ID);
    expect(event.partitionKey).toBe(WALLET_ID);
    expect(event.data).toEqual({
      walletId: WALLET_ID,
      transactionId: '0192f29a-0000-7000-8000-000000000001',
      direction: LedgerDirection.Debit,
      money: { amount: '25.00', currency: 'BRL' },
      balanceBefore: { amount: '1000.00', currency: 'BRL' },
      balanceAfter: { amount: '975.00', currency: 'BRL' },
      walletVersion: 2,
    });
    expectJsonSafe(event.data);
  });

  test('serializes to an envelope that survives a JSON round trip unchanged', () => {
    const wallet = openWallet('10.00');
    const entry = wallet.credit({
      entryId: '0192f299-0000-7000-8000-000000000002',
      transactionId: '0192f29a-0000-7000-8000-000000000002',
      money: brl('0.10'),
      at: MOVED_AT,
    });

    const envelope = WalletBalanceChanged.from(wallet, entry, META).toJSON();

    expect(JSON.parse(JSON.stringify(envelope))).toEqual(envelope);
    expect(envelope).toMatchObject({
      eventId: 'event-1',
      eventType: 'WalletBalanceChanged',
      correlationId: 'corr-1',
      causationId: 'msg-1',
      occurredAt: '2026-07-29T15:00:05.000Z',
      version: 1,
    });
  });

  test('data is frozen', () => {
    const wallet = openWallet();
    const entry = wallet.credit({
      entryId: '0192f299-0000-7000-8000-000000000003',
      transactionId: '0192f29a-0000-7000-8000-000000000003',
      money: brl('1.00'),
      at: MOVED_AT,
    });
    const event = WalletBalanceChanged.from(wallet, entry, META);

    expect(Object.isFrozen(event.data)).toBe(true);
    expect(Object.isFrozen(event.data.balanceAfter)).toBe(true);
  });
});
