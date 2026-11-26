/**
 * Stable, machine-readable reasons for a terminal non-success outcome.
 *
 * Every code is final for the idempotency key it was produced for: resending the
 * same key returns the same outcome. `providerAction` tells the provider what to
 * do next without parsing human-readable messages.
 */
export enum FailureCode {
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  PlayerWalletMismatch = 'PLAYER_WALLET_MISMATCH',
  BalanceLimitExceeded = 'BALANCE_LIMIT_EXCEEDED',
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  ReferenceKindNotAllowed = 'REFERENCE_KIND_NOT_ALLOWED',
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  ReferenceWalletMismatch = 'REFERENCE_WALLET_MISMATCH',
  ReferencePlayerMismatch = 'REFERENCE_PLAYER_MISMATCH',
  ReferenceRoundMismatch = 'REFERENCE_ROUND_MISMATCH',
  ReferenceCurrencyMismatch = 'REFERENCE_CURRENCY_MISMATCH',
  ReferenceAmountMismatch = 'REFERENCE_AMOUNT_MISMATCH',
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  ProcessingFailed = 'PROCESSING_FAILED',
}

export type FailureCategory = 'funds' | 'ownership' | 'reference' | 'limit' | 'infrastructure';

/**
 * - `ABANDON`: the operation can never succeed as sent; do not resend.
 * - `FIX_AND_RESUBMIT`: correct the payload and submit it as a NEW transaction
 *   (new externalTransactionId and idempotency key).
 * - `MANUAL_REVIEW`: operationally relevant situation that needs a human.
 */
export type ProviderAction = 'ABANDON' | 'FIX_AND_RESUBMIT' | 'MANUAL_REVIEW';

export interface FailureCodeInfo {
  readonly category: FailureCategory;
  /** Terminal status a transaction takes when it fails with this code. */
  readonly status: 'REJECTED' | 'FAILED';
  readonly providerAction: ProviderAction;
  readonly description: string;
}

export const FAILURE_CODES: Readonly<Record<FailureCode, FailureCodeInfo>> = Object.freeze({
  [FailureCode.InsufficientFunds]: {
    category: 'funds',
    status: 'REJECTED',
    providerAction: 'ABANDON',
    description: 'The wallet balance is lower than the bet amount.',
  },
  [FailureCode.ReversalInsufficientFunds]: {
    category: 'funds',
    status: 'REJECTED',
    providerAction: 'MANUAL_REVIEW',
    description:
      'Reversing the referenced credit would make the balance negative; the funds were already spent.',
  },
  [FailureCode.CurrencyMismatch]: {
    category: 'ownership',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'The operation currency differs from the wallet currency.',
  },
  [FailureCode.PlayerWalletMismatch]: {
    category: 'ownership',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'The wallet does not belong to the informed player.',
  },
  [FailureCode.BalanceLimitExceeded]: {
    category: 'limit',
    status: 'REJECTED',
    providerAction: 'MANUAL_REVIEW',
    description: 'The credit would exceed the maximum supported balance.',
  },
  [FailureCode.ReferenceNotFound]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'The referenced transaction did not arrive within the pending-reference window.',
  },
  [FailureCode.ReferenceKindNotAllowed]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'The referenced transaction kind cannot be referenced by this operation.',
  },
  [FailureCode.ReferenceNotProcessed]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'ABANDON',
    description: 'The referenced transaction was rejected or failed, so there is nothing to act upon.',
  },
  [FailureCode.ReferenceWalletMismatch]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'The referenced transaction belongs to another wallet.',
  },
  [FailureCode.ReferencePlayerMismatch]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'The referenced transaction belongs to another player.',
  },
  [FailureCode.ReferenceRoundMismatch]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'The referenced transaction belongs to another round.',
  },
  [FailureCode.ReferenceCurrencyMismatch]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'The referenced transaction uses another currency.',
  },
  [FailureCode.ReferenceAmountMismatch]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'FIX_AND_RESUBMIT',
    description: 'Reversals must carry exactly the amount of the referenced transaction.',
  },
  [FailureCode.ReferenceAlreadyReversed]: {
    category: 'reference',
    status: 'REJECTED',
    providerAction: 'ABANDON',
    description: 'The referenced transaction has already been reversed.',
  },
  [FailureCode.ProcessingFailed]: {
    category: 'infrastructure',
    status: 'FAILED',
    providerAction: 'MANUAL_REVIEW',
    description: 'Processing failed permanently after the retry budget was exhausted.',
  },
});

export function isRejectionCode(code: FailureCode): boolean {
  return FAILURE_CODES[code].status === 'REJECTED';
}

export function isFailureCode(value: string): value is FailureCode {
  return Object.prototype.hasOwnProperty.call(FAILURE_CODES, value);
}
