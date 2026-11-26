import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  InboxConflictError,
  PermanentInfrastructureError,
  TransientInfrastructureError,
  UniqueViolationError,
  WalletNotFoundError,
} from '../../../../src/application/errors';
import { wagerPayloadHash } from '../../../../src/application/wagering/payload-hash';
import {
  type SubmitWagerTransactionCommand,
  type SubmitWagerTransactionResult,
} from '../../../../src/application/wagering/submit-wager-transaction';
import { FailureCode } from '../../../../src/domain/wagering/failure-code';
import {
  InvalidWagerTransactionError,
  type SubmittableKind,
  type WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../../src/domain/wagering/wager-transaction';
import { type Wallet } from '../../../../src/domain/wallet/wallet';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry';
import {
  ApplicationHarness,
  httpCommand,
  OTHER_PLAYER_ID,
  OTHER_PROVIDER_ID,
  PROVIDER_ID,
  rejectionOf,
  sqsCommand,
  type SqsCommandInput,
  UNKNOWN_ID,
  WAGER_CONSUMER_NAME,
  type WagerCommandInput,
} from '../../../support/fakes';

const { Bet, Win, Loss, Refund, Rollback } = WagerTransactionKind;
const { PendingReference, Processed, Rejected } = WagerTransactionStatus;
const IDENTITY_CONSTRAINTS = ['uq_wager_tx_provider_idempotency', 'uq_wager_tx_provider_external'];

let h: ApplicationHarness;
let wallet: Wallet;

beforeEach(async () => {
  h = new ApplicationHarness();
  wallet = await h.openWallet('1000.00');
});

// The final invariant of every test: each wallet balance equals the balance rebuilt from its ledger.
afterEach(() => {
  expect(h.db.ledgerIssuesByWallet()).toEqual({});
});

type CommandOverrides = Partial<WagerCommandInput>;

function bet(externalTransactionId: string, amount: string, overrides: CommandOverrides = {}): SubmitWagerTransactionCommand {
  return httpCommand({ walletId: wallet.id, kind: Bet, externalTransactionId, amount, ...overrides });
}

function referencing(
  kind: SubmittableKind,
  externalTransactionId: string,
  referenceExternalTransactionId: string,
  amount: string,
  overrides: CommandOverrides = {},
): SubmitWagerTransactionCommand {
  return httpCommand({ walletId: wallet.id, kind, externalTransactionId, referenceExternalTransactionId, amount, ...overrides });
}

function submit(command: SubmitWagerTransactionCommand): Promise<SubmitWagerTransactionResult> {
  return h.submitWagerTransaction.execute(command);
}

/** Submits and narrows to the `completed` outcome. */
async function complete(
  command: SubmitWagerTransactionCommand,
): Promise<{ transaction: WagerTransaction; idempotentReplay: boolean }> {
  const result = await submit(command);
  if (result.type !== 'completed') throw new Error(`expected a completed result, got ${result.type}`);
  return result;
}

function balance(): string {
  return h.db.requireWallet(wallet.id).balance.toString();
}

function ledgerSummary(): string[] {
  return h.db
    .ledgerEntries(wallet.id)
    .map((entry) => `v${entry.walletVersion} ${entry.direction} ${entry.money.toString()} -> ${entry.balanceAfter.toString()}`);
}

function eventTypesFor(tx: WagerTransaction): string[] {
  return h.db.eventsFor(tx.id).map((event) => event.eventType);
}

function expectConsistentLedger(): void {
  expect(h.db.ledgerConsistencyIssues(wallet.id)).toEqual([]);
}

describe('SubmitWagerTransactionUseCase', () => {
  describe('new transactions', () => {
    test('processes a new BET: debits the wallet, appends one DEBIT entry and enqueues its events', async () => {
      const { transaction, idempotentReplay } = await complete(bet('transaction-123', '25.00'));

      expect(idempotentReplay).toBe(false);
      expect(transaction.status).toBe(Processed);
      expect(transaction.kind).toBe(Bet);
      expect(transaction.resultBalance?.toJSON()).toEqual({ amount: '975.00', currency: 'BRL' });
      expect(transaction.idempotencyKey).toBe('provider-a:transaction-123');
      expect(transaction.payloadHash).toBe(
        wagerPayloadHash({ ...bet('transaction-123', '25.00'), money: { amount: '25.00', currency: 'BRL' } }),
      );
      expect(balance()).toBe('975.00');
      expect(h.db.requireWallet(wallet.id).version).toBe(2);
      expect(ledgerSummary()).toEqual(['v1 CREDIT 1000.00 -> 1000.00', 'v2 DEBIT 25.00 -> 975.00']);
      expect(h.db.ledgerEntries(wallet.id)[1]?.transactionId).toBe(transaction.id);
      expectConsistentLedger();

      const events = h.db.eventsFor(transaction.id);
      expect(events.map((event) => event.eventType)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
      expect(events[0]?.data).toMatchObject({
        transactionId: transaction.id,
        kind: 'BET',
        money: { amount: '25.00', currency: 'BRL' },
        balance: { amount: '975.00', currency: 'BRL' },
        referenceTransactionId: null,
      });
      expect(events[1]?.data).toEqual({
        walletId: wallet.id,
        transactionId: transaction.id,
        direction: 'DEBIT',
        money: { amount: '25.00', currency: 'BRL' },
        balanceBefore: { amount: '1000.00', currency: 'BRL' },
        balanceAfter: { amount: '975.00', currency: 'BRL' },
        walletVersion: 2,
      });
      expect(events.every((event) => event.partitionKey === wallet.id)).toBe(true);
      expect(events[0]?.envelope['correlationId']).toBe('corr-transaction-123');
    });

    test('checks the fast path read-only, then processes under the wallet lock with a lock timeout', async () => {
      const runsBefore = h.uow.runs.length;

      await complete(bet('bet-1', '25.00'));

      const runs = h.uow.runs.slice(runsBefore);
      expect(runs.map((run) => [run.options, run.outcome])).toEqual([
        [{ readOnly: true }, 'committed'],
        [{ lockTimeoutMs: 1_000 }, 'committed'],
      ]);
    });

    test('records metrics for the processed transaction', async () => {
      await complete(bet('bet-1', '25.00'));

      expect(h.metrics.count('transactionCompleted', { kind: 'BET', status: 'PROCESSED', channel: 'http', replay: false })).toBe(
        1,
      );
      expect(h.metrics.count('processingDuration', { channel: 'http', outcome: 'processed' })).toBe(1);
      expect(h.metrics.count('duplicateDetected')).toBe(0);
    });

    test('a WIN that references the BET credits the payout and links the BET', async () => {
      const betResult = await complete(bet('bet-1', '25.00'));

      const { transaction } = await complete(referencing(Win, 'win-1', 'bet-1', '60.00'));

      expect(transaction.status).toBe(Processed);
      expect(transaction.referenceTransactionId).toBe(betResult.transaction.id);
      expect(transaction.resultBalance?.toString()).toBe('1035.00');
      expect(ledgerSummary().at(-1)).toBe('v3 CREDIT 60.00 -> 1035.00');
      expect(eventTypesFor(transaction)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
      expectConsistentLedger();
    });

    test('a LOSS records the outcome without a ledger entry and emits only WagerTransactionProcessed', async () => {
      const betResult = await complete(bet('bet-1', '25.00'));

      const { transaction } = await complete(referencing(Loss, 'loss-1', 'bet-1', '0.00'));

      expect(transaction.status).toBe(Processed);
      expect(transaction.referenceTransactionId).toBe(betResult.transaction.id);
      expect(transaction.resultBalance?.toString()).toBe('975.00');
      expect(balance()).toBe('975.00');
      expect(h.db.requireWallet(wallet.id).version).toBe(2);
      expect(h.db.ledgerEntries(wallet.id)).toHaveLength(2);
      expect(eventTypesFor(transaction)).toEqual(['WagerTransactionProcessed']);
      expectConsistentLedger();
    });

    test('rejects a bet without funds as REJECTED INSUFFICIENT_FUNDS without touching the balance', async () => {
      const { transaction, idempotentReplay } = await complete(bet('bet-1', '1000.01'));

      expect(idempotentReplay).toBe(false);
      expect(transaction.status).toBe(Rejected);
      expect(transaction.failureCode).toBe(FailureCode.InsufficientFunds);
      expect(transaction.resultBalance?.toString()).toBe('1000.00');
      expect(balance()).toBe('1000.00');
      expect(h.db.ledgerEntries(wallet.id)).toHaveLength(1);
      const events = h.db.eventsFor(transaction.id);
      expect(events.map((event) => event.eventType)).toEqual(['WagerTransactionRejected']);
      expect(events[0]?.data['failureCode']).toBe('INSUFFICIENT_FUNDS');
      expect(h.metrics.count('processingDuration', { outcome: 'rejected' })).toBe(1);
      expectConsistentLedger();
    });

    test('rejects a currency conflict as a business rejection (REJECTED CURRENCY_MISMATCH)', async () => {
      const { transaction } = await complete(bet('bet-usd', '25.00', { currency: 'USD' }));

      expect(transaction.status).toBe(Rejected);
      expect(transaction.failureCode).toBe(FailureCode.CurrencyMismatch);
      expect(balance()).toBe('1000.00');
      expect(h.db.ledgerEntries(wallet.id)).toHaveLength(1);
    });

    test('rejects an operation on the wallet of another player (REJECTED PLAYER_WALLET_MISMATCH)', async () => {
      const { transaction } = await complete(bet('bet-1', '25.00', { playerId: OTHER_PLAYER_ID }));

      expect(transaction.status).toBe(Rejected);
      expect(transaction.failureCode).toBe(FailureCode.PlayerWalletMismatch);
      expect(balance()).toBe('1000.00');
    });

    test.each([[UNKNOWN_ID], ['not-a-uuid']])(
      'fails with WalletNotFoundError for the unknown wallet %p and persists nothing',
      async (walletId) => {
        const error = await rejectionOf(submit(bet('bet-1', '25.00', { walletId })), WalletNotFoundError);

        expect(error.code).toBe('WALLET_NOT_FOUND');
        expect(error.walletId).toBe(walletId);
        expect(h.db.transactionByExternalId(PROVIDER_ID, 'bet-1')).toBeUndefined();
        expect(h.metrics.count('processingDuration', { outcome: 'error' })).toBe(1);
      },
    );

    test('refuses a REFUND without reference before touching the database', async () => {
      const runsBefore = h.uow.runs.length;

      const error = await rejectionOf(
        submit(httpCommand({ walletId: wallet.id, kind: Refund, externalTransactionId: 'refund-1', amount: '25.00' })),
        InvalidWagerTransactionError,
      );

      expect(error.code).toBe('REFERENCE_REQUIRED');
      expect(h.uow.runs).toHaveLength(runsBefore);
      expect(h.db.transactionByExternalId(PROVIDER_ID, 'refund-1')).toBeUndefined();
      expect(h.metrics.count('processingDuration', { outcome: 'error' })).toBe(1);
    });

    test('refuses the internal OPENING kind even when a caller bypasses the contract', async () => {
      const opening = WagerTransactionKind.Opening as unknown as SubmittableKind;
      const runsBefore = h.uow.runs.length;

      const error = await rejectionOf(submit(bet('opening-1', '25.00', { kind: opening })), InvalidWagerTransactionError);

      expect(error.code).toBe('KIND_NOT_ALLOWED');
      expect(h.uow.runs).toHaveLength(runsBefore);
      expect(balance()).toBe('1000.00');
    });
  });

  describe('idempotency', () => {
    test('replays an identical request with the original result, even after later movements', async () => {
      const original = await complete(bet('bet-1', '25.00'));
      await complete(bet('bet-2', '100.00'));
      const outboxBefore = h.db.outboxMessages().length;
      const runsBefore = h.uow.runs.length;

      const replay = await complete(bet('bet-1', '25.00'));

      expect(replay.idempotentReplay).toBe(true);
      expect(replay.transaction.id).toBe(original.transaction.id);
      expect(replay.transaction.status).toBe(Processed);
      expect(replay.transaction.resultBalance?.toString()).toBe('975.00');
      expect(balance()).toBe('875.00');
      expect(h.db.ledgerEntries(wallet.id)).toHaveLength(3);
      expect(h.db.outboxMessages()).toHaveLength(outboxBefore);
      expect(h.uow.runs.slice(runsBefore).map((run) => run.options)).toEqual([{ readOnly: true }]);
      expect(h.metrics.count('duplicateDetected', { layer: 'idempotency', channel: 'http' })).toBe(1);
      expect(h.metrics.count('transactionCompleted', { replay: true, status: 'PROCESSED' })).toBe(1);
      expect(h.metrics.count('processingDuration', { outcome: 'replay' })).toBe(1);
    });

    test('replays a REJECTED transaction with its failure code and the balance observed back then', async () => {
      const original = await complete(bet('bet-big', '1500.00'));
      await complete(httpCommand({ walletId: wallet.id, kind: Win, externalTransactionId: 'win-1', amount: '600.00' }));

      const replay = await complete(bet('bet-big', '1500.00'));

      expect(replay.idempotentReplay).toBe(true);
      expect(replay.transaction.id).toBe(original.transaction.id);
      expect(replay.transaction.status).toBe(Rejected);
      expect(replay.transaction.failureCode).toBe(FailureCode.InsufficientFunds);
      expect(replay.transaction.resultBalance?.toString()).toBe('1000.00');
      expect(balance()).toBe('1600.00');
    });

    const DIVERGENCES: readonly (readonly [string, CommandOverrides])[] = [
      ['amount', { amount: '30.00' }],
      ['currency', { currency: 'USD' }],
      ['kind', { kind: Win }],
      ['round', { roundId: 'round-988' }],
      ['game', { gameId: 'other-game' }],
      ['player', { playerId: OTHER_PLAYER_ID }],
      ['external transaction id', { externalTransactionId: 'bet-2' }],
      ['wallet', { walletId: UNKNOWN_ID }],
    ];

    test.each(DIVERGENCES)('rejects reusing an idempotency key with a divergent payload (%s)', async (_field, divergence) => {
      const original = await complete(bet('bet-1', '25.00'));
      const outboxBefore = h.db.outboxMessages().length;

      const error = await rejectionOf(
        submit(bet('bet-1', '25.00', { idempotencyKey: 'provider-a:bet-1', ...divergence })),
        IdempotencyConflictError,
      );

      expect(error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      expect(error.retryable).toBe(false);
      expect(error.idempotencyKey).toBe('provider-a:bet-1');
      expect(error.existingTransactionId).toBe(original.transaction.id);
      expect(balance()).toBe('975.00');
      expect(h.db.ledgerEntries(wallet.id)).toHaveLength(2);
      expect(h.db.outboxMessages()).toHaveLength(outboxBefore);
      expect(h.metrics.count('idempotencyConflict', { type: 'idempotency_key', channel: 'http' })).toBe(1);
      expect(h.logger.find('idempotency key conflict')?.level).toBe('warn');
    });

    test('rejects reusing the idempotency key of a PENDING_REFERENCE transaction with a divergent payload', async () => {
      const pending = await complete(referencing(Refund, 'refund-1', 'bet-404', '25.00'));
      expect(pending.transaction.status).toBe(PendingReference);

      const error = await rejectionOf(
        submit(referencing(Refund, 'refund-1', 'bet-404', '30.00')),
        IdempotencyConflictError,
      );

      expect(error.existingTransactionId).toBe(pending.transaction.id);
      expect(h.db.requireTransaction(PROVIDER_ID, 'refund-1').money.toString()).toBe('25.00');
    });

    test('a divergent payload pointing at an unknown wallet is still an idempotency conflict, not WALLET_NOT_FOUND', async () => {
      const pending = await complete(referencing(Refund, 'refund-1', 'bet-404', '25.00'));
      expect(pending.transaction.status).toBe(PendingReference);

      const error = await rejectionOf(
        submit(referencing(Refund, 'refund-1', 'bet-404', '25.00', { walletId: UNKNOWN_ID })),
        IdempotencyConflictError,
      );

      expect(error.existingTransactionId).toBe(pending.transaction.id);
    });

    test('rejects the same external transaction id under another idempotency key', async () => {
      const original = await complete(bet('bet-1', '25.00'));

      const error = await rejectionOf(
        submit(bet('bet-1', '25.00', { idempotencyKey: 'another-key' })),
        ExternalTransactionConflictError,
      );

      expect(error.code).toBe('EXTERNAL_TRANSACTION_CONFLICT');
      expect(error.providerId).toBe(PROVIDER_ID);
      expect(error.externalTransactionId).toBe('bet-1');
      expect(error.existingTransactionId).toBe(original.transaction.id);
      expect(balance()).toBe('975.00');
      expect(h.metrics.count('idempotencyConflict', { type: 'external_id' })).toBe(1);
    });

    test('scopes idempotency keys and external ids per provider', async () => {
      const fromA = await complete(bet('bet-1', '25.00', { idempotencyKey: 'shared-key' }));
      const fromB = await complete(bet('bet-1', '25.00', { idempotencyKey: 'shared-key', providerId: OTHER_PROVIDER_ID }));

      expect(fromA.idempotentReplay).toBe(false);
      expect(fromB.idempotentReplay).toBe(false);
      expect(fromB.transaction.id).not.toBe(fromA.transaction.id);
      expect(balance()).toBe('950.00');
    });

    test('the same bet submitted 50 times concurrently debits once', async () => {
      const results = await Promise.all(Array.from({ length: 50 }, () => complete(bet('bet-1', '25.00'))));

      expect(results.filter((result) => !result.idempotentReplay)).toHaveLength(1);
      expect(new Set(results.map((result) => result.transaction.id)).size).toBe(1);
      expect(results.every((result) => result.transaction.status === Processed)).toBe(true);
      expect(results.every((result) => result.transaction.resultBalance?.toString() === '975.00')).toBe(true);
      expect(h.db.ledgerEntries(wallet.id).filter((entry) => entry.direction === LedgerDirection.Debit)).toHaveLength(1);
      expect(balance()).toBe('975.00');
      expectConsistentLedger();
    });

    test('a unique-violation race is retried and resolved as a replay', async () => {
      const command = bet('bet-1', '25.00');
      const otherInstance = h.anotherInstance();
      h.uow.intercept('transactions.insert', async () => {
        // Another instance commits the very same operation between this one's checks and its INSERT.
        await otherInstance.submitWagerTransaction.execute(command);
      });

      const result = await complete(command);

      const stored = h.db.requireTransaction(PROVIDER_ID, 'bet-1');
      expect(result.idempotentReplay).toBe(true);
      expect(result.transaction.id).toBe(stored.id);
      expect(result.transaction.status).toBe(Processed);
      expect(balance()).toBe('975.00');
      expect(h.db.ledgerEntries(wallet.id).filter((entry) => entry.direction === LedgerDirection.Debit)).toHaveLength(1);
      const retries = h.metrics.named('retry');
      expect(retries).toHaveLength(1);
      expect(retries[0]?.labels['component']).toBe('use_case');
      expect(IDENTITY_CONSTRAINTS).toContain(String(retries[0]?.labels['reason']));
      expect(h.uow.runs.some((run) => run.error instanceof UniqueViolationError)).toBe(true);
      expectConsistentLedger();
    });

    test('a race on the external id under another idempotency key ends as ExternalTransactionConflictError', async () => {
      const otherInstance = h.anotherInstance();
      h.uow.intercept('transactions.insert', async () => {
        await otherInstance.submitWagerTransaction.execute(bet('bet-1', '25.00', { idempotencyKey: 'other-key' }));
      });

      const error = await rejectionOf(submit(bet('bet-1', '25.00')), ExternalTransactionConflictError);

      expect(error.externalTransactionId).toBe('bet-1');
      expect(h.metrics.count('retry', { component: 'use_case', reason: 'uq_wager_tx_provider_external' })).toBe(1);
      expect(balance()).toBe('975.00');
      expectConsistentLedger();
    });

    test('a race on the idempotency key from another wallet ends as IdempotencyConflictError', async () => {
      const otherWallet = await h.openWallet('500.00', { playerId: OTHER_PLAYER_ID });
      const otherInstance = h.anotherInstance();
      h.uow.intercept('transactions.insert', async () => {
        // Each instance locks its own wallet, so only the unique index separates the two inserts.
        await otherInstance.submitWagerTransaction.execute(
          bet('bet-elsewhere', '25.00', {
            walletId: otherWallet.id,
            playerId: OTHER_PLAYER_ID,
            idempotencyKey: 'provider-a:bet-1',
          }),
        );
      });

      const error = await rejectionOf(submit(bet('bet-1', '25.00')), IdempotencyConflictError);

      expect(error.idempotencyKey).toBe('provider-a:bet-1');
      expect(error.existingTransactionId).toBe(h.db.requireTransaction(PROVIDER_ID, 'bet-elsewhere').id);
      expect(h.metrics.count('retry', { component: 'use_case', reason: 'uq_wager_tx_provider_idempotency' })).toBe(1);
      expect(h.db.transactionByExternalId(PROVIDER_ID, 'bet-1')).toBeUndefined();
      expect(balance()).toBe('1000.00');
      expect(h.db.requireWallet(otherWallet.id).balance.toString()).toBe('475.00');
    });

    test('does not retry a unique violation of any other constraint', async () => {
      h.uow.failNext('ledger.append', new UniqueViolationError('uq_ledger_wallet_version'));

      const error = await rejectionOf(submit(bet('bet-1', '25.00')), UniqueViolationError);

      expect(error.constraint).toBe('uq_ledger_wallet_version');
      expect(h.metrics.count('retry')).toBe(0);
      expect(h.db.transactionByExternalId(PROVIDER_ID, 'bet-1')).toBeUndefined();
      expect(balance()).toBe('1000.00');
    });
  });

  describe('SQS inbox', () => {
    function queued(
      externalTransactionId: string,
      messageId: string,
      overrides: Partial<SqsCommandInput> = {},
    ): SubmitWagerTransactionCommand {
      return sqsCommand({ walletId: wallet.id, externalTransactionId, amount: '25.00', messageId, ...overrides });
    }

    test('records the inbox entry in the same transaction as the financial effects', async () => {
      const command = queued('bet-1', 'msg-1');

      const { transaction } = await complete(command);

      const inbox = h.db.inboxMessages();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.messageId).toBe('msg-1');
      expect(inbox[0]?.consumerName).toBe(WAGER_CONSUMER_NAME);
      expect(inbox[0]?.payloadHash).toBe(command.inbox?.payloadHash ?? '');
      expect(inbox[0]?.isProcessed()).toBe(true);
      const operations = h.uow.lastRun?.operations.map((op) => op.operation) ?? [];
      expect(operations).toContain('inbox.tryInsert');
      expect(operations).toContain('ledger.append');
      expect(operations).toContain('outbox.add');
      const envelope = h.db.eventsFor(transaction.id)[0]?.envelope;
      expect(envelope?.['correlationId']).toBe('msg-1');
      expect(envelope?.['causationId']).toBe('msg-1');
    });

    test('locks the inbox key before the wallet row and the transaction rows', async () => {
      await complete(queued('bet-1', 'msg-1'));

      const locks = (h.uow.lastRun?.operations ?? []).filter((op) => op.locking).map((op) => op.operation);
      expect(locks).toEqual(['inbox.tryInsert', 'wallets.lockById', 'transactions.findByIdempotencyKey']);
    });

    test('acknowledges a redelivered message as a duplicate without new effects', async () => {
      const command = queued('bet-1', 'msg-1');
      const first = await complete(command);

      const redelivery = await submit(command);

      expect(redelivery.type).toBe('duplicate-message');
      expect(redelivery.type === 'duplicate-message' ? redelivery.transaction?.id : undefined).toBe(first.transaction.id);
      expect(balance()).toBe('975.00');
      expect(h.db.ledgerEntries(wallet.id)).toHaveLength(2);
      expect(h.db.inboxMessages()).toHaveLength(1);
      expect(h.metrics.count('duplicateDetected', { layer: 'inbox', channel: 'sqs' })).toBe(1);
      expect(h.metrics.count('processingDuration', { channel: 'sqs', outcome: 'duplicate' })).toBe(1);
    });

    test('acknowledges a redelivery of a message whose transaction is still pending', async () => {
      const command = sqsCommand({
        walletId: wallet.id,
        kind: Refund,
        externalTransactionId: 'refund-1',
        referenceExternalTransactionId: 'bet-404',
        amount: '25.00',
        messageId: 'msg-refund',
      });
      const first = await complete(command);

      const redelivery = await submit(command);

      expect(redelivery.type).toBe('duplicate-message');
      expect(redelivery.type === 'duplicate-message' ? redelivery.transaction?.id : undefined).toBe(first.transaction.id);
      expect(h.db.requireTransaction(PROVIDER_ID, 'refund-1').status).toBe(PendingReference);
    });

    test('rejects the same message id carrying another operation (InboxConflictError)', async () => {
      await complete(queued('bet-1', 'msg-1'));

      const error = await rejectionOf(submit(queued('bet-2', 'msg-1')), InboxConflictError);

      expect(error.code).toBe('INBOX_MESSAGE_CONFLICT');
      expect(error.messageId).toBe('msg-1');
      expect(error.retryable).toBe(false);
      expect(h.db.transactionByExternalId(PROVIDER_ID, 'bet-2')).toBeUndefined();
      expect(balance()).toBe('975.00');
      expect(h.metrics.count('idempotencyConflict', { type: 'inbox', channel: 'sqs' })).toBe(1);
    });

    test('rejects the same message id with a different body for the same operation (InboxConflictError)', async () => {
      await complete(queued('bet-1', 'msg-1'));

      await rejectionOf(submit(queued('bet-1', 'msg-1', { inboxPayloadHash: 'c'.repeat(64) })), InboxConflictError);

      expect(h.db.inboxMessages()).toHaveLength(1);
    });

    test('a new message for an operation already processed is a replay, and its inbox entry is recorded', async () => {
      const first = await complete(queued('bet-1', 'msg-1'));

      const second = await complete(queued('bet-1', 'msg-2'));

      expect(second.idempotentReplay).toBe(true);
      expect(second.transaction.id).toBe(first.transaction.id);
      expect(h.db.inboxMessages().map((message) => message.messageId).sort()).toEqual(['msg-1', 'msg-2']);
      expect(balance()).toBe('975.00');
    });

    test('rolls the inbox entry back when the wallet does not exist', async () => {
      await rejectionOf(submit(queued('bet-1', 'msg-1', { walletId: UNKNOWN_ID })), WalletNotFoundError);

      expect(h.db.inboxMessages()).toHaveLength(0);
      expect(h.uow.lastRun?.outcome).toBe('rolled-back');
      expect(h.uow.lastRun?.operations.map((op) => op.operation)).toEqual(['inbox.tryInsert', 'wallets.lockById']);
    });

    test('rolls the inbox entry back with the financial effects when the transaction fails', async () => {
      const command = queued('bet-1', 'msg-1');
      h.uow.failNext('outbox.add', new TransientInfrastructureError('DATABASE_UNAVAILABLE', 'connection lost'));

      await rejectionOf(submit(command), TransientInfrastructureError);

      expect(h.db.inboxMessages()).toHaveLength(0);
      expect(h.db.transactionByExternalId(PROVIDER_ID, 'bet-1')).toBeUndefined();
      expect(balance()).toBe('1000.00');

      const redelivery = await complete(command);

      expect(redelivery.idempotentReplay).toBe(false);
      expect(redelivery.transaction.status).toBe(Processed);
      expect(h.db.inboxMessages()).toHaveLength(1);
      expect(balance()).toBe('975.00');
      expectConsistentLedger();
    });

    test('HTTP and SQS share the payload hash: an HTTP retry of a queued operation is a replay', async () => {
      const viaQueue = await complete(queued('bet-1', 'msg-1'));

      const viaHttp = await complete(bet('bet-1', '25.00'));

      expect(viaHttp.idempotentReplay).toBe(true);
      expect(viaHttp.transaction.id).toBe(viaQueue.transaction.id);
      expect(balance()).toBe('975.00');
    });
  });

  describe('references delivered out of order', () => {
    test('a REFUND before its BET waits as PENDING_REFERENCE; the BET wakes it and the worker resolves it', async () => {
      const acceptedAt = h.clock.now();
      const refund = await complete(referencing(Refund, 'refund-1', 'bet-1', '25.00'));

      expect(refund.idempotentReplay).toBe(false);
      expect(refund.transaction.status).toBe(PendingReference);
      expect(refund.transaction.referenceAttempts).toBe(0);
      expect(refund.transaction.nextReferenceAttemptAt).toEqual(new Date(acceptedAt.getTime() + 1_000));
      expect(refund.transaction.resultBalance?.toString()).toBe('1000.00');
      expect(eventTypesFor(refund.transaction)).toEqual(['WagerTransactionPendingReference']);
      expect(h.db.ledgerEntries(wallet.id)).toHaveLength(1);
      expect(h.metrics.count('processingDuration', { outcome: 'pending_reference' })).toBe(1);

      h.clock.advance(100);
      const betResult = await complete(bet('bet-1', '25.00'));
      expect(h.db.requireTransaction(PROVIDER_ID, 'refund-1').nextReferenceAttemptAt).toEqual(h.clock.now());

      expect(await h.processPendingReferences.runOnce()).toBe(1);

      const resolved = h.db.requireTransaction(PROVIDER_ID, 'refund-1');
      expect(resolved.status).toBe(Processed);
      expect(resolved.referenceTransactionId).toBe(betResult.transaction.id);
      expect(resolved.resultBalance?.toString()).toBe('1000.00');
      expect(resolved.nextReferenceAttemptAt).toBeUndefined();
      expect(balance()).toBe('1000.00');
      expect(ledgerSummary()).toEqual([
        'v1 CREDIT 1000.00 -> 1000.00',
        'v2 DEBIT 25.00 -> 975.00',
        'v3 CREDIT 25.00 -> 1000.00',
      ]);
      expect(eventTypesFor(resolved)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      expect(h.metrics.count('pendingReferenceResolution', { outcome: 'processed' })).toBe(1);
      expectConsistentLedger();
    });

    test('a provider retry of a pending transaction resolves it once the reference exists', async () => {
      const refundCommand = referencing(Refund, 'refund-1', 'bet-1', '25.00');
      await complete(refundCommand);
      const betResult = await complete(bet('bet-1', '25.00'));

      const retry = await complete(refundCommand);

      expect(retry.idempotentReplay).toBe(true);
      expect(retry.transaction.status).toBe(Processed);
      expect(retry.transaction.referenceTransactionId).toBe(betResult.transaction.id);
      expect(retry.transaction.referenceAttempts).toBe(0);
      expect(balance()).toBe('1000.00');
      expect(await h.processPendingReferences.runOnce()).toBe(0);
      expectConsistentLedger();
    });

    test('a provider retry while the reference is still missing changes nothing', async () => {
      const refundCommand = referencing(Refund, 'refund-1', 'bet-1', '25.00');
      const pending = await complete(refundCommand);
      h.clock.advance(500);

      const retry = await complete(refundCommand);

      expect(retry.idempotentReplay).toBe(true);
      expect(retry.transaction.status).toBe(PendingReference);
      expect(retry.transaction.referenceAttempts).toBe(0);
      expect(retry.transaction.nextReferenceAttemptAt).toEqual(pending.transaction.nextReferenceAttemptAt);
      expect(eventTypesFor(retry.transaction)).toEqual(['WagerTransactionPendingReference']);
      expect(h.uow.lastRun?.operations.map((op) => op.operation)).not.toContain('transactions.update');
    });

    test('never resolves a reference against a transaction of another provider', async () => {
      await complete(bet('bet-1', '25.00'));

      const refund = await complete(referencing(Refund, 'refund-1', 'bet-1', '25.00', { providerId: OTHER_PROVIDER_ID }));

      expect(refund.transaction.status).toBe(PendingReference);
      expect(balance()).toBe('975.00');
    });
  });

  describe('reversals', () => {
    test('a ROLLBACK of a WIN debits the payout back', async () => {
      await complete(bet('bet-1', '25.00'));
      await complete(referencing(Win, 'win-1', 'bet-1', '100.00'));

      const { transaction } = await complete(referencing(Rollback, 'rollback-1', 'win-1', '100.00'));

      expect(transaction.status).toBe(Processed);
      expect(ledgerSummary().at(-1)).toBe('v4 DEBIT 100.00 -> 975.00');
      expectConsistentLedger();
    });

    test('rejects a reversal that would make the balance negative with REVERSAL_INSUFFICIENT_FUNDS', async () => {
      await complete(bet('bet-1', '1000.00'));
      await complete(referencing(Win, 'win-1', 'bet-1', '500.00'));
      await complete(bet('bet-2', '500.00'));

      const rollback = await complete(referencing(Rollback, 'rollback-1', 'win-1', '500.00'));
      const betWithoutFunds = await complete(bet('bet-3', '500.00'));

      expect(rollback.transaction.status).toBe(Rejected);
      expect(rollback.transaction.failureCode).toBe(FailureCode.ReversalInsufficientFunds);
      expect(rollback.transaction.resultBalance?.toString()).toBe('0.00');
      expect(betWithoutFunds.transaction.failureCode).toBe(FailureCode.InsufficientFunds);
      const events = h.db.eventsFor(rollback.transaction.id);
      expect(events.map((event) => event.eventType)).toEqual(['WagerTransactionRejected']);
      expect(events[0]?.data['failureCode']).toBe('REVERSAL_INSUFFICIENT_FUNDS');
      expect(balance()).toBe('0.00');
      expectConsistentLedger();
    });

    test('never credits a stake twice: a BET already refunded cannot be refunded or rolled back again', async () => {
      await complete(bet('bet-1', '25.00'));
      const refund = await complete(referencing(Refund, 'refund-1', 'bet-1', '25.00'));

      const rollback = await complete(referencing(Rollback, 'rollback-1', 'bet-1', '25.00'));
      const secondRefund = await complete(referencing(Refund, 'refund-2', 'bet-1', '25.00'));

      expect(refund.transaction.status).toBe(Processed);
      expect(rollback.transaction.failureCode).toBe(FailureCode.ReferenceAlreadyReversed);
      expect(secondRefund.transaction.failureCode).toBe(FailureCode.ReferenceAlreadyReversed);
      expect(balance()).toBe('1000.00');
      expect(h.db.ledgerEntries(wallet.id).filter((entry) => entry.direction === LedgerDirection.Credit)).toHaveLength(2);
      expectConsistentLedger();
    });

    test('rejects a partial refund with REFERENCE_AMOUNT_MISMATCH', async () => {
      await complete(bet('bet-1', '25.00'));

      const { transaction } = await complete(referencing(Refund, 'refund-1', 'bet-1', '10.00'));

      expect(transaction.failureCode).toBe(FailureCode.ReferenceAmountMismatch);
      expect(balance()).toBe('975.00');
    });
  });

  describe('concurrency and transient failures', () => {
    test('two concurrent 80.00 bets on a 100.00 wallet: exactly one PROCESSED, one REJECTED for insufficient funds', async () => {
      const hot = await h.openWallet('100.00', { playerId: OTHER_PLAYER_ID });
      const stake = (externalTransactionId: string) =>
        httpCommand({ walletId: hot.id, playerId: OTHER_PLAYER_ID, externalTransactionId, amount: '80.00' });

      const results = await Promise.all([complete(stake('bet-a')), complete(stake('bet-b'))]);

      const statuses = results.map((result) => result.transaction.status).sort();
      expect(statuses).toEqual([Processed, Rejected]);
      const rejected = results.find((result) => result.transaction.status === Rejected);
      expect(rejected?.transaction.failureCode).toBe(FailureCode.InsufficientFunds);
      expect(rejected?.transaction.resultBalance?.toString()).toBe('20.00');
      expect(h.db.requireWallet(hot.id).balance.toString()).toBe('20.00');
      expect(h.db.ledgerEntries(hot.id).filter((entry) => entry.direction === LedgerDirection.Debit)).toHaveLength(1);
      expect(h.db.ledgerConsistencyIssues(hot.id)).toEqual([]);

      // No retry duplicates the debit: both providers resend and get their original outcomes.
      const retries = await Promise.all([complete(stake('bet-a')), complete(stake('bet-b'))]);

      expect(retries.every((retry) => retry.idempotentReplay)).toBe(true);
      expect(retries.map((retry) => retry.transaction.status)).toEqual(results.map((result) => result.transaction.status));
      expect(h.db.requireWallet(hot.id).balance.toString()).toBe('20.00');
      expect(h.db.ledgerEntries(hot.id).filter((entry) => entry.direction === LedgerDirection.Debit)).toHaveLength(1);
    });

    test('retries a version conflict and applies the operation on the fresh balance', async () => {
      const otherInstance = h.anotherInstance();
      h.uow.intercept('wallets.saveBalance', async () => {
        // A concurrent writer moves the balance after this transaction read the wallet.
        await otherInstance.submitWagerTransaction.execute(
          httpCommand({ walletId: wallet.id, kind: Win, externalTransactionId: 'win-elsewhere', amount: '50.00' }),
        );
      });

      const { transaction, idempotentReplay } = await complete(bet('bet-1', '25.00'));

      expect(idempotentReplay).toBe(false);
      expect(transaction.status).toBe(Processed);
      expect(transaction.resultBalance?.toString()).toBe('1025.00');
      expect(ledgerSummary()).toEqual([
        'v1 CREDIT 1000.00 -> 1000.00',
        'v2 CREDIT 50.00 -> 1050.00',
        'v3 DEBIT 25.00 -> 1025.00',
      ]);
      expect(h.metrics.count('lockConflict', { reason: 'version_mismatch' })).toBe(1);
      expect(h.metrics.count('retry', { component: 'use_case', reason: 'CONCURRENCY_CONFLICT' })).toBe(1);
      expectConsistentLedger();
    });

    test('surfaces a lock timeout immediately as a retryable transient error', async () => {
      h.uow.failNext('wallets.lockById', () => new TransientInfrastructureError('LOCK_TIMEOUT', 'lock timeout'));
      const runsBefore = h.uow.runs.length;

      const error = await rejectionOf(submit(bet('bet-1', '25.00')), TransientInfrastructureError);

      expect(error.reason).toBe('LOCK_TIMEOUT');
      expect(error.retryable).toBe(true);
      expect(h.uow.runs.length - runsBefore).toBe(2);
      expect(h.metrics.count('lockConflict', { reason: 'lock_timeout' })).toBe(1);
      expect(h.metrics.count('retry')).toBe(0);
      expect(h.logger.find('transient failure while handling wager transaction')?.fields['reason']).toBe('LOCK_TIMEOUT');
      expect(h.db.transactionByExternalId(PROVIDER_ID, 'bet-1')).toBeUndefined();
    });

    test.each([
      ['DEADLOCK', 'deadlock'],
      ['SERIALIZATION_FAILURE', 'serialization'],
    ] as const)('retries %s up to the attempt limit, then surfaces the transient error', async (reason, lockConflict) => {
      h.uow.failNext('wallets.lockById', () => new TransientInfrastructureError(reason, 'transient conflict'), 3);

      const error = await rejectionOf(submit(bet('bet-1', '25.00')), TransientInfrastructureError);

      expect(error.reason).toBe(reason);
      expect(error.retryable).toBe(true);
      expect(h.metrics.count('lockConflict', { reason: lockConflict })).toBe(3);
      expect(h.metrics.count('retry', { component: 'use_case', reason })).toBe(2);
      expect(h.db.transactionByExternalId(PROVIDER_ID, 'bet-1')).toBeUndefined();
      expect(balance()).toBe('1000.00');
    });

    test('succeeds when a deadlock clears before the attempt limit', async () => {
      h.uow.failNext('wallets.lockById', () => new TransientInfrastructureError('DEADLOCK', 'deadlock detected'), 2);

      const { transaction } = await complete(bet('bet-1', '25.00'));

      expect(transaction.status).toBe(Processed);
      expect(h.metrics.count('retry', { reason: 'DEADLOCK' })).toBe(2);
      expect(balance()).toBe('975.00');
    });

    test('is atomic: when writing the outbox fails, the transaction, balance and ledger are rolled back too', async () => {
      const outboxBefore = h.db.outboxMessages().length;
      h.uow.failNext('outbox.add', new PermanentInfrastructureError('disk full'));

      await rejectionOf(submit(bet('bet-1', '25.00')), PermanentInfrastructureError);

      expect(h.db.transactionByExternalId(PROVIDER_ID, 'bet-1')).toBeUndefined();
      expect(balance()).toBe('1000.00');
      expect(h.db.ledgerEntries(wallet.id)).toHaveLength(1);
      expect(h.db.outboxMessages()).toHaveLength(outboxBefore);
      expectConsistentLedger();
    });
  });

  describe('observability', () => {
    test('logs ids, kind and status, but never amounts or balances', async () => {
      const { transaction } = await complete(bet('bet-1', '25.00'));
      await complete(bet('bet-2', '5000.00'));
      await rejectionOf(submit(bet('bet-1', '30.00')), IdempotencyConflictError);

      const handled = h.logger.find('wager transaction handled');
      expect(handled?.fields).toMatchObject({
        providerId: PROVIDER_ID,
        walletId: wallet.id,
        transactionId: transaction.id,
        kind: 'BET',
        status: 'PROCESSED',
        idempotentReplay: false,
      });
      expect(h.logger.find('idempotency key conflict')?.fields).toMatchObject({ transactionId: transaction.id });
      const logged = JSON.stringify(h.logger.records);
      for (const amount of ['25.00', '975.00', '5000.00', '30.00', '1000.00']) {
        expect(logged).not.toContain(amount);
      }
    });
  });
});
