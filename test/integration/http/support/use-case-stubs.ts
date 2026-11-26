import type { ReconciliationReport } from '../../../../src/application/ports/repositories';
import {
  type SubmitWagerTransactionCommand,
  type SubmitWagerTransactionResult,
  SubmitWagerTransactionUseCase,
} from '../../../../src/application/wagering/submit-wager-transaction';
import { GetWagerTransactionQuery } from '../../../../src/application/wagering/wager-transaction-queries';
import { type CreateWalletCommand, CreateWalletUseCase } from '../../../../src/application/wallets/create-wallet';
import { ReconcileWalletUseCase } from '../../../../src/application/wallets/reconcile-wallet';
import {
  GetWalletQuery,
  type LedgerPageResult,
  ListLedgerEntriesQuery,
} from '../../../../src/application/wallets/wallet-queries';
import type { WagerTransaction } from '../../../../src/domain/wagering/wager-transaction';
import type { Wallet } from '../../../../src/domain/wallet/wallet';

type Handler<A extends unknown[], R> = (...args: A) => Promise<R>;

/** One stubbed use-case method: records its calls and answers what the test configured. */
export class StubMethod<A extends unknown[], R> {
  readonly calls: A[] = [];
  private handler: Handler<A, R>;

  constructor(private readonly name: string) {
    this.handler = this.unconfigured();
  }

  resolves(value: R): void {
    this.handler = () => Promise.resolve(value);
  }

  rejects(error: unknown): void {
    this.handler = () => Promise.reject(error);
  }

  implement(handler: Handler<A, R>): void {
    this.handler = handler;
  }

  invoke(...args: A): Promise<R> {
    this.calls.push(args);
    return this.handler(...args);
  }

  get lastCall(): A {
    const call = this.calls.at(-1);
    if (call === undefined) throw new Error(`${this.name} was not called`);
    return call;
  }

  reset(): void {
    this.calls.length = 0;
    this.handler = this.unconfigured();
  }

  private unconfigured(): Handler<A, R> {
    return () => Promise.reject(new Error(`${this.name} was called but not stubbed by the test`));
  }
}

export interface LedgerOptions {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

/** Replaces the application use cases so the HTTP layer is exercised without persistence. */
export class UseCaseStubs {
  readonly createWallet = new StubMethod<[CreateWalletCommand], Wallet>('CreateWalletUseCase.execute');
  readonly getWallet = new StubMethod<[string], Wallet>('GetWalletQuery.execute');
  readonly listLedger = new StubMethod<[string, LedgerOptions], LedgerPageResult>('ListLedgerEntriesQuery.execute');
  readonly reconcile = new StubMethod<[string], ReconciliationReport>('ReconcileWalletUseCase.execute');
  readonly submit = new StubMethod<[SubmitWagerTransactionCommand], SubmitWagerTransactionResult>(
    'SubmitWagerTransactionUseCase.execute',
  );
  readonly transactionById = new StubMethod<[string], WagerTransaction>('GetWagerTransactionQuery.byId');
  readonly transactionByExternalId = new StubMethod<[string, string], WagerTransaction>(
    'GetWagerTransactionQuery.byExternalId',
  );

  /** [token, replacement] pairs for TestingModuleBuilder.overrideProvider. */
  overrides(): ReadonlyArray<readonly [unknown, unknown]> {
    return [
      [CreateWalletUseCase, { execute: (command: CreateWalletCommand) => this.createWallet.invoke(command) }],
      [GetWalletQuery, { execute: (walletId: string) => this.getWallet.invoke(walletId) }],
      [
        ListLedgerEntriesQuery,
        { execute: (walletId: string, options: LedgerOptions) => this.listLedger.invoke(walletId, options) },
      ],
      [ReconcileWalletUseCase, { execute: (walletId: string) => this.reconcile.invoke(walletId) }],
      [
        SubmitWagerTransactionUseCase,
        { execute: (command: SubmitWagerTransactionCommand) => this.submit.invoke(command) },
      ],
      [
        GetWagerTransactionQuery,
        {
          byId: (id: string) => this.transactionById.invoke(id),
          byExternalId: (providerId: string, externalId: string) =>
            this.transactionByExternalId.invoke(providerId, externalId),
        },
      ],
    ];
  }

  reset(): void {
    for (const stub of [
      this.createWallet,
      this.getWallet,
      this.listLedger,
      this.reconcile,
      this.submit,
      this.transactionById,
      this.transactionByExternalId,
    ]) {
      stub.reset();
    }
  }
}
