import { Money } from '../../../src/domain/money/money';
import {
  type CreateWagerTransactionProps,
  WagerTransaction,
  WagerTransactionKind,
} from '../../../src/domain/wagering/wager-transaction';
import { Wallet, type WalletState } from '../../../src/domain/wallet/wallet';
import { DEFAULT_TEST_INSTANT } from './fixed-clock';

/** Player and wallet ids of the challenge examples. */
export const PLAYER_ID = '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1';
export const WALLET_ID = '0192f291-27dd-7d3f-8071-5f8685deef37';
export const OTHER_PLAYER_ID = '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a2';
export const OTHER_WALLET_ID = '0192f291-27dd-7d3f-8071-5f8685deef38';
/** A syntactically valid id that no test ever creates. */
export const UNKNOWN_ID = '0192f2ff-ffff-7fff-bfff-ffffffffffff';

export const PROVIDER_ID = 'provider-a';
export const OTHER_PROVIDER_ID = 'provider-b';
export const ROUND_ID = 'round-987';
export const GAME_ID = 'fortune-chimp';
/** Well-formed payload hash for domain objects built outside the use cases. */
export const SAMPLE_PAYLOAD_HASH = 'a'.repeat(64);

export function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

export function usd(amount: string): Money {
  return Money.from({ amount, currency: 'USD' });
}

/** Money from minor units (cents); the only way to obtain negative values. */
export function cents(minor: bigint, currency = 'BRL'): Money {
  return Money.fromMinorUnits(minor, currency);
}

export function instant(iso: string = DEFAULT_TEST_INSTANT): Date {
  return new Date(iso);
}

/** Wallet in an arbitrary persisted state (rehydrated, so nothing is validated). */
export function aWallet(overrides: Partial<WalletState> = {}): Wallet {
  const balance = overrides.balance ?? brl('100.00');
  return Wallet.rehydrate({
    id: WALLET_ID,
    playerId: PLAYER_ID,
    currency: balance.currency,
    balance,
    version: 1,
    createdAt: instant(),
    updatedAt: instant(),
    ...overrides,
  });
}

/** New PENDING provider transaction; defaults to the challenge example BET. */
export function aWagerTransaction(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  const providerId = overrides.providerId ?? PROVIDER_ID;
  const externalTransactionId = overrides.externalTransactionId ?? 'transaction-123';
  return WagerTransaction.create({
    id: '0192f298-345e-7e38-af88-e43f851a819d',
    providerId,
    externalTransactionId,
    idempotencyKey: `${providerId}:${externalTransactionId}`,
    payloadHash: SAMPLE_PAYLOAD_HASH,
    walletId: WALLET_ID,
    playerId: PLAYER_ID,
    roundId: ROUND_ID,
    gameId: GAME_ID,
    kind: WagerTransactionKind.Bet,
    money: brl('25.00'),
    createdAt: instant(),
    ...overrides,
  });
}
