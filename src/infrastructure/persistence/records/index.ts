import { InboxMessageSchema } from './inbox-message-record';
import { LedgerEntrySchema } from './ledger-entry-record';
import { OutboxMessageSchema } from './outbox-message-record';
import { WagerTransactionSchema } from './wager-transaction-record';
import { WalletReconciliationSchema } from './wallet-reconciliation-record';
import { WalletSchema } from './wallet-record';

export { InboxMessageRecord, InboxMessageSchema } from './inbox-message-record';
export { LedgerEntryRecord, LedgerEntrySchema } from './ledger-entry-record';
export { OutboxMessageRecord, OutboxMessageSchema } from './outbox-message-record';
export { WagerTransactionRecord, WagerTransactionSchema } from './wager-transaction-record';
export { WalletReconciliationRecord, WalletReconciliationSchema } from './wallet-reconciliation-record';
export { WalletRecord, WalletSchema } from './wallet-record';

/** Every table mapping registered with the ORM. The schema itself is owned by the migrations. */
export const PERSISTENCE_SCHEMAS = [
  WalletSchema,
  WagerTransactionSchema,
  LedgerEntrySchema,
  InboxMessageSchema,
  OutboxMessageSchema,
  WalletReconciliationSchema,
] as const;
