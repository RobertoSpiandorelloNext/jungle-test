import { Money } from '../money/money';
import { DomainError } from '../shared/domain-error';

export enum LedgerDirection {
  Debit = 'DEBIT',
  Credit = 'CREDIT',
}

export function oppositeDirection(direction: LedgerDirection): LedgerDirection {
  return direction === LedgerDirection.Debit ? LedgerDirection.Credit : LedgerDirection.Debit;
}

export interface LedgerEntryState {
  readonly id: string;
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly money: Money;
  readonly balanceBefore: Money;
  readonly balanceAfter: Money;
  /** Wallet version produced by this movement (gapless per wallet). */
  readonly walletVersion: number;
  readonly createdAt: Date;
}

export type CreateLedgerEntryProps = LedgerEntryState;

export class InvalidLedgerEntryError extends DomainError {
  override readonly code = 'INVALID_LEDGER_ENTRY';

  constructor(reason: string) {
    super(`Invalid ledger entry: ${reason}`);
  }
}

/**
 * Immutable record of one balance movement. There are no setters and no
 * transition methods; instances are frozen. `create` validates the arithmetic
 * (`balanceBefore ± money === balanceAfter`), `rehydrate` trusts persisted state.
 */
export class WalletLedgerEntry {
  private constructor(
    readonly id: string,
    readonly walletId: string,
    readonly transactionId: string,
    readonly direction: LedgerDirection,
    readonly money: Money,
    readonly balanceBefore: Money,
    readonly balanceAfter: Money,
    readonly walletVersion: number,
    readonly createdAt: Date,
  ) {
    Object.freeze(this);
  }

  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    const { money, balanceBefore, balanceAfter } = props;
    if (props.direction !== LedgerDirection.Debit && props.direction !== LedgerDirection.Credit) {
      throw new InvalidLedgerEntryError(`unknown direction ${String(props.direction)}`);
    }
    if (!money.isPositive()) {
      throw new InvalidLedgerEntryError('movement amount must be positive');
    }
    if (!balanceBefore.hasCurrency(money.currency) || !balanceAfter.hasCurrency(money.currency)) {
      throw new InvalidLedgerEntryError('movement and balances must share the same currency');
    }
    if (balanceBefore.isNegative() || balanceAfter.isNegative()) {
      throw new InvalidLedgerEntryError('balances must never be negative');
    }
    if (!Number.isSafeInteger(props.walletVersion) || props.walletVersion < 1) {
      throw new InvalidLedgerEntryError('walletVersion must be a positive integer');
    }
    const entry = new WalletLedgerEntry(
      props.id,
      props.walletId,
      props.transactionId,
      props.direction,
      money,
      balanceBefore,
      balanceAfter,
      props.walletVersion,
      new Date(props.createdAt),
    );
    if (!entry.isBalanced()) {
      throw new InvalidLedgerEntryError('balanceBefore ± amount must equal balanceAfter');
    }
    return entry;
  }

  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      state.walletVersion,
      state.createdAt,
    );
  }

  /**
   * `balanceBefore ± money === balanceAfter`, computed on minor units so it never
   * throws (no overflow, no currency error): it only answers the question.
   */
  isBalanced(): boolean {
    const currency = this.money.currency;
    if (!this.balanceBefore.hasCurrency(currency) || !this.balanceAfter.hasCurrency(currency)) return false;
    const delta = this.direction === LedgerDirection.Credit ? this.money.minorUnits : -this.money.minorUnits;
    return this.balanceBefore.minorUnits + delta === this.balanceAfter.minorUnits;
  }

  /** Signed effect on the balance: positive for credits, negative for debits. */
  signedAmount(): Money {
    return this.direction === LedgerDirection.Credit ? this.money : this.money.negate();
  }
}
