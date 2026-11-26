import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { CreateWalletUseCase } from '../../../application/wallets/create-wallet';
import { ReconcileWalletUseCase } from '../../../application/wallets/reconcile-wallet';
import { GetWalletQuery, ListLedgerEntriesQuery } from '../../../application/wallets/wallet-queries';
import { enrichLogContext } from '../../../shared/log-context';
import { type CreateWalletRequest, createWalletRequestSchema } from '../../contracts/wager-transaction-request';
import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { RequestCorrelationId } from '../context/request-correlation-id.decorator';
import type { HttpResponse } from '../http-types';
import {
  type CreatedWalletBody,
  type LedgerPageBody,
  type ReconciliationBody,
  type WalletBody,
  presentCreatedWallet,
  presentLedgerPage,
  presentReconciliation,
  presentWallet,
} from '../presenters/wallet.presenter';
import { type LedgerQuery, ledgerCursor, ledgerQuerySchema, uuidParam } from '../validation/request-schemas';
import { ZodValidationPipe } from '../validation/zod-validation.pipe';

@Controller('wallets')
@UseGuards(ProviderAuthGuard)
export class WalletsController {
  constructor(
    @Inject(CreateWalletUseCase) private readonly createWallet: CreateWalletUseCase,
    @Inject(GetWalletQuery) private readonly getWallet: GetWalletQuery,
    @Inject(ListLedgerEntriesQuery) private readonly listLedgerEntries: ListLedgerEntriesQuery,
    @Inject(ReconcileWalletUseCase) private readonly reconcileWallet: ReconcileWalletUseCase,
  ) {}

  /** 201 + Location. A positive initial balance is booked as an OPENING credit in the ledger. */
  @Post()
  @HttpCode(201)
  async create(
    @Body(new ZodValidationPipe(createWalletRequestSchema)) body: CreateWalletRequest,
    @RequestCorrelationId() correlationId: string,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<CreatedWalletBody> {
    const wallet = await this.createWallet.execute({
      playerId: body.playerId,
      initialBalance: body.initialBalance,
      correlationId,
    });
    enrichLogContext({ walletId: wallet.id });
    response.setHeader('Location', `/wallets/${wallet.id}`);
    return presentCreatedWallet(wallet);
  }

  @Get(':walletId')
  async get(@Param('walletId', uuidParam()) walletId: string): Promise<WalletBody> {
    enrichLogContext({ walletId });
    return presentWallet(await this.getWallet.execute(walletId));
  }

  /** Newest first; `cursor` is opaque and stable while new entries are appended. */
  @Get(':walletId/ledger')
  async ledger(
    @Param('walletId', uuidParam()) walletId: string,
    @Query(new ZodValidationPipe(ledgerQuerySchema)) query: LedgerQuery,
  ): Promise<LedgerPageBody> {
    enrichLogContext({ walletId });
    const page = await this.listLedgerEntries.execute(walletId, {
      cursor: ledgerCursor(query.cursor),
      limit: query.limit,
    });
    return presentLedgerPage(page);
  }

  /** Read-only check: divergences are reported (and logged/counted), never corrected. */
  @Post(':walletId/reconciliation')
  @HttpCode(200)
  async reconcile(@Param('walletId', uuidParam()) walletId: string): Promise<ReconciliationBody> {
    enrichLogContext({ walletId });
    return presentReconciliation(await this.reconcileWallet.execute(walletId));
  }
}
