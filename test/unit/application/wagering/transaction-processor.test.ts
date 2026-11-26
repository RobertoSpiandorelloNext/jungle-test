import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { type ProcessingMode } from '../../../../src/application/wagering/transaction-processor';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import {
  type CreateWagerTransactionProps,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../../src/domain/wagering/wager-transaction';
import { type Wallet } from '../../../../src/domain/wallet/wallet';
import {
  ApplicationHarness,
  brl,
  GAME_ID,
  httpCommand,
  type InterceptionPoint,
  PLAYER_ID,
  PROVIDER_ID,
  ROUND_ID,
  SAMPLE_PAYLOAD_HASH,
} from '../../../support/fakes';

const { Bet, Loss, Refund } = WagerTransactionKind;
const { PendingReference, Processed, Rejected } = WagerTransactionStatus;
const RETRY = { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 60_000 } as const;

let h: ApplicationHarness;
let wallet: Wallet;
let sequence = 0;

beforeEach(async () => {
  h = new ApplicationHarness({ referenceRetry: RETRY });
  wallet = await h.openWallet('1000.00');
});

// The final invariant of every test: each wallet balance equals the balance rebuilt from its ledger.
afterEach(() => {
  expect(h.db.ledgerIssuesByWallet()).toEqual({});
});

function newTransaction(kind: WagerTransactionKind, overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  sequence += 1;
  return WagerTransaction.create({
    id: `0192f2d0-0000-7000-8000-${sequence.toString(16).padStart(12, '0')}`,
    providerId: PROVIDER_ID,
    externalTransactionId: `${kind.toLowerCase()}-${sequence}`,
    idempotencyKey: `key-${sequence}`,
    payloadHash: SAMPLE_PAYLOAD_HASH,
    walletId: wallet.id,
    playerId: PLAYER_ID,
    roundId: ROUND_ID,
    gameId: GAME_ID,
    kind,
    money: brl('25.00'),
    correlationId: 'corr-processor',
    createdAt: h.clock.now(),
    ...overrides,
  });
}

/** Runs the processor the way the use cases do: inside a unit of work, under the wallet lock. */
async function processInUnitOfWork(
  mode: ProcessingMode,
  load: (scopeTx: WagerTransaction | null) => WagerTransaction,
  storedId?: string,
): Promise<{ tx: WagerTransaction; operations: InterceptionPoint[] }> {
  let processed: WagerTransaction | undefined;
  await h.uow.run(async (scope) => {
    const locked = await scope.wallets.lockById(wallet.id);
    if (locked === null) throw new Error('wallet missing');
    const fromStore = storedId === undefined ? null : await scope.transactions.findById(storedId, { forUpdate: true });
    processed = load(fromStore);
    await h.processor.process(scope, processed, locked, mode, { now: h.clock.now(), correlationId: 'corr-context' });
  });
  if (processed === undefined) throw new Error('nothing processed');
  return { tx: processed, operations: (h.uow.lastRun?.operations ?? []).map((op) => op.operation) };
}

async function pendingRefund(): Promise<WagerTransaction> {
  await h.submitWagerTransaction.execute(
    httpCommand({
      walletId: wallet.id,
      kind: Refund,
      externalTransactionId: 'refund-1',
      referenceExternalTransactionId: 'bet-missing',
      amount: '25.00',
    }),
  );
  return h.db.requireTransaction(PROVIDER_ID, 'refund-1');
}

function found(tx: WagerTransaction | null): WagerTransaction {
  if (tx === null) throw new Error('transaction not found');
  return tx;
}

describe('TransactionProcessor', () => {
  describe('a missing reference, per processing mode', () => {
    test('new: inserts the transaction as PENDING_REFERENCE and announces it', async () => {
      const { tx, operations } = await processInUnitOfWork('new', () =>
        newTransaction(Refund, { referenceExternalTransactionId: 'bet-missing' }),
      );

      expect(tx.status).toBe(PendingReference);
      expect(tx.nextReferenceAttemptAt).toEqual(new Date(h.clock.now().getTime() + RETRY.baseDelayMs));
      expect(operations).toContain('transactions.insert');
      expect(h.db.eventsFor(tx.id).map((event) => event.eventType)).toEqual(['WagerTransactionPendingReference']);
    });

    test('provider-retry: changes nothing and writes nothing', async () => {
      const pending = await pendingRefund();

      const { tx, operations } = await processInUnitOfWork('provider-retry', found, pending.id);

      expect(tx.toState()).toEqual(pending.toState());
      expect(operations).not.toContain('transactions.update');
      expect(operations).not.toContain('outbox.add');
    });

    test('scheduled-attempt: consumes one attempt and reschedules with backoff, silently', async () => {
      const pending = await pendingRefund();

      const { tx } = await processInUnitOfWork('scheduled-attempt', found, pending.id);

      expect(tx.status).toBe(PendingReference);
      expect(tx.referenceAttempts).toBe(1);
      expect(tx.nextReferenceAttemptAt).toEqual(new Date(h.clock.now().getTime() + 2 * RETRY.baseDelayMs));
      expect(h.db.requireTransaction(PROVIDER_ID, 'refund-1').referenceAttempts).toBe(1);
      expect(h.db.eventsFor(tx.id).map((event) => event.eventType)).toEqual(['WagerTransactionPendingReference']);
    });

    test('scheduled-attempt: the last allowed attempt rejects it with REFERENCE_NOT_FOUND', async () => {
      const pending = await pendingRefund();
      await processInUnitOfWork('scheduled-attempt', found, pending.id);

      const { tx } = await processInUnitOfWork('scheduled-attempt', found, pending.id);

      expect(tx.status).toBe(Rejected);
      expect(tx.failureCode).toBe(FailureCode.ReferenceNotFound);
      expect(h.db.eventsFor(tx.id).map((event) => event.eventType)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionRejected',
      ]);
    });
  });

  describe('waking dependents', () => {
    test('a referenceable transaction reaching a terminal state wakes the transactions waiting for it', async () => {
      const { operations } = await processInUnitOfWork('new', () => newTransaction(Bet));

      expect(operations).toContain('transactions.wakeDependents');
    });

    test('a rejected BET also wakes its dependents, so they fail fast', async () => {
      const { tx, operations } = await processInUnitOfWork('new', () => newTransaction(Bet, { money: brl('5000.00') }));

      expect(tx.status).toBe(Rejected);
      expect(operations).toContain('transactions.wakeDependents');
    });

    test('a LOSS cannot be referenced, so nothing is woken', async () => {
      const { tx, operations } = await processInUnitOfWork('new', () => newTransaction(Loss, { money: brl('0.00') }));

      expect(tx.status).toBe(Processed);
      expect(operations).not.toContain('transactions.wakeDependents');
    });

    test('a transaction that is still waiting wakes nobody', async () => {
      const { operations } = await processInUnitOfWork('new', () =>
        newTransaction(Refund, { referenceExternalTransactionId: 'bet-missing' }),
      );

      expect(operations).not.toContain('transactions.wakeDependents');
    });
  });

  describe('event metadata', () => {
    test('events take the correlation id of the transaction and a fresh event id each', async () => {
      const { tx } = await processInUnitOfWork('new', () => newTransaction(Bet));

      const events = h.db.eventsFor(tx.id);
      expect(events.map((event) => event.envelope['correlationId'])).toEqual(['corr-processor', 'corr-processor']);
      expect(new Set(events.map((event) => event.id)).size).toBe(2);
    });

    test('events fall back to the context correlation id when the transaction has none', async () => {
      const { tx } = await processInUnitOfWork('new', () => newTransaction(Bet, { correlationId: undefined }));

      expect(h.db.eventsFor(tx.id).map((event) => event.envelope['correlationId'])).toEqual([
        'corr-context',
        'corr-context',
      ]);
    });
  });

  test('an applied movement writes the transaction, the balance, the ledger entry and the events together', async () => {
    const { tx, operations } = await processInUnitOfWork('new', () => newTransaction(Bet));

    expect(operations).toEqual([
      'wallets.lockById',
      'transactions.insert',
      'wallets.saveBalance',
      'ledger.append',
      'transactions.wakeDependents',
      'outbox.add',
      'commit',
    ]);
    expect(tx.resultBalance?.toString()).toBe('975.00');
    expect(h.db.ledgerConsistencyIssues(wallet.id)).toEqual([]);
  });
});
