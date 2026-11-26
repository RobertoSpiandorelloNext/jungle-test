import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { TransactionNotFoundError } from '../errors';
import { type UnitOfWork } from '../ports/unit-of-work';

export class GetWagerTransactionQuery {
  constructor(private readonly uow: UnitOfWork) {}

  async byId(transactionId: string): Promise<WagerTransaction> {
    const tx = await this.uow.run((scope) => scope.transactions.findById(transactionId), { readOnly: true });
    if (tx === null) throw new TransactionNotFoundError(transactionId);
    return tx;
  }

  async byExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction> {
    const tx = await this.uow.run(
      (scope) => scope.transactions.findByExternalId(providerId, externalTransactionId),
      { readOnly: true },
    );
    if (tx === null) throw new TransactionNotFoundError(`${providerId}/${externalTransactionId}`);
    return tx;
  }
}
