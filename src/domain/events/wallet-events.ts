import { type MoneyProps } from '../money/money';
import { Wallet } from '../wallet/wallet';
import { LedgerDirection, WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { type EventMetadata, IntegrationEvent } from './integration-event';

export interface WalletOpenedData {
  readonly walletId: string;
  readonly playerId: string;
  readonly currency: string;
  readonly initialBalance: MoneyProps;
  readonly walletVersion: number;
  readonly openedAt: string;
}

export class WalletOpened extends IntegrationEvent<WalletOpenedData> {
  override readonly eventType = 'WalletOpened';
  override readonly version = 1;

  static from(wallet: Wallet, meta: EventMetadata): WalletOpened {
    return new WalletOpened({
      ...meta,
      aggregateId: wallet.id,
      data: {
        walletId: wallet.id,
        playerId: wallet.playerId,
        currency: wallet.currency,
        initialBalance: wallet.balance.toJSON(),
        walletVersion: wallet.version,
        openedAt: wallet.createdAt.toISOString(),
      },
    });
  }
}

export interface WalletBalanceChangedData {
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly money: MoneyProps;
  readonly balanceBefore: MoneyProps;
  readonly balanceAfter: MoneyProps;
  readonly walletVersion: number;
}

/** Emitted only when the balance actually changes (never for LOSS or rejections). */
export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  override readonly eventType = 'WalletBalanceChanged';
  override readonly version = 1;

  static from(wallet: Wallet, entry: WalletLedgerEntry, meta: EventMetadata): WalletBalanceChanged {
    return new WalletBalanceChanged({
      ...meta,
      aggregateId: wallet.id,
      data: {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: entry.walletVersion,
      },
    });
  }
}
