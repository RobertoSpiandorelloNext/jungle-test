import { Wallet } from '../../../domain/wallet/wallet';
import { WalletRecord } from '../records/wallet-record';
import { moneyFromColumn } from './column-values';

export function toWalletRecord(wallet: Wallet): WalletRecord {
  const state = wallet.toState();
  return WalletRecord.of({
    id: state.id,
    playerId: state.playerId,
    currency: state.currency,
    balance: state.balance.toString(),
    version: state.version,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  });
}

export function toWallet(record: WalletRecord): Wallet {
  return Wallet.rehydrate({
    id: record.id,
    playerId: record.playerId,
    currency: record.currency,
    balance: moneyFromColumn(record.balance, record.currency, 'wallets.balance'),
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
}
