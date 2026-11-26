import { fromMinorUnits, toMinorUnits } from '../../support/database';
import { type Wager, type WalletRef, wager } from './api';

/*
 * Expected-outcome model for wallet workloads: every planned operation knows its
 * effect on the balance, so a test can submit the operations in any order, on any
 * channel and any number of times, and still compute the one correct final
 * balance (each operation applied exactly once, all of them PROCESSED).
 */

export interface PlannedOperation {
  readonly wager: Wager;
  /** Signed effect on the balance, in minor units, once PROCESSED. */
  readonly effect: bigint;
}

export class WalletScript {
  readonly operations: PlannedOperation[] = [];
  private readonly effects = new Map<string, bigint>();

  constructor(
    readonly wallet: WalletRef,
    readonly initialBalance: string,
  ) {}

  bet(amount: string): Wager {
    return this.plan(wager(this.wallet, 'BET', amount), -toMinorUnits(amount));
  }

  win(bet: Wager, amount: string): Wager {
    return this.plan(wager(this.wallet, 'WIN', amount, { reference: bet }), toMinorUnits(amount));
  }

  loss(bet: Wager): Wager {
    return this.plan(wager(this.wallet, 'LOSS', '0.00', { reference: bet }), 0n);
  }

  /** Credits back the stake of `bet`. */
  refund(bet: Wager): Wager {
    return this.plan(wager(this.wallet, 'REFUND', bet.money.amount, { reference: bet }), toMinorUnits(bet.money.amount));
  }

  /** Reverses `target` (BET, WIN or REFUND): the opposite of its effect. */
  rollback(target: Wager): Wager {
    const reversed = this.effects.get(target.externalTransactionId);
    if (reversed === undefined) throw new Error(`rollback of an unplanned operation ${target.externalTransactionId}`);
    return this.plan(wager(this.wallet, 'ROLLBACK', target.money.amount, { reference: target }), -reversed);
  }

  /** Balance once every planned operation is PROCESSED exactly once. */
  expectedBalance(): string {
    const total = this.operations.reduce((sum, operation) => sum + operation.effect, toMinorUnits(this.initialBalance));
    return fromMinorUnits(total);
  }

  /** Expected balance after the first `count` operations (sequential submission). */
  balanceAfter(count: number): string {
    const total = this.operations
      .slice(0, count)
      .reduce((sum, operation) => sum + operation.effect, toMinorUnits(this.initialBalance));
    return fromMinorUnits(total);
  }

  private plan(operation: Wager, effect: bigint): Wager {
    this.operations.push({ wager: operation, effect });
    this.effects.set(operation.externalTransactionId, effect);
    return operation;
  }
}

/** Operations of each round of planMixedOperations, by `round % 7`. */
const ROUND_SIZES = [2, 2, 2, 3, 2, 3, 1] as const;

/**
 * Plans exactly `count` operations as a deterministic mix of rounds covering
 * every kind and reversal path: BET→WIN, BET→LOSS, BET→REFUND,
 * BET→WIN→ROLLBACK(WIN), BET→ROLLBACK(BET), BET→REFUND→ROLLBACK(REFUND) and
 * single BETs (also used to fill up when a whole round does not fit). Amounts vary
 * with `seed` so that wallets differ.
 */
export function planMixedOperations(script: WalletScript, count: number, seed = 0): void {
  const cents = (base: number, index: number): string => {
    const minor = BigInt(base * 100 + ((seed * 37 + index * 11) % 97));
    return fromMinorUnits(minor);
  };
  const target = script.operations.length + count;
  let round = 0;
  while (script.operations.length < target) {
    const kind = round % 7;
    const stake = cents(5 + kind, round);
    const bet = script.bet(stake);
    // A round that does not fit any more degrades to a single BET.
    if ((ROUND_SIZES[kind] ?? 1) <= target - script.operations.length + 1) {
      planFollowUps(script, bet, kind, cents(12 + kind, round));
    }
    round += 1;
  }
}

function planFollowUps(script: WalletScript, bet: Wager, kind: number, prize: string): void {
  switch (kind) {
    case 0:
      script.win(bet, prize);
      break;
    case 1:
      script.loss(bet);
      break;
    case 2:
      script.refund(bet);
      break;
    case 3:
      script.rollback(script.win(bet, prize));
      break;
    case 4:
      script.rollback(bet);
      break;
    case 5:
      script.rollback(script.refund(bet));
      break;
    default:
      break;
  }
}

/** Planned operations of several scripts, as one list (in plan order per wallet). */
export function allOperations(scripts: readonly WalletScript[]): PlannedOperation[] {
  return scripts.flatMap((script) => script.operations);
}
