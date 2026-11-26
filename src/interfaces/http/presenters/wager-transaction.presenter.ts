import type { MoneyProps } from '../../../domain/money/money';
import { type WagerTransaction, WagerTransactionStatus } from '../../../domain/wagering/wager-transaction';

/** Answer of POST /wagering/transactions, identical for the first request and its replays. */
export interface TransactionResultBody {
  readonly transactionId: string;
  readonly status: WagerTransactionStatus;
  /** Balance observed when the outcome was decided (not the current balance). */
  readonly balance: MoneyProps | null;
  readonly idempotentReplay: boolean;
  readonly failureCode?: string;
  /** Present on FAILED: resending the same request cannot change a terminal outcome. */
  readonly retryable?: false;
}

export interface TransactionBody {
  readonly id: string;
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: string;
  readonly money: MoneyProps;
  readonly status: WagerTransactionStatus;
  readonly failureCode: string | null;
  readonly referenceExternalTransactionId: string | null;
  readonly referenceTransactionId: string | null;
  readonly balance: MoneyProps | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly processedAt: string | null;
}

/**
 * HTTP status of a submission result: 200 applied, 202 accepted but waiting for
 * the referenced transaction, 422 business rejection, 500 terminal processing
 * failure. Replays return the status of the original outcome.
 */
const RESULT_STATUS: Readonly<Record<WagerTransactionStatus, number>> = {
  [WagerTransactionStatus.Processed]: 200,
  [WagerTransactionStatus.PendingReference]: 202,
  [WagerTransactionStatus.Pending]: 202,
  [WagerTransactionStatus.Rejected]: 422,
  [WagerTransactionStatus.Failed]: 500,
};

export function transactionResultStatus(status: WagerTransactionStatus): number {
  return RESULT_STATUS[status];
}

export function presentTransactionResult(tx: WagerTransaction, idempotentReplay: boolean): TransactionResultBody {
  return {
    transactionId: tx.id,
    status: tx.status,
    balance: tx.resultBalance?.toJSON() ?? null,
    idempotentReplay,
    ...(tx.failureCode === undefined ? {} : { failureCode: tx.failureCode }),
    ...(tx.status === WagerTransactionStatus.Failed ? { retryable: false as const } : {}),
  };
}

export function presentTransaction(tx: WagerTransaction): TransactionBody {
  return {
    id: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    status: tx.status,
    failureCode: tx.failureCode ?? null,
    referenceExternalTransactionId: tx.referenceExternalTransactionId ?? null,
    referenceTransactionId: tx.referenceTransactionId ?? null,
    balance: tx.resultBalance?.toJSON() ?? null,
    createdAt: tx.createdAt.toISOString(),
    updatedAt: tx.updatedAt.toISOString(),
    processedAt: tx.processedAt?.toISOString() ?? null,
  };
}
