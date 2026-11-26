import { Body, Controller, Get, Inject, Param, Post, Res, UseGuards } from '@nestjs/common';
import type { ProviderIdentity } from '../../../application/ports/provider-identity';
import {
  type SubmitWagerTransactionResult,
  SubmitWagerTransactionUseCase,
} from '../../../application/wagering/submit-wager-transaction';
import { GetWagerTransactionQuery } from '../../../application/wagering/wager-transaction-queries';
import type { WagerTransaction } from '../../../domain/wagering/wager-transaction';
import { enrichLogContext } from '../../../shared/log-context';
import {
  type WagerTransactionRequest,
  wagerTransactionRequestSchema,
} from '../../contracts/wager-transaction-request';
import { AuthenticatedProvider, assertProviderAccess } from '../auth/provider-access';
import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { RequestCorrelationId } from '../context/request-correlation-id.decorator';
import type { HttpResponse } from '../http-types';
import {
  type TransactionBody,
  type TransactionResultBody,
  presentTransaction,
  presentTransactionResult,
  transactionResultStatus,
} from '../presenters/wager-transaction.presenter';
import { IdempotencyKey } from '../validation/idempotency-key';
import { uuidParam } from '../validation/request-schemas';
import { ZodValidationPipe } from '../validation/zod-validation.pipe';

@Controller('wagering/transactions')
@UseGuards(ProviderAuthGuard)
export class WagerTransactionsController {
  constructor(
    @Inject(SubmitWagerTransactionUseCase) private readonly submitTransaction: SubmitWagerTransactionUseCase,
    @Inject(GetWagerTransactionQuery) private readonly transactions: GetWagerTransactionQuery,
  ) {}

  /**
   * Same use case as the SQS consumer. The status code tells the provider what
   * happened without parsing messages: 200 PROCESSED, 202 PENDING_REFERENCE,
   * 422 REJECTED (see failureCode), 500 FAILED; replays answer the original
   * outcome with `idempotentReplay: true`.
   */
  @Post()
  async submit(
    @IdempotencyKey() idempotencyKey: string,
    @Body(new ZodValidationPipe(wagerTransactionRequestSchema)) body: WagerTransactionRequest,
    @AuthenticatedProvider() identity: ProviderIdentity | undefined,
    @RequestCorrelationId() correlationId: string,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<TransactionResultBody> {
    assertProviderAccess(identity, body.providerId);
    enrichLogContext({ providerId: body.providerId, walletId: body.walletId });

    const result = await this.submitTransaction.execute({
      providerId: body.providerId,
      externalTransactionId: body.externalTransactionId,
      idempotencyKey,
      playerId: body.playerId,
      walletId: body.walletId,
      roundId: body.roundId,
      gameId: body.gameId,
      kind: body.kind,
      money: body.money,
      referenceExternalTransactionId: body.referenceExternalTransactionId,
      channel: 'http',
      correlationId,
    });
    const { transaction, idempotentReplay } = completedOutcome(result);
    enrichLogContext({ transactionId: transaction.id });

    response.statusCode = transactionResultStatus(transaction.status);
    response.setHeader('Location', `/wagering/transactions/${transaction.id}`);
    return presentTransactionResult(transaction, idempotentReplay);
  }

  @Get(':transactionId')
  async get(
    @Param('transactionId', uuidParam()) transactionId: string,
    @AuthenticatedProvider() identity: ProviderIdentity | undefined,
  ): Promise<TransactionBody> {
    enrichLogContext({ transactionId });
    const transaction = await this.transactions.byId(transactionId);
    assertProviderAccess(identity, transaction.providerId);
    enrichLogContext({ providerId: transaction.providerId, walletId: transaction.walletId });
    return presentTransaction(transaction);
  }
}

function completedOutcome(result: SubmitWagerTransactionResult): {
  readonly transaction: WagerTransaction;
  readonly idempotentReplay: boolean;
} {
  if (result.type === 'completed') return result;
  // Only queue deliveries carry an inbox entry, so HTTP should never see a
  // duplicate message; if it does, it is answered as the replay it is.
  if (result.transaction !== null) return { transaction: result.transaction, idempotentReplay: true };
  throw new Error('Duplicate message reported without a stored transaction');
}
