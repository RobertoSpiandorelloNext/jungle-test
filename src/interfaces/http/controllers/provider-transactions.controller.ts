import { Controller, Get, Inject, Param, UseGuards } from '@nestjs/common';
import { GetWagerTransactionQuery } from '../../../application/wagering/wager-transaction-queries';
import { enrichLogContext } from '../../../shared/log-context';
import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { type TransactionBody, presentTransaction } from '../presenters/wager-transaction.presenter';
import { externalIdParam, providerIdParam } from '../validation/request-schemas';

/** Lookup by the provider's own transaction id (the guard checks `:providerId` against the caller). */
@Controller('providers/:providerId/wagering/transactions')
@UseGuards(ProviderAuthGuard)
export class ProviderTransactionsController {
  constructor(@Inject(GetWagerTransactionQuery) private readonly transactions: GetWagerTransactionQuery) {}

  @Get(':externalTransactionId')
  async getByExternalId(
    @Param('providerId', providerIdParam()) providerId: string,
    @Param('externalTransactionId', externalIdParam()) externalTransactionId: string,
  ): Promise<TransactionBody> {
    enrichLogContext({ providerId });
    const transaction = await this.transactions.byExternalId(providerId, externalTransactionId);
    enrichLogContext({ transactionId: transaction.id, walletId: transaction.walletId });
    return presentTransaction(transaction);
  }
}
