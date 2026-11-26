import { type ReconciliationReport } from '../../../../src/application/ports/repositories';
import { InboxMessage } from '../../../../src/domain/messaging/inbox-message';
import { OutboxMessage } from '../../../../src/domain/messaging/outbox-message';
import { Money } from '../../../../src/domain/money/money';
import { WagerTransaction } from '../../../../src/domain/wagering/wager-transaction';
import { Wallet } from '../../../../src/domain/wallet/wallet';
import { WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry';
import { AsyncMutex } from '../async-mutex';
import {
  inboxFromRow,
  inboxTable,
  inboxToRow,
  ledgerEntryFromRow,
  ledgerEntryToRow,
  ledgerTable,
  outboxFromRow,
  outboxTable,
  outboxToRow,
  reconciliationFromRow,
  reconciliationsTable,
  transactionFromRow,
  transactionsTable,
  transactionToRow,
  walletFromRow,
  walletsTable,
  walletToRow,
} from './rows';
import { Table } from './table';

export interface RecordedEvent {
  readonly id: string;
  readonly eventType: string;
  readonly aggregateId: string;
  readonly partitionKey: string;
  readonly published: boolean;
  /** The serialized envelope (eventId, eventType, correlationId, causationId, occurredAt, version, data). */
  readonly envelope: Readonly<Record<string, unknown>>;
  readonly data: Readonly<Record<string, unknown>>;
}

function dataOf(message: OutboxMessage): Readonly<Record<string, unknown>> {
  const data = message.payload['data'];
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error(`outbox message ${message.id} has no data object`);
  }
  return data as Readonly<Record<string, unknown>>;
}

/**
 * Committed state shared by every InMemoryUnitOfWork bound to it (one database
 * shared by several application instances), plus inspection helpers that read
 * committed rows the way an admin SQL client would, and seeding helpers that
 * write rows directly, bypassing constraints and triggers.
 */
export class InMemoryDatabase {
  readonly wallets = new Table(walletsTable);
  readonly transactions = new Table(transactionsTable);
  readonly ledger = new Table(ledgerTable);
  readonly inbox = new Table(inboxTable);
  readonly outbox = new Table(outboxTable);
  readonly reconciliations = new Table(reconciliationsTable);
  /** Emulates row locks: serialized units of work run one at a time. */
  readonly lock = new AsyncMutex();

  // ---- inspection (committed state only) ---------------------------------

  wallet(walletId: string): Wallet | undefined {
    const row = this.wallets.get(walletId);
    return row === undefined ? undefined : walletFromRow(row);
  }

  allWallets(): Wallet[] {
    return this.wallets.all().map(walletFromRow);
  }

  /** The wallet, failing loudly when it does not exist. */
  requireWallet(walletId: string): Wallet {
    const wallet = this.wallet(walletId);
    if (wallet === undefined) throw new Error(`wallet ${walletId} does not exist`);
    return wallet;
  }

  transaction(transactionId: string): WagerTransaction | undefined {
    const row = this.transactions.get(transactionId);
    return row === undefined ? undefined : transactionFromRow(row);
  }

  transactionByExternalId(providerId: string, externalTransactionId: string): WagerTransaction | undefined {
    const row = this.transactions
      .all()
      .find((candidate) => candidate.providerId === providerId && candidate.externalTransactionId === externalTransactionId);
    return row === undefined ? undefined : transactionFromRow(row);
  }

  /** The transaction, failing loudly when it does not exist. */
  requireTransaction(providerId: string, externalTransactionId: string): WagerTransaction {
    const tx = this.transactionByExternalId(providerId, externalTransactionId);
    if (tx === undefined) throw new Error(`transaction ${providerId}/${externalTransactionId} does not exist`);
    return tx;
  }

  /** Every transaction, oldest first. */
  allTransactions(): WagerTransaction[] {
    return this.transactions
      .all()
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .map(transactionFromRow);
  }

  /** Ledger entries ordered by wallet and version (oldest first). */
  ledgerEntries(walletId?: string): WalletLedgerEntry[] {
    return this.ledger
      .all()
      .filter((row) => walletId === undefined || row.walletId === walletId)
      .sort((a, b) => a.walletId.localeCompare(b.walletId) || a.walletVersion - b.walletVersion)
      .map(ledgerEntryFromRow);
  }

  inboxMessages(): InboxMessage[] {
    return this.inbox.all().map(inboxFromRow);
  }

  /** Outbox messages in relay order (occurredAt, then id). */
  outboxMessages(): OutboxMessage[] {
    return this.outbox
      .all()
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id))
      .map(outboxFromRow);
  }

  /** Event types in the outbox, in relay order. */
  outboxEventTypes(): string[] {
    return this.outboxMessages().map((message) => message.eventType);
  }

  /** Outbox messages produced for one aggregate (wallet id or transaction id). */
  outboxMessagesFor(aggregateId: string): OutboxMessage[] {
    return this.outboxMessages().filter((message) => message.aggregateId === aggregateId);
  }

  /** Integration events in the outbox, in relay order, with their envelope and data. */
  events(): RecordedEvent[] {
    return this.outboxMessages().map((message) => ({
      id: message.id,
      eventType: message.eventType,
      aggregateId: message.aggregateId,
      partitionKey: message.partitionKey,
      published: !message.isPending(),
      envelope: message.payload,
      data: dataOf(message),
    }));
  }

  /** Events about one transaction (transaction events and the balance changes it caused). */
  eventsFor(transactionId: string): RecordedEvent[] {
    return this.events().filter((event) => event.data['transactionId'] === transactionId);
  }

  reconciliationReports(): ReconciliationReport[] {
    return this.reconciliations
      .all()
      .sort((a, b) => a.checkedAt.getTime() - b.checkedAt.getTime() || a.id.localeCompare(b.id))
      .map(reconciliationFromRow);
  }

  /**
   * The final invariant of every test: `wallet.balance == balance rebuilt from
   * the ledger`, plus the chain rules (gapless versions, each entry starting
   * where the previous one ended, last entry matching the wallet). Returns a
   * human-readable list of violations, empty when the wallet is consistent.
   */
  ledgerConsistencyIssues(walletId: string): string[] {
    const wallet = this.wallet(walletId);
    if (wallet === undefined) return [`wallet ${walletId} does not exist`];
    const entries = this.ledgerEntries(walletId);
    const issues: string[] = [];

    let rebuilt = Money.zero(wallet.currency);
    entries.forEach((entry, index) => {
      rebuilt = rebuilt.add(entry.signedAmount());
      if (!entry.isBalanced()) issues.push(`entry v${entry.walletVersion} is not balanced`);
      const previous = entries[index - 1];
      if (previous === undefined) {
        if (!entry.balanceBefore.isZero() || entry.walletVersion > 2) {
          issues.push(`first entry v${entry.walletVersion} does not start an empty wallet`);
        }
        return;
      }
      if (entry.walletVersion !== previous.walletVersion + 1) {
        issues.push(`version gap between v${previous.walletVersion} and v${entry.walletVersion}`);
      }
      if (!entry.balanceBefore.equals(previous.balanceAfter)) {
        issues.push(`entry v${entry.walletVersion} does not start at the previous balanceAfter`);
      }
    });

    if (!rebuilt.equals(wallet.balance)) {
      issues.push(`stored balance ${wallet.balance.toString()} differs from the ledger balance ${rebuilt.toString()}`);
    }
    const last = entries.at(-1);
    if (last === undefined) {
      if (wallet.version !== 1 || !wallet.balance.isZero()) {
        issues.push('a wallet without ledger entries must be at version 1 with a zero balance');
      }
    } else {
      if (last.walletVersion !== wallet.version) {
        issues.push(`wallet version ${wallet.version} differs from the last entry v${last.walletVersion}`);
      }
      if (!last.balanceAfter.equals(wallet.balance)) {
        issues.push('the last entry balanceAfter differs from the wallet balance');
      }
    }
    return issues;
  }

  /** `ledgerConsistencyIssues` of every wallet that has any; `{}` when all wallets are consistent. */
  ledgerIssuesByWallet(): Record<string, string[]> {
    const inconsistent: Record<string, string[]> = {};
    for (const wallet of this.allWallets()) {
      const issues = this.ledgerConsistencyIssues(wallet.id);
      if (issues.length > 0) inconsistent[wallet.id] = issues;
    }
    return inconsistent;
  }

  // ---- seeding: direct writes that bypass constraints and triggers --------

  seedWallet(wallet: Wallet): void {
    this.wallets.put(walletToRow(wallet));
  }

  seedTransaction(tx: WagerTransaction): void {
    this.transactions.put(transactionToRow(tx));
  }

  seedLedgerEntry(entry: WalletLedgerEntry): void {
    this.ledger.put(ledgerEntryToRow(entry));
  }

  seedInboxMessage(message: InboxMessage): void {
    this.inbox.put(inboxToRow(message));
  }

  seedOutboxMessage(message: OutboxMessage): void {
    this.outbox.put(outboxToRow(message));
  }

  /** Simulates an out-of-band change (e.g. a manual UPDATE) of a wallet row. */
  tamperWallet(walletId: string, changes: { readonly balance?: Money; readonly version?: number }): void {
    const row = this.wallets.get(walletId);
    if (row === undefined) throw new Error(`wallet ${walletId} does not exist`);
    this.wallets.put({ ...row, balance: changes.balance ?? row.balance, version: changes.version ?? row.version });
  }
}
