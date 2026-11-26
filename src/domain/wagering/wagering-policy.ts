import { Wallet } from '../wallet/wallet';
import { LedgerDirection } from '../wallet/wallet-ledger-entry';
import { FailureCode } from './failure-code';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from './wager-transaction';

/** Result of looking the referenced transaction up by (providerId, referenceExternalTransactionId). */
export type ReferenceLookup =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly transaction: WagerTransaction;
      /** A PROCESSED REFUND or ROLLBACK already points at this transaction. */
      readonly alreadyReversed: boolean;
    };

/** `missing`: not received yet; `unsettled`: received but still PENDING / PENDING_REFERENCE. */
export type AwaitReason = 'missing' | 'unsettled';

export type WageringDecision =
  /** Move the balance in `direction` by the transaction amount and mark it PROCESSED. */
  | { readonly type: 'apply'; readonly direction: LedgerDirection; readonly referenceTransactionId?: string }
  /** Mark PROCESSED without touching the balance (LOSS). */
  | { readonly type: 'record'; readonly referenceTransactionId?: string }
  | { readonly type: 'reject'; readonly code: FailureCode }
  /** The referenced transaction is missing or not settled yet. */
  | { readonly type: 'await-reference'; readonly reason: AwaitReason };

type ReferenceLink = { readonly referenceTransactionId?: string };

/**
 * Pure business rules for applying a provider transaction to a wallet.
 *
 * The caller holds the wallet lock and passes the current state; nothing is
 * mutated here, so every rule is unit-testable in isolation.
 *
 * Order of checks: ownership (player, currency) → reference (existence, kind,
 * same wallet/player/currency/round, settled, amount, not reversed yet) →
 * balance movement for the kind.
 *
 * Interpretations:
 * - a referenced transaction can be reversed at most once in total (by REFUND or
 *   ROLLBACK). Allowing one reversal per kind would let a BET be both refunded and
 *   rolled back, crediting the stake twice;
 * - a BET that was reversed is cancelled: a later WIN or LOSS referencing it is
 *   rejected (otherwise a refunded stake could still earn a payout).
 */
export function evaluateWagerTransaction(
  tx: WagerTransaction,
  wallet: Wallet,
  reference?: ReferenceLookup,
): WageringDecision {
  const ownershipFailure = checkOwnership(tx, wallet);
  if (ownershipFailure !== null) return ownershipFailure;

  if (!tx.hasReference()) return decideMovement(tx, wallet, undefined);
  if (reference?.found !== true) return awaitReference('missing');

  const referenceFailure = checkReference(tx, reference.transaction, reference.alreadyReversed);
  if (referenceFailure !== null) return referenceFailure;
  return decideMovement(tx, wallet, reference.transaction);
}

function checkOwnership(tx: WagerTransaction, wallet: Wallet): WageringDecision | null {
  if (!wallet.ownedBy(tx.playerId)) return reject(FailureCode.PlayerWalletMismatch);
  if (!wallet.acceptsCurrency(tx.money.currency)) return reject(FailureCode.CurrencyMismatch);
  return null;
}

function checkReference(
  tx: WagerTransaction,
  referenced: WagerTransaction,
  alreadyReversed: boolean,
): WageringDecision | null {
  if (!tx.referenceableKinds().includes(referenced.kind)) return reject(FailureCode.ReferenceKindNotAllowed);
  if (referenced.walletId !== tx.walletId) return reject(FailureCode.ReferenceWalletMismatch);
  if (referenced.playerId !== tx.playerId) return reject(FailureCode.ReferencePlayerMismatch);
  if (referenced.money.currency !== tx.money.currency) return reject(FailureCode.ReferenceCurrencyMismatch);
  if (referenced.roundId !== tx.roundId) return reject(FailureCode.ReferenceRoundMismatch);

  switch (referenced.status) {
    case WagerTransactionStatus.Pending:
    case WagerTransactionStatus.PendingReference:
      return awaitReference('unsettled');
    case WagerTransactionStatus.Rejected:
    case WagerTransactionStatus.Failed:
      return reject(FailureCode.ReferenceNotProcessed);
    case WagerTransactionStatus.Processed:
      break;
  }

  // WIN / LOSS: a BET that was refunded or rolled back is cancelled and cannot be settled.
  if (!tx.isReversal()) return alreadyReversed ? reject(FailureCode.ReferenceAlreadyReversed) : null;
  if (!referenced.money.equals(tx.money)) return reject(FailureCode.ReferenceAmountMismatch);
  if (alreadyReversed) return reject(FailureCode.ReferenceAlreadyReversed);
  return null;
}

function decideMovement(
  tx: WagerTransaction,
  wallet: Wallet,
  referenced: WagerTransaction | undefined,
): WageringDecision {
  const link: ReferenceLink = referenced === undefined ? {} : { referenceTransactionId: referenced.id };
  switch (tx.kind) {
    case WagerTransactionKind.Bet:
      return debitOrReject(tx, wallet, FailureCode.InsufficientFunds, link);
    case WagerTransactionKind.Win:
    case WagerTransactionKind.Refund:
      return creditOrReject(tx, wallet, link);
    case WagerTransactionKind.Loss:
      return { type: 'record', ...link };
    case WagerTransactionKind.Rollback:
      if (referenced === undefined) return awaitReference('missing');
      return tx.ledgerDirectionFor(referenced) === LedgerDirection.Debit
        ? debitOrReject(tx, wallet, FailureCode.ReversalInsufficientFunds, link)
        : creditOrReject(tx, wallet, link);
    case WagerTransactionKind.Opening:
      // OPENING is created already processed by the wallet use case and never evaluated here.
      return reject(FailureCode.ReferenceKindNotAllowed);
  }
}

function debitOrReject(
  tx: WagerTransaction,
  wallet: Wallet,
  insufficientFundsCode: FailureCode,
  link: ReferenceLink,
): WageringDecision {
  return wallet.canDebit(tx.money)
    ? { type: 'apply', direction: LedgerDirection.Debit, ...link }
    : reject(insufficientFundsCode);
}

function creditOrReject(tx: WagerTransaction, wallet: Wallet, link: ReferenceLink): WageringDecision {
  return wallet.canCredit(tx.money)
    ? { type: 'apply', direction: LedgerDirection.Credit, ...link }
    : reject(FailureCode.BalanceLimitExceeded);
}

function awaitReference(reason: AwaitReason): WageringDecision {
  return { type: 'await-reference', reason };
}

function reject(code: FailureCode): WageringDecision {
  return { type: 'reject', code };
}
