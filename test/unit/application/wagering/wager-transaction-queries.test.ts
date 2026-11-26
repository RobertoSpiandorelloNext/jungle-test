import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { TransactionNotFoundError } from '../../../../src/application/errors';
import { type WagerTransaction } from '../../../../src/domain/wagering/wager-transaction';
import {
  ApplicationHarness,
  httpCommand,
  OTHER_PROVIDER_ID,
  PROVIDER_ID,
  rejectionOf,
  UNKNOWN_ID,
} from '../../../support/fakes';

let h: ApplicationHarness;
let bet: WagerTransaction;

beforeEach(async () => {
  h = new ApplicationHarness();
  const wallet = await h.openWallet('1000.00');
  const result = await h.submitWagerTransaction.execute(
    httpCommand({ walletId: wallet.id, externalTransactionId: 'bet-1', amount: '25.00' }),
  );
  if (result.type !== 'completed') throw new Error('expected the bet to complete');
  bet = result.transaction;
});

// The final invariant of every test: each wallet balance equals the balance rebuilt from its ledger.
afterEach(() => {
  expect(h.db.ledgerIssuesByWallet()).toEqual({});
});

describe('GetWagerTransactionQuery', () => {
  test('finds a transaction by its internal id through a read-only transaction', async () => {
    const found = await h.getWagerTransaction.byId(bet.id);

    expect(found.toState()).toEqual(bet.toState());
    expect(h.uow.lastRun?.options).toEqual({ readOnly: true });
  });

  test('finds a transaction by provider and external id', async () => {
    const found = await h.getWagerTransaction.byExternalId(PROVIDER_ID, 'bet-1');

    expect(found.id).toBe(bet.id);
    expect(found.resultBalance?.toString()).toBe('975.00');
  });

  test('fails with TransactionNotFoundError for an unknown id', async () => {
    const error = await rejectionOf(h.getWagerTransaction.byId(UNKNOWN_ID), TransactionNotFoundError);

    expect(error.code).toBe('TRANSACTION_NOT_FOUND');
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(UNKNOWN_ID);
  });

  test('a malformed id is not found either (never a database error)', async () => {
    const error = await rejectionOf(h.getWagerTransaction.byId('not-a-uuid'), TransactionNotFoundError);

    expect(error.code).toBe('TRANSACTION_NOT_FOUND');
  });

  test('external ids are scoped by provider', async () => {
    const error = await rejectionOf(
      h.getWagerTransaction.byExternalId(OTHER_PROVIDER_ID, 'bet-1'),
      TransactionNotFoundError,
    );

    expect(error.message).toContain(`${OTHER_PROVIDER_ID}/bet-1`);
  });
});
