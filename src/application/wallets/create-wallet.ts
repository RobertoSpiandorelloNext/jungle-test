import { type EventMetadata, IntegrationEvent } from '../../domain/events/integration-event';
import { WagerTransactionProcessed } from '../../domain/events/wagering-events';
import { WalletBalanceChanged, WalletOpened } from '../../domain/events/wallet-events';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { Money } from '../../domain/money/money';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { Wallet } from '../../domain/wallet/wallet';
import { type Clock } from '../../shared/clock';
import { type IdGenerator } from '../../shared/ids';
import { type AppLogger } from '../ports/logger';
import { type UnitOfWork } from '../ports/unit-of-work';
import { openingPayloadHash } from '../wagering/payload-hash';

export interface CreateWalletCommand {
  readonly playerId: string;
  readonly initialBalance: Money;
  readonly correlationId: string;
}

/**
 * Opens a wallet. A positive initial balance is booked as an internal OPENING
 * transaction with its CREDIT ledger entry in the same SQL transaction, so the
 * balance is backed by the ledger from the very first version.
 */
export class CreateWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly logger: AppLogger,
  ) {}

  async execute(command: CreateWalletCommand): Promise<Wallet> {
    const wallet = await this.uow.run(async (scope) => {
      const now = this.clock.now();
      const walletId = this.ids.next();
      const openingTransactionId = this.ids.next();
      const { wallet: opened, openingEntry } = Wallet.open({
        id: walletId,
        playerId: command.playerId,
        initialBalance: command.initialBalance,
        openedAt: now,
        opening: { transactionId: openingTransactionId, entryId: this.ids.next() },
      });
      await scope.wallets.insert(opened);

      const meta = (): EventMetadata => ({
        eventId: this.ids.next(),
        correlationId: command.correlationId,
        occurredAt: now,
      });
      const events: IntegrationEvent<unknown>[] = [WalletOpened.from(opened, meta())];
      if (openingEntry !== null) {
        const opening = WagerTransaction.opening({
          id: openingTransactionId,
          walletId,
          playerId: command.playerId,
          money: command.initialBalance,
          payloadHash: openingPayloadHash(walletId, command.playerId, command.initialBalance.toJSON()),
          at: now,
          correlationId: command.correlationId,
        });
        await scope.transactions.insert(opening);
        await scope.ledger.append(openingEntry);
        events.push(
          WagerTransactionProcessed.from(opening, meta()),
          WalletBalanceChanged.from(opened, openingEntry, meta()),
        );
      }
      await scope.outbox.add(events.map((event) => OutboxMessage.enqueue(event)));
      return opened;
    });
    this.logger.info({ walletId: wallet.id }, 'wallet opened');
    return wallet;
  }
}
