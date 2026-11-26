import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { IdempotencyConflictError } from '../../../src/application/errors';
import { NOOP_LOGGER } from '../../../src/application/ports/logger';
import { NOOP_METRICS } from '../../../src/application/ports/metrics';
import { ProcessPendingReferencesUseCase } from '../../../src/application/wagering/process-pending-references';
import {
  type SubmitWagerTransactionCommand,
  type SubmitWagerTransactionResult,
  SubmitWagerTransactionUseCase,
} from '../../../src/application/wagering/submit-wager-transaction';
import { GetWagerTransactionQuery } from '../../../src/application/wagering/wager-transaction-queries';
import { GetWalletQuery, ListLedgerEntriesQuery } from '../../../src/application/wallets/wallet-queries';
import { Money } from '../../../src/domain/money/money';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import {
  type SubmittableKind,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../../src/domain/wallet/wallet';
import { assertLedgerConsistency, waitForCondition, withAdminSql } from '../../support/database';
import { createPersistenceFixture, type PersistenceFixture } from './fixtures';

/*
 * End to end over the real UnitOfWork: wallet creation, every operation kind,
 * replays, an out-of-order reversal resolved by the pending-reference worker
 * and the mandatory concurrent scenario. Every wallet ends consistent with its ledger.
 */

let fixture: PersistenceFixture;
let submit: SubmitWagerTransactionUseCase;
let pendingWorker: ProcessPendingReferencesUseCase;
let transactions: GetWagerTransactionQuery;
let wallets: GetWalletQuery;
let ledger: ListLedgerEntriesQuery;
const walletIds: string[] = [];

beforeAll(async () => {
  fixture = await createPersistenceFixture('wagering-flow');
  const { uow, processor, clock, ids } = fixture;
  submit = new SubmitWagerTransactionUseCase(uow, processor, clock, ids, NOOP_METRICS, NOOP_LOGGER, {
    lockTimeoutMs: 5_000,
    maxAttempts: 3,
  });
  pendingWorker = new ProcessPendingReferencesUseCase(uow, processor, clock, ids, NOOP_METRICS, NOOP_LOGGER, {
    batchSize: 200,
    leaseMs: 30_000,
    lockTimeoutMs: 5_000,
  });
  transactions = new GetWagerTransactionQuery(uow);
  wallets = new GetWalletQuery(uow);
  ledger = new ListLedgerEntriesQuery(uow);
}, 60_000);

afterAll(async () => {
  await assertLedgerConsistency(walletIds);
  await fixture.close();
}, 60_000);

async function openWallet(initialBalance: string): Promise<Wallet> {
  const wallet = await fixture.openWallet(initialBalance);
  walletIds.push(wallet.id);
  return wallet;
}

interface OperationInput {
  readonly kind: SubmittableKind;
  readonly amount: string;
  readonly externalId?: string;
  readonly reference?: string;
}

function command(wallet: Wallet, input: OperationInput): SubmitWagerTransactionCommand {
  const externalTransactionId = input.externalId ?? `${input.kind.toLowerCase()}-${fixture.ids.next()}`;
  return {
    providerId: fixture.providerId,
    externalTransactionId,
    idempotencyKey: `${fixture.providerId}:${externalTransactionId}`,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind: input.kind,
    money: Money.from({ amount: input.amount, currency: wallet.currency }),
    referenceExternalTransactionId: input.reference,
    channel: 'http',
    correlationId: `corr-${externalTransactionId}`,
  };
}

function completed(result: SubmitWagerTransactionResult): { transaction: WagerTransaction; idempotentReplay: boolean } {
  if (result.type !== 'completed') throw new Error(`expected a completed submission, got ${result.type}`);
  return result;
}

async function submitted(wallet: Wallet, input: OperationInput): Promise<WagerTransaction> {
  return completed(await submit.execute(command(wallet, input))).transaction;
}

async function balanceOf(walletId: string): Promise<string> {
  return (await wallets.execute(walletId)).balance.toString();
}

async function ledgerDirections(walletId: string): Promise<string[]> {
  const rows = await withAdminSql(
    (sql) => sql<{ direction: string }[]>`
      SELECT direction FROM wallet_ledger_entries WHERE wallet_id = ${walletId} ORDER BY wallet_version`,
  );
  return rows.map((row) => row.direction);
}

describe('wager transactions over the real unit of work', () => {
  test('BET debits once; replays return the original outcome and balance', async () => {
    const wallet = await openWallet('100.00');
    const bet = command(wallet, { kind: WagerTransactionKind.Bet, amount: '25.00' });
    const first = completed(await submit.execute(bet));
    expect(first.idempotentReplay).toBe(false);
    expect(first.transaction.status).toBe(WagerTransactionStatus.Processed);
    expect(first.transaction.resultBalance?.toString()).toBe('75.00');

    await submitted(wallet, { kind: WagerTransactionKind.Win, amount: '10.00', reference: bet.externalTransactionId });
    const replay = completed(await submit.execute(bet));
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.transaction.id).toBe(first.transaction.id);
    expect(replay.transaction.resultBalance?.toString()).toBe('75.00');
    expect(await balanceOf(wallet.id)).toBe('85.00');

    const events = await withAdminSql(
      (sql) => sql<{ event_type: string }[]>`
        SELECT event_type FROM outbox_messages
         WHERE payload -> 'data' ->> 'transactionId' = ${first.transaction.id}
         ORDER BY event_type`,
    );
    expect(events.map((event) => event.event_type)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
  });

  test('the same key with another payload is a conflict, not a replay', async () => {
    const wallet = await openWallet('100.00');
    const bet = command(wallet, { kind: WagerTransactionKind.Bet, amount: '10.00' });
    await submit.execute(bet);
    const tampered = { ...bet, money: Money.from({ amount: '99.00', currency: 'BRL' }) };
    await expect(submit.execute(tampered)).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await balanceOf(wallet.id)).toBe('90.00');
  });

  test('WIN credits, LOSS records without moving money', async () => {
    const wallet = await openWallet('100.00');
    const bet = await submitted(wallet, { kind: WagerTransactionKind.Bet, amount: '20.00' });
    const win = await submitted(wallet, {
      kind: WagerTransactionKind.Win,
      amount: '35.50',
      reference: bet.externalTransactionId,
    });
    expect(win).toMatchObject({ status: 'PROCESSED', referenceTransactionId: bet.id });
    const loss = await submitted(wallet, {
      kind: WagerTransactionKind.Loss,
      amount: '0.00',
      reference: bet.externalTransactionId,
    });
    expect(loss.status).toBe(WagerTransactionStatus.Processed);
    expect(loss.resultBalance?.toString()).toBe('115.50');

    const current = await wallets.execute(wallet.id);
    expect({ balance: current.balance.toString(), version: current.version }).toEqual({ balance: '115.50', version: 3 });
    expect(await ledgerDirections(wallet.id)).toEqual(['CREDIT', 'DEBIT', 'CREDIT']);
  });

  test('REFUND reverses a BET once; any second reversal is rejected', async () => {
    const wallet = await openWallet('100.00');
    const bet = await submitted(wallet, { kind: WagerTransactionKind.Bet, amount: '40.00' });
    const refund = await submitted(wallet, {
      kind: WagerTransactionKind.Refund,
      amount: '40.00',
      reference: bet.externalTransactionId,
    });
    expect(refund).toMatchObject({ status: 'PROCESSED', referenceTransactionId: bet.id });
    expect(await balanceOf(wallet.id)).toBe('100.00');

    const rollback = await submitted(wallet, {
      kind: WagerTransactionKind.Rollback,
      amount: '40.00',
      reference: bet.externalTransactionId,
    });
    expect(rollback).toMatchObject({ status: 'REJECTED', failureCode: FailureCode.ReferenceAlreadyReversed });
    expect(await balanceOf(wallet.id)).toBe('100.00');
  });

  test('ROLLBACK inverts its reference and is rejected explicitly when it would overdraw', async () => {
    const wallet = await openWallet('10.00');
    const bet = await submitted(wallet, { kind: WagerTransactionKind.Bet, amount: '10.00' });
    const win = await submitted(wallet, { kind: WagerTransactionKind.Win, amount: '50.00', reference: bet.externalTransactionId });
    const rollbackWin = await submitted(wallet, {
      kind: WagerTransactionKind.Rollback,
      amount: '50.00',
      reference: win.externalTransactionId,
    });
    expect(rollbackWin.status).toBe(WagerTransactionStatus.Processed);
    expect(await balanceOf(wallet.id)).toBe('0.00');

    const otherWallet = await openWallet('0.00');
    const credit = await submitted(otherWallet, { kind: WagerTransactionKind.Win, amount: '30.00' });
    await submitted(otherWallet, { kind: WagerTransactionKind.Bet, amount: '25.00' });
    const overdraw = await submitted(otherWallet, {
      kind: WagerTransactionKind.Rollback,
      amount: '30.00',
      reference: credit.externalTransactionId,
    });
    expect(overdraw).toMatchObject({ status: 'REJECTED', failureCode: FailureCode.ReversalInsufficientFunds });
    expect(await balanceOf(otherWallet.id)).toBe('5.00');
  });

  test('an out-of-order REFUND waits as PENDING_REFERENCE and is resolved by the worker', async () => {
    const wallet = await openWallet('50.00');
    const betExternalId = `bet-${fixture.ids.next()}`;
    const refundCommand = command(wallet, { kind: WagerTransactionKind.Refund, amount: '20.00', reference: betExternalId });
    const refund = completed(await submit.execute(refundCommand)).transaction;
    expect(refund.status).toBe(WagerTransactionStatus.PendingReference);
    expect(await balanceOf(wallet.id)).toBe('50.00');

    const bet = await submitted(wallet, { kind: WagerTransactionKind.Bet, amount: '20.00', externalId: betExternalId });
    expect(bet.status).toBe(WagerTransactionStatus.Processed);
    expect(await balanceOf(wallet.id)).toBe('30.00');

    await waitForCondition(async () => {
      await pendingWorker.runOnce();
      return (await transactions.byId(refund.id)).status === 'PROCESSED';
    }, 'the pending-reference worker to resolve the refund');

    const resolved = await transactions.byId(refund.id);
    expect(resolved.referenceTransactionId).toBe(bet.id);
    expect(await balanceOf(wallet.id)).toBe('50.00');
    expect(await ledgerDirections(wallet.id)).toEqual(['CREDIT', 'DEBIT', 'CREDIT']);

    const retry = completed(await submit.execute(refundCommand));
    expect(retry).toMatchObject({ idempotentReplay: true });
    expect(retry.transaction.status).toBe(WagerTransactionStatus.Processed);
  });

  test('a reference that never arrives is rejected with REFERENCE_NOT_FOUND once the window is exhausted', async () => {
    const wallet = await openWallet('10.00');
    const refund = await submitted(wallet, {
      kind: WagerTransactionKind.Refund,
      amount: '5.00',
      reference: `never-${fixture.ids.next()}`,
    });
    expect(refund.status).toBe(WagerTransactionStatus.PendingReference);
    await waitForCondition(async () => {
      await pendingWorker.runOnce();
      return (await transactions.byId(refund.id)).status === 'REJECTED';
    }, 'the worker to give up on the missing reference');
    const rejected = await transactions.byId(refund.id);
    expect(rejected).toMatchObject({ failureCode: FailureCode.ReferenceNotFound, referenceAttempts: 2 });
    expect(await balanceOf(wallet.id)).toBe('10.00');
  });

  test('100.00 and two concurrent BETs of 80.00: one PROCESSED, one REJECTED, one debit, 20.00 left', async () => {
    const wallet = await openWallet('100.00');
    const results = await Promise.all([
      submit.execute(command(wallet, { kind: WagerTransactionKind.Bet, amount: '80.00' })),
      submit.execute(command(wallet, { kind: WagerTransactionKind.Bet, amount: '80.00' })),
    ]);
    const outcomes = results.map((result) => completed(result).transaction);
    const statuses = outcomes.map((tx) => `${tx.status}:${tx.failureCode ?? '-'}`).sort();
    expect(statuses).toEqual(['PROCESSED:-', 'REJECTED:INSUFFICIENT_FUNDS']);
    expect(await balanceOf(wallet.id)).toBe('20.00');
    expect((await ledgerDirections(wallet.id)).filter((direction) => direction === 'DEBIT')).toHaveLength(1);
    await assertLedgerConsistency([wallet.id]);
  });

  test('the same BET sent 20 times in parallel debits once', async () => {
    const wallet = await openWallet('100.00');
    const bet = command(wallet, { kind: WagerTransactionKind.Bet, amount: '15.00' });
    const results = await Promise.all(Array.from({ length: 20 }, () => submit.execute(bet)));
    const outcomes = results.map(completed);
    expect(new Set(outcomes.map((outcome) => outcome.transaction.id)).size).toBe(1);
    expect(outcomes.filter((outcome) => !outcome.idempotentReplay)).toHaveLength(1);
    expect(await balanceOf(wallet.id)).toBe('85.00');
    expect(await ledgerDirections(wallet.id)).toEqual(['CREDIT', 'DEBIT']);
  }, 60_000);

  test('a redelivered queue message is recognized by the inbox', async () => {
    const wallet = await openWallet('30.00');
    const base = command(wallet, { kind: WagerTransactionKind.Bet, amount: '5.00' });
    const message = { ...base, channel: 'sqs' as const, inbox: { consumerName: 'wagering-flow', messageId: `msg-${fixture.ids.next()}`, payloadHash: 'a'.repeat(64) } };
    const first = await submit.execute(message);
    expect(first.type).toBe('completed');
    const second = await submit.execute(message);
    expect(second.type).toBe('duplicate-message');
    expect(await balanceOf(wallet.id)).toBe('25.00');
  });

  test('ledger pages are stable and newest first', async () => {
    const wallet = await openWallet('100.00');
    for (const amount of ['1.00', '2.00', '3.00', '4.00']) {
      await submitted(wallet, { kind: WagerTransactionKind.Bet, amount });
    }
    const first = await ledger.execute(wallet.id, { limit: 3 });
    expect(first.items.map((entry) => entry.walletVersion)).toEqual([5, 4, 3]);
    expect(first.nextCursor).not.toBeNull();
    const second = await ledger.execute(wallet.id, { limit: 3, cursor: first.nextCursor ?? undefined });
    expect(second.items.map((entry) => entry.walletVersion)).toEqual([2, 1]);
    expect(second.nextCursor).toBeNull();
  });
});
