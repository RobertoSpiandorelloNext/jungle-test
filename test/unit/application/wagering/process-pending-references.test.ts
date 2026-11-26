import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PermanentInfrastructureError, TransientInfrastructureError } from '../../../../src/application/errors';
import { type SubmitWagerTransactionCommand } from '../../../../src/application/wagering/submit-wager-transaction';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../../src/domain/wagering/wager-transaction';
import { type Wallet } from '../../../../src/domain/wallet/wallet';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry';
import {
  ApplicationHarness,
  type ApplicationHarnessOptions,
  brl,
  GAME_ID,
  httpCommand,
  PLAYER_ID,
  PROVIDER_ID,
  ROUND_ID,
  SAMPLE_PAYLOAD_HASH,
} from '../../../support/fakes';

const { Bet, Refund, Rollback } = WagerTransactionKind;
const { PendingReference, Processed, Rejected, Failed } = WagerTransactionStatus;
const RETRY = { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 60_000 } as const;
const LEASE_MS = 30_000;

let h: ApplicationHarness;
let wallet: Wallet;

async function setUp(options: ApplicationHarnessOptions = {}): Promise<void> {
  h = new ApplicationHarness({ referenceRetry: RETRY, pendingReferences: { leaseMs: LEASE_MS }, ...options });
  wallet = await h.openWallet('1000.00');
}

beforeEach(() => setUp());

// The final invariant of every test: each wallet balance equals the balance rebuilt from its ledger.
afterEach(() => {
  expect(h.db.ledgerIssuesByWallet()).toEqual({});
});

function refund(externalTransactionId = 'refund-1', reference = 'bet-1', amount = '25.00'): SubmitWagerTransactionCommand {
  return httpCommand({
    walletId: wallet.id,
    kind: Refund,
    externalTransactionId,
    referenceExternalTransactionId: reference,
    amount,
  });
}

function bet(externalTransactionId: string, amount: string): SubmitWagerTransactionCommand {
  return httpCommand({ walletId: wallet.id, kind: Bet, externalTransactionId, amount });
}

function stored(externalTransactionId = 'refund-1'): WagerTransaction {
  return h.db.requireTransaction(PROVIDER_ID, externalTransactionId);
}

/** Moves the clock to the transaction's next scheduled attempt and runs one worker batch. */
async function runWhenDue(externalTransactionId = 'refund-1'): Promise<number> {
  const next = stored(externalTransactionId).nextReferenceAttemptAt;
  if (next === undefined) throw new Error(`${externalTransactionId} has no scheduled attempt`);
  h.clock.set(next);
  return h.processPendingReferences.runOnce();
}

function eventTypes(externalTransactionId = 'refund-1'): string[] {
  return h.db.eventsFor(stored(externalTransactionId).id).map((event) => event.eventType);
}

describe('ProcessPendingReferencesUseCase', () => {
  test('claims nothing before the first attempt is due', async () => {
    await h.submitWagerTransaction.execute(refund());

    expect(await h.processPendingReferences.runOnce()).toBe(0);
    expect(stored().referenceAttempts).toBe(0);
  });

  test('counts each scheduled attempt and backs off exponentially while the reference is missing', async () => {
    await h.submitWagerTransaction.execute(refund());

    expect(await runWhenDue()).toBe(1);
    const afterFirst = stored();
    expect(afterFirst.status).toBe(PendingReference);
    expect(afterFirst.referenceAttempts).toBe(1);
    expect(afterFirst.nextReferenceAttemptAt).toEqual(new Date(h.clock.now().getTime() + 2_000));

    expect(await runWhenDue()).toBe(1);
    const afterSecond = stored();
    expect(afterSecond.referenceAttempts).toBe(2);
    expect(afterSecond.nextReferenceAttemptAt).toEqual(new Date(h.clock.now().getTime() + 4_000));

    expect(h.metrics.count('pendingReferenceResolution', { outcome: 'still_pending' })).toBe(2);
    expect(eventTypes()).toEqual(['WagerTransactionPendingReference']);
  });

  test('rejects with REFERENCE_NOT_FOUND and publishes WagerTransactionRejected once the attempts run out', async () => {
    await h.submitWagerTransaction.execute(refund());

    for (let attempt = 1; attempt <= RETRY.maxAttempts; attempt += 1) {
      expect(await runWhenDue()).toBe(1);
    }

    const rejected = stored();
    expect(rejected.status).toBe(Rejected);
    expect(rejected.failureCode).toBe(FailureCode.ReferenceNotFound);
    expect(rejected.nextReferenceAttemptAt).toBeUndefined();
    expect(rejected.resultBalance?.toString()).toBe('1000.00');
    expect(eventTypes()).toEqual(['WagerTransactionPendingReference', 'WagerTransactionRejected']);
    expect(h.db.eventsFor(rejected.id)[1]?.data['failureCode']).toBe('REFERENCE_NOT_FOUND');
    expect(h.metrics.count('pendingReferenceResolution', { outcome: 'rejected' })).toBe(1);
    expect(h.db.ledgerEntries(wallet.id)).toHaveLength(1);
    expect(h.db.ledgerConsistencyIssues(wallet.id)).toEqual([]);

    expect(await h.processPendingReferences.runOnce()).toBe(0);
  });

  test('the rejection is final: the provider replaying the REFUND gets the same outcome', async () => {
    await h.submitWagerTransaction.execute(refund());
    for (let attempt = 1; attempt <= RETRY.maxAttempts; attempt += 1) await runWhenDue();
    await h.submitWagerTransaction.execute(bet('bet-1', '25.00'));

    const replay = await h.submitWagerTransaction.execute(refund());

    expect(replay.type === 'completed' && replay.idempotentReplay).toBe(true);
    expect(replay.type === 'completed' ? replay.transaction.failureCode : undefined).toBe(FailureCode.ReferenceNotFound);
    expect(h.db.requireWallet(wallet.id).balance.toString()).toBe('975.00');
  });

  test('rejects with REFERENCE_NOT_PROCESSED when the reference arrived but never settles', async () => {
    const unsettled = WagerTransaction.create({
      id: '0192f298-0000-7000-8000-00000000f001',
      providerId: PROVIDER_ID,
      externalTransactionId: 'refund-0',
      idempotencyKey: 'provider-a:refund-0',
      payloadHash: SAMPLE_PAYLOAD_HASH,
      walletId: wallet.id,
      playerId: PLAYER_ID,
      roundId: ROUND_ID,
      gameId: GAME_ID,
      kind: Refund,
      money: brl('25.00'),
      referenceExternalTransactionId: 'bet-never-arrives',
      createdAt: h.clock.now(),
    });
    unsettled.markPendingReference(new Date(h.clock.now().getTime() + 86_400_000), brl('1000.00'), h.clock.now());
    h.db.seedTransaction(unsettled);
    await h.submitWagerTransaction.execute(
      httpCommand({
        walletId: wallet.id,
        kind: Rollback,
        externalTransactionId: 'rollback-1',
        referenceExternalTransactionId: 'refund-0',
        amount: '25.00',
      }),
    );
    expect(stored('rollback-1').status).toBe(PendingReference);

    for (let attempt = 1; attempt <= RETRY.maxAttempts; attempt += 1) {
      expect(await runWhenDue('rollback-1')).toBe(1);
    }

    expect(stored('rollback-1').status).toBe(Rejected);
    expect(stored('rollback-1').failureCode).toBe(FailureCode.ReferenceNotProcessed);
    expect(stored('refund-0').status).toBe(PendingReference);
    expect(stored('refund-0').referenceAttempts).toBe(0);
  });

  test('a REFUND whose BET was rejected is rejected with REFERENCE_NOT_PROCESSED at its next attempt', async () => {
    await h.submitWagerTransaction.execute(refund('refund-1', 'bet-1', '2000.00'));
    h.clock.advance(10);
    await h.submitWagerTransaction.execute(bet('bet-1', '2000.00'));
    expect(stored('bet-1').failureCode).toBe(FailureCode.InsufficientFunds);
    expect(stored().nextReferenceAttemptAt).toEqual(h.clock.now());

    expect(await h.processPendingReferences.runOnce()).toBe(1);

    expect(stored().status).toBe(Rejected);
    expect(stored().failureCode).toBe(FailureCode.ReferenceNotProcessed);
    expect(stored().referenceAttempts).toBe(0);
  });

  test('resolves a chain delivered in reverse order: the ROLLBACK of a REFUND of a BET', async () => {
    await h.submitWagerTransaction.execute(
      httpCommand({
        walletId: wallet.id,
        kind: Rollback,
        externalTransactionId: 'rollback-1',
        referenceExternalTransactionId: 'refund-1',
        amount: '25.00',
      }),
    );
    await h.submitWagerTransaction.execute(refund('refund-1', 'bet-1'));
    await h.submitWagerTransaction.execute(bet('bet-1', '25.00'));
    expect(stored('rollback-1').nextReferenceAttemptAt?.getTime()).toBeGreaterThan(h.clock.now().getTime());

    // The BET woke the REFUND; resolving the REFUND wakes the ROLLBACK for the next run.
    expect(await h.processPendingReferences.runOnce()).toBe(1);
    expect(stored('refund-1').status).toBe(Processed);
    expect(stored('rollback-1').nextReferenceAttemptAt).toEqual(h.clock.now());
    expect(await h.processPendingReferences.runOnce()).toBe(1);

    expect(stored('rollback-1').status).toBe(Processed);
    expect(stored('rollback-1').referenceTransactionId).toBe(stored('refund-1').id);
    expect(h.db.requireWallet(wallet.id).balance.toString()).toBe('975.00');
    expect(
      h.db.ledgerEntries(wallet.id).map((entry) => `${entry.direction} ${entry.money.toString()} -> ${entry.balanceAfter.toString()}`),
    ).toEqual(['CREDIT 1000.00 -> 1000.00', 'DEBIT 25.00 -> 975.00', 'CREDIT 25.00 -> 1000.00', 'DEBIT 25.00 -> 975.00']);
    expect(['refund-1', 'rollback-1'].map((id) => stored(id).referenceAttempts)).toEqual([0, 0]);
  });

  test('events of a worker resolution keep the original correlation id and are caused by the pending transaction', async () => {
    await h.submitWagerTransaction.execute(refund());
    await h.submitWagerTransaction.execute(bet('bet-1', '25.00'));

    await h.processPendingReferences.runOnce();

    const resolved = stored();
    expect(resolved.status).toBe(Processed);
    const [processedEvent] = h.db.eventsFor(resolved.id).filter((event) => event.eventType === 'WagerTransactionProcessed');
    expect(processedEvent?.envelope['correlationId']).toBe('corr-refund-1');
    expect(processedEvent?.envelope['causationId']).toBe(resolved.id);
  });

  test('a transient failure leaves the claim to its lease and the attempt is retried later', async () => {
    await h.submitWagerTransaction.execute(refund());
    h.uow.failNext('wallets.lockById', () => new TransientInfrastructureError('LOCK_TIMEOUT', 'lock timeout'));

    expect(await runWhenDue()).toBe(1);

    const leased = stored();
    expect(leased.status).toBe(PendingReference);
    expect(leased.referenceAttempts).toBe(0);
    expect(leased.nextReferenceAttemptAt).toEqual(new Date(h.clock.now().getTime() + LEASE_MS));
    expect(h.metrics.count('retry', { component: 'pending_reference', reason: 'LOCK_TIMEOUT' })).toBe(1);
    expect(h.logger.find('pending reference attempt failed; will retry')?.level).toBe('warn');
    expect(await h.processPendingReferences.runOnce()).toBe(0);

    h.clock.advance(LEASE_MS);
    expect(await h.processPendingReferences.runOnce()).toBe(1);
    expect(stored().referenceAttempts).toBe(1);
  });

  test('isolates failures per claim: the rest of the batch is still processed, each in its own transaction', async () => {
    await h.submitWagerTransaction.execute(refund('refund-1', 'bet-1'));
    await h.submitWagerTransaction.execute(refund('refund-2', 'bet-2'));
    await h.submitWagerTransaction.execute(bet('bet-1', '25.00'));
    await h.submitWagerTransaction.execute(bet('bet-2', '25.00'));
    const runsBefore = h.uow.runs.length;
    h.uow.failNext('wallets.lockById', () => new TransientInfrastructureError('LOCK_TIMEOUT', 'lock timeout'));

    expect(await h.processPendingReferences.runOnce()).toBe(2);

    expect(stored('refund-1').status).toBe(PendingReference);
    expect(stored('refund-1').nextReferenceAttemptAt).toEqual(new Date(h.clock.now().getTime() + LEASE_MS));
    expect(stored('refund-2').status).toBe(Processed);
    expect(h.metrics.count('retry', { component: 'pending_reference', reason: 'LOCK_TIMEOUT' })).toBe(1);
    expect(h.metrics.count('pendingReferenceResolution', { outcome: 'processed' })).toBe(1);
    expect(h.uow.runs.slice(runsBefore).map((run) => [run.options, run.outcome])).toEqual([
      [{}, 'committed'],
      [{ lockTimeoutMs: 1_000 }, 'rolled-back'],
      [{ lockTimeoutMs: 1_000 }, 'committed'],
    ]);
  });

  test('a permanent failure marks the transaction FAILED and publishes WagerTransactionFailed', async () => {
    await h.submitWagerTransaction.execute(refund());
    h.uow.failNext('transactions.update', new PermanentInfrastructureError('unexpected database error'));

    expect(await runWhenDue()).toBe(1);

    const failed = stored();
    expect(failed.status).toBe(Failed);
    expect(failed.failureCode).toBe(FailureCode.ProcessingFailed);
    expect(failed.nextReferenceAttemptAt).toBeUndefined();
    expect(eventTypes()).toEqual(['WagerTransactionPendingReference', 'WagerTransactionFailed']);
    expect(h.db.eventsFor(failed.id)[1]?.data['failureCode']).toBe('PROCESSING_FAILED');
    expect(h.metrics.count('retry', { component: 'pending_reference', reason: 'PERMANENT_INFRASTRUCTURE_ERROR' })).toBe(1);
    expect(h.metrics.count('pendingReferenceResolution', { outcome: 'failed' })).toBe(1);
    expect(h.logger.find('pending reference attempt failed permanently')?.level).toBe('error');

    const replay = await h.submitWagerTransaction.execute(refund());
    expect(replay.type === 'completed' ? replay.transaction.status : undefined).toBe(Failed);
  });

  test('an unexpected (non-application) error is treated as permanent', async () => {
    await h.submitWagerTransaction.execute(refund());
    h.uow.failNext('wallets.lockById', new Error('unexpected bug'));

    await runWhenDue();

    expect(stored().status).toBe(Failed);
    expect(h.metrics.count('retry', { component: 'pending_reference', reason: 'UNEXPECTED' })).toBe(1);
  });

  test('keeps the transaction pending when it cannot even be marked as FAILED', async () => {
    await h.submitWagerTransaction.execute(refund());
    h.uow.failNext('transactions.update', new PermanentInfrastructureError('database error'), 2);

    expect(await runWhenDue()).toBe(1);

    expect(stored().status).toBe(PendingReference);
    expect(eventTypes()).toEqual(['WagerTransactionPendingReference']);
    expect(h.metrics.count('pendingReferenceResolution', { outcome: 'failed' })).toBe(0);
    expect(h.logger.at('error').map((record) => record.message)).toEqual([
      'pending reference attempt failed permanently',
      'could not mark pending reference as failed; it will be retried',
    ]);
  });

  test('skips a claimed transaction that another instance resolved in the meantime', async () => {
    const refundCommand = refund();
    await h.submitWagerTransaction.execute(refundCommand);
    await h.submitWagerTransaction.execute(bet('bet-1', '25.00'));
    const otherInstance = h.anotherInstance();
    h.uow.intercept('wallets.lockById', async () => {
      // The provider retries the REFUND on another instance right after this worker's claim.
      await otherInstance.submitWagerTransaction.execute(refundCommand);
    });

    expect(await h.processPendingReferences.runOnce()).toBe(1);

    expect(stored().status).toBe(Processed);
    expect(h.db.requireWallet(wallet.id).balance.toString()).toBe('1000.00');
    expect(h.db.ledgerEntries(wallet.id).filter((entry) => entry.direction === LedgerDirection.Credit)).toHaveLength(2);
    expect(h.metrics.count('pendingReferenceResolution')).toBe(0);
    expect(h.db.ledgerConsistencyIssues(wallet.id)).toEqual([]);
  });

  test('claims at most batchSize transactions per run, earliest schedule first', async () => {
    await setUp({ pendingReferences: { batchSize: 2, leaseMs: LEASE_MS } });
    for (const id of ['refund-1', 'refund-2', 'refund-3']) {
      await h.submitWagerTransaction.execute(refund(id, `bet-of-${id}`));
      h.clock.advance(10);
    }
    h.clock.advance(5_000);

    expect(await h.processPendingReferences.runOnce()).toBe(2);
    expect(['refund-1', 'refund-2', 'refund-3'].map((id) => stored(id).referenceAttempts)).toEqual([1, 1, 0]);

    expect(await h.processPendingReferences.runOnce()).toBe(1);
    expect(stored('refund-3').referenceAttempts).toBe(1);
  });

  test('sampleBacklog reports the number of PENDING_REFERENCE transactions', async () => {
    await h.submitWagerTransaction.execute(refund('refund-1', 'bet-1'));
    await h.submitWagerTransaction.execute(refund('refund-2', 'bet-2'));

    expect(await h.processPendingReferences.sampleBacklog()).toBe(2);

    expect(h.metrics.named('pendingReferenceBacklog').map((call) => call.values)).toEqual([[2]]);
    expect(h.uow.lastRun?.options).toEqual({ readOnly: true });
  });
});
