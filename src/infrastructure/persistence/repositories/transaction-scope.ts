import { type EntityManager } from '@mikro-orm/postgresql';
import { type TransactionScope } from '../../../application/ports/unit-of-work';
import { MikroOrmInboxRepository } from './mikro-orm-inbox-repository';
import { MikroOrmLedgerRepository } from './mikro-orm-ledger-repository';
import { MikroOrmOutboxRepository } from './mikro-orm-outbox-repository';
import { MikroOrmReconciliationRepository } from './mikro-orm-reconciliation-repository';
import { MikroOrmWagerTransactionRepository } from './mikro-orm-wager-transaction-repository';
import { MikroOrmWalletRepository } from './mikro-orm-wallet-repository';

/** Repositories bound to the EntityManager of one open SQL transaction. */
export function createTransactionScope(em: EntityManager): TransactionScope {
  return Object.freeze({
    wallets: new MikroOrmWalletRepository(em),
    transactions: new MikroOrmWagerTransactionRepository(em),
    ledger: new MikroOrmLedgerRepository(em),
    inbox: new MikroOrmInboxRepository(em),
    outbox: new MikroOrmOutboxRepository(em),
    reconciliations: new MikroOrmReconciliationRepository(em),
  });
}
