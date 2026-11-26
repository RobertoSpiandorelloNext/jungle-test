import { Money, MoneyOverflowError, CurrencyMismatchError } from '../money/money';
import { DomainError, InvariantViolationError } from '../shared/domain-error';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

export interface WalletState {
  readonly id: string;
  readonly playerId: string;
  readonly currency: string;
  readonly balance: Money;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface OpenWalletProps {
  readonly id: string;
  readonly playerId: string;
  readonly initialBalance: Money;
  readonly openedAt: Date;
  /** Required when the initial balance is positive (internal OPENING transaction). */
  readonly opening?: { readonly transactionId: string; readonly entryId: string };
}

export interface OpenedWallet {
  readonly wallet: Wallet;
  /** CREDIT entry for the opening balance; `null` when the wallet opens with zero. */
  readonly openingEntry: WalletLedgerEntry | null;
}

export interface BalanceMovement {
  readonly entryId: string;
  readonly transactionId: string;
  readonly money: Money;
  readonly at: Date;
}

export class InsufficientFundsError extends DomainError {
  override readonly code = 'INSUFFICIENT_FUNDS';

  constructor(readonly walletId: string) {
    super(`Wallet ${walletId} has insufficient funds for this debit`);
  }
}

export class NonPositiveAmountError extends DomainError {
  override readonly code = 'NON_POSITIVE_AMOUNT';

  constructor() {
    super('Balance movements require a positive amount');
  }
}

export class BalanceLimitExceededError extends DomainError {
  override readonly code = 'BALANCE_LIMIT_EXCEEDED';

  constructor(readonly walletId: string) {
    super(`Credit would exceed the maximum balance supported for wallet ${walletId}`);
  }
}

/**
 * Wallet aggregate root.
 *
 * Invariants: the balance is never negative, the currency never changes, every
 * balance change produces exactly one ledger entry (returned by `debit`/`credit`),
 * and `version` starts at 1 and increments only when the balance changes, so the
 * ledger forms a gapless per-wallet sequence (`walletVersion`).
 */
export class Wallet {
  private constructor(
    readonly id: string,
    readonly playerId: string,
    readonly currency: string,
    private _balance: Money,
    private _version: number,
    readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): OpenedWallet {
    const { initialBalance } = props;
    if (initialBalance.isNegative()) {
      throw new InvariantViolationError('initial balance must not be negative');
    }
    const zero = Money.zero(initialBalance.currency);
    const wallet = new Wallet(
      props.id,
      props.playerId,
      initialBalance.currency,
      zero,
      1,
      props.openedAt,
      props.openedAt,
    );
    if (initialBalance.isZero()) {
      return { wallet, openingEntry: null };
    }
    if (props.opening === undefined) {
      throw new InvariantViolationError('a positive opening balance requires an opening transaction');
    }
    const openingEntry = WalletLedgerEntry.create({
      id: props.opening.entryId,
      walletId: wallet.id,
      transactionId: props.opening.transactionId,
      direction: LedgerDirection.Credit,
      money: initialBalance,
      balanceBefore: zero,
      balanceAfter: initialBalance,
      walletVersion: 1,
      createdAt: props.openedAt,
    });
    wallet._balance = initialBalance;
    return { wallet, openingEntry };
  }

  /** Reconstruction from persistence: trusts the stored state, validates nothing. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  ownedBy(playerId: string): boolean {
    return this.playerId === playerId;
  }

  acceptsCurrency(currency: string): boolean {
    return this.currency === currency;
  }

  canDebit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.isLessThan(money);
  }

  canCredit(money: Money): boolean {
    this.assertSameCurrency(money);
    try {
      this._balance.add(money);
      return true;
    } catch (error) {
      if (error instanceof MoneyOverflowError) return false;
      throw error;
    }
  }

  debit(movement: BalanceMovement): WalletLedgerEntry {
    this.assertMovable(movement.money);
    if (!this.canDebit(movement.money)) {
      throw new InsufficientFundsError(this.id);
    }
    return this.move(LedgerDirection.Debit, movement);
  }

  credit(movement: BalanceMovement): WalletLedgerEntry {
    this.assertMovable(movement.money);
    if (!this.canCredit(movement.money)) {
      throw new BalanceLimitExceededError(this.id);
    }
    return this.move(LedgerDirection.Credit, movement);
  }

  apply(direction: LedgerDirection, movement: BalanceMovement): WalletLedgerEntry {
    return direction === LedgerDirection.Debit ? this.debit(movement) : this.credit(movement);
  }

  toState(): WalletState {
    return {
      id: this.id,
      playerId: this.playerId,
      currency: this.currency,
      balance: this._balance,
      version: this._version,
      createdAt: this.createdAt,
      updatedAt: this._updatedAt,
    };
  }

  private move(direction: LedgerDirection, movement: BalanceMovement): WalletLedgerEntry {
    const balanceBefore = this._balance;
    const balanceAfter =
      direction === LedgerDirection.Credit
        ? balanceBefore.add(movement.money)
        : balanceBefore.subtract(movement.money);
    const nextVersion = this._version + 1;
    const entry = WalletLedgerEntry.create({
      id: movement.entryId,
      walletId: this.id,
      transactionId: movement.transactionId,
      direction,
      money: movement.money,
      balanceBefore,
      balanceAfter,
      walletVersion: nextVersion,
      createdAt: movement.at,
    });
    this._balance = balanceAfter;
    this._version = nextVersion;
    this._updatedAt = movement.at;
    return entry;
  }

  private assertMovable(money: Money): void {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new NonPositiveAmountError();
    }
  }

  private assertSameCurrency(money: Money): void {
    if (!money.hasCurrency(this.currency)) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}
