import { randomUUID } from 'node:crypto';
import { fromMinorUnits, toMinorUnits } from '../../test/support/database';
import { buildWagerEnvelope } from '../../test/support/sqs';
import type { Action, LoadConfig, OperationKind } from './config';
import { Fifo, Random } from './stats';

/*
 * The provider simulator. Each worker loops: pick a wallet (hot or cold), pick
 * an action from the mix, build a valid operation and send it over HTTP or SQS.
 *
 * Operations are realistic rounds: a BET opens a round; WIN, LOSS, REFUND and
 * ROLLBACK settle an open round of the same wallet (same round id, amounts equal
 * to the reference for reversals); a ROLLBACK may also revert a WIN. Follow-ups
 * of a BET sent through SQS may reach the API before the consumer applied the
 * BET: they are accepted as PENDING_REFERENCE (202) and resolved by the
 * pending-reference worker, which is exactly the out-of-order case of the
 * challenge. Duplicates are either late replays of a finished operation (same
 * key and payload, over HTTP or SQS, with the same or a new SQS messageId) or two
 * identical requests sent at the same time to two instances.
 *
 * HTTP replays of operations whose first answer is known are checked on the fly:
 * same transaction, `idempotentReplay: true` and, for terminal outcomes, the same
 * status, failure code and observed balance (challenge §7 rule 7).
 */

export type Channel = 'http' | 'sqs';

export interface WagerBody {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: OperationKind;
  readonly money: { readonly amount: string; readonly currency: string };
  readonly referenceExternalTransactionId?: string;
}

export interface LoadWallet {
  readonly index: number;
  readonly walletId: string;
  readonly playerId: string;
  readonly hot: boolean;
  readonly lowBalance: boolean;
  readonly initialBalance: string;
  /** BETs that can still be settled. */
  readonly openBets: Fifo<SentOperation>;
  /** WINs that a later ROLLBACK may revert. */
  readonly settledWins: Fifo<SentOperation>;
}

/** First definitive answer of the API to an operation (200, 202, 422 or a FAILED 500). */
export interface HttpOutcome {
  readonly status: number;
  readonly transactionId: string;
  readonly transactionStatus: string;
  readonly balance: string | null;
  readonly idempotentReplay: boolean;
  readonly failureCode: string | undefined;
}

export interface SentOperation {
  readonly body: WagerBody;
  readonly payload: string;
  readonly key: string;
  readonly channel: Channel;
  readonly wallet: LoadWallet;
  /** Host clock (same clock as the instances' timestamps) right before the first send. */
  readonly sentAtEpochMs: number;
  envelope: Record<string, unknown> | undefined;
  outcome: HttpOutcome | undefined;
  /** The first send completed: a definitive HTTP answer, or SQS accepted the message. */
  delivered: boolean;
}

export interface Sample {
  /** BET, WIN, LOSS, REFUND, ROLLBACK, REPLAY or CONCURRENT_DUPLICATE. */
  readonly label: string;
  readonly channel: Channel;
  readonly hot: boolean;
  /** ms since the run started (performance clock); the scheduled start when paced. */
  readonly startedAt: number;
  readonly latencyMs: number;
  /** HTTP status; -1 when no response arrived. SQS sends: 0 accepted, -1 failed. */
  readonly status: number;
  /** failureCode (422), problem code (other errors) or error name (no response). */
  readonly code: string | undefined;
  /** Index of the HTTP target; -1 for SQS. */
  readonly target: number;
}

export interface SqsChannel {
  send(envelope: Record<string, unknown>, groupId: string): Promise<void>;
}

export interface DuplicateCounters {
  httpReplays: number;
  /** HTTP replays whose original answer was known and was compared. */
  httpReplaysChecked: number;
  sqsSameMessageId: number;
  sqsNewMessageId: number;
  concurrentPairs: number;
  concurrentPairsChecked: number;
}

const GAMES = ['fortune-chimp', 'jungle-spins', 'banana-blackjack', 'canopy-crash'] as const;
const DEFINITIVE = new Set([200, 202, 422]);
const RECENT_CAPACITY = 4_096;
const MAX_RECORDED_VIOLATIONS = 50;
/** Share of the ROLLBACKs that revert a WIN (the others revert an open BET). */
const ROLLBACK_OF_WIN_SHARE = 0.3;
/** Share of the duplicates sent as two simultaneous identical requests (the rest are late replays). */
const CONCURRENT_DUPLICATE_SHARE = 1 / 3;

export interface WorkloadOptions {
  readonly config: LoadConfig;
  readonly providerId: string;
  readonly targets: readonly string[];
  readonly wallets: readonly LoadWallet[];
  readonly sqs: SqsChannel | undefined;
  /** performance.now() of the run start: sample times are relative to it. */
  readonly t0: number;
}

export class Workload {
  readonly samples: Sample[] = [];
  /** Every original operation (replays excluded), in send order. */
  readonly operations: SentOperation[] = [];
  readonly requestedActions: Record<string, number> = {};
  readonly duplicates: DuplicateCounters = {
    httpReplays: 0,
    httpReplaysChecked: 0,
    sqsSameMessageId: 0,
    sqsNewMessageId: 0,
    concurrentPairs: 0,
    concurrentPairsChecked: 0,
  };
  /** Follow-ups that found no open round on the chosen wallet and became BETs. */
  fallbacks = 0;
  violationCount = 0;
  readonly violations: string[] = [];

  private readonly recent: SentOperation[] = [];
  private readonly inFlightSqs = new Set<Promise<void>>();
  private readonly hot: readonly LoadWallet[];
  private readonly cold: readonly LoadWallet[];
  private nextTargetIndex = 0;
  private recording = true;

  constructor(private readonly options: WorkloadOptions) {
    this.hot = options.wallets.filter((wallet) => wallet.hot);
    this.cold = options.wallets.filter((wallet) => !wallet.hot);
    if (this.cold.length === 0) throw new Error('the workload needs at least one cold wallet');
  }

  /** Samples are recorded unless disabled (e.g. while measuring nothing). */
  setRecording(enabled: boolean): void {
    this.recording = enabled;
  }

  /** One closed-loop (or paced) worker; resolves after `stop()` returns true and its last request ended. */
  async runWorker(index: number, stop: () => boolean): Promise<void> {
    const { config } = this.options;
    const random = new Random((config.seed + 1) * 7_919 + index * 104_729);
    const intervalMs = config.targetRps === undefined ? 0 : (config.concurrency / config.targetRps) * 1_000;
    let nextAt = performance.now() + random.next() * intervalMs;
    while (!stop()) {
      let scheduled: number | undefined;
      if (intervalMs > 0) {
        const waitMs = nextAt - performance.now();
        if (waitMs > 0) await Bun.sleep(waitMs);
        if (stop()) break;
        scheduled = nextAt;
        nextAt += intervalMs;
      }
      await this.iteration(random, scheduled);
    }
  }

  private async iteration(random: Random, scheduled: number | undefined): Promise<void> {
    const action = random.weighted<Action>(this.options.config.mix);
    this.requestedActions[action] = (this.requestedActions[action] ?? 0) + 1;
    const wallet =
      this.hot.length > 0 && random.chance(this.options.config.hotShare) ? random.pick(this.hot) : random.pick(this.cold);
    switch (action) {
      case 'DUPLICATE':
        return this.duplicate(random, wallet, scheduled);
      case 'BET':
        return this.bet(random, wallet, scheduled);
      default:
        return this.followUp(random, wallet, action, scheduled);
    }
  }

  // ---- operations -------------------------------------------------------------

  private async bet(random: Random, wallet: LoadWallet, scheduled: number | undefined): Promise<void> {
    const body = this.body(wallet, 'BET', fromMinorUnits(BigInt(random.int(100, 5_000))), {
      roundId: `r-${randomUUID()}`,
      gameId: random.pick(GAMES),
    });
    const operation = this.operation(body, wallet, this.channel(random));
    await this.sendOriginal(operation, 'BET', scheduled, () => {
      if (opensRound(operation)) wallet.openBets.push(operation);
    });
  }

  private async followUp(
    random: Random,
    wallet: LoadWallet,
    kind: Exclude<OperationKind, 'BET'>,
    scheduled: number | undefined,
  ): Promise<void> {
    let reference: SentOperation | undefined;
    if (kind === 'ROLLBACK' && random.chance(ROLLBACK_OF_WIN_SHARE)) reference = wallet.settledWins.shift();
    reference ??= wallet.openBets.shift();
    if (reference === undefined) {
      this.fallbacks += 1;
      return this.bet(random, wallet, scheduled);
    }
    const referenceAmount = reference.body.money.amount;
    const amount =
      kind === 'WIN' ? winAmount(random, referenceAmount) : kind === 'LOSS' ? '0.00' : referenceAmount;
    const body = this.body(wallet, kind, amount, {
      roundId: reference.body.roundId,
      gameId: reference.body.gameId,
      reference: reference.body.externalTransactionId,
    });
    const operation = this.operation(body, wallet, this.channel(random));
    await this.sendOriginal(operation, kind, scheduled, () => {
      if (kind === 'WIN' && canBeRolledBack(operation)) wallet.settledWins.push(operation);
    });
  }

  private async duplicate(random: Random, wallet: LoadWallet, scheduled: number | undefined): Promise<void> {
    if (this.recent.length === 0 || random.chance(CONCURRENT_DUPLICATE_SHARE)) {
      return this.concurrentDuplicate(random, wallet, scheduled);
    }
    const original = random.pick(this.recent);
    if (this.channel(random) === 'sqs') {
      const sameMessageId = original.channel === 'sqs' && original.envelope !== undefined && random.chance(0.5);
      const envelope = sameMessageId && original.envelope !== undefined ? original.envelope : envelopeOf(original);
      if (sameMessageId) this.duplicates.sqsSameMessageId += 1;
      else this.duplicates.sqsNewMessageId += 1;
      await this.dispatchSqs(original, envelope, 'REPLAY', scheduled, () => undefined);
      return;
    }
    this.duplicates.httpReplays += 1;
    const replay = await this.post(original, 'REPLAY', this.target(), scheduled);
    if (replay === undefined || original.channel !== 'http' || original.outcome === undefined) return;
    this.duplicates.httpReplaysChecked += 1;
    this.checkReplay(original, original.outcome, replay);
  }

  /** The same new BET sent twice at the same time to two instances: exactly one must create it. */
  private async concurrentDuplicate(random: Random, wallet: LoadWallet, scheduled: number | undefined): Promise<void> {
    const body = this.body(wallet, 'BET', fromMinorUnits(BigInt(random.int(100, 5_000))), {
      roundId: `r-${randomUUID()}`,
      gameId: random.pick(GAMES),
    });
    const operation = this.operation(body, wallet, 'http');
    const first = this.target();
    const second = (first + 1) % this.options.targets.length;
    this.duplicates.concurrentPairs += 1;
    const [a, b] = await Promise.all([
      this.post(operation, 'BET', first, scheduled),
      this.post(operation, 'CONCURRENT_DUPLICATE', second, scheduled),
    ]);
    this.operations.push(operation);
    const created = [a, b].find((outcome) => outcome?.idempotentReplay === false) ?? a ?? b;
    operation.outcome = created;
    operation.delivered = created !== undefined;
    if (operation.delivered) this.remember(operation);
    if (a !== undefined && b !== undefined) {
      this.duplicates.concurrentPairsChecked += 1;
      const originals = [a, b].filter((outcome) => !outcome.idempotentReplay).length;
      if (a.transactionId !== b.transactionId || originals !== 1) {
        this.violation(
          `concurrent duplicate ${body.externalTransactionId}: transactions ${a.transactionId} / ${b.transactionId}, ` +
            `${originals} answer(s) with idempotentReplay=false`,
        );
      }
    }
    if (opensRound(operation)) wallet.openBets.push(operation);
  }

  private checkReplay(original: SentOperation, first: HttpOutcome, replay: HttpOutcome): void {
    const problems: string[] = [];
    if (replay.transactionId !== first.transactionId) problems.push(`transaction ${replay.transactionId} != ${first.transactionId}`);
    if (!replay.idempotentReplay) problems.push('idempotentReplay=false');
    const terminal = first.transactionStatus === 'PROCESSED' || first.transactionStatus === 'REJECTED';
    if (terminal) {
      if (replay.status !== first.status) problems.push(`status ${replay.status} != ${first.status}`);
      if (replay.balance !== first.balance) problems.push(`balance ${replay.balance} != ${first.balance}`);
      if (replay.failureCode !== first.failureCode) problems.push(`failureCode ${replay.failureCode} != ${first.failureCode}`);
    }
    if (problems.length > 0) {
      this.violation(`replay of ${original.body.kind} ${original.body.externalTransactionId}: ${problems.join('; ')}`);
    }
  }

  // ---- sending ------------------------------------------------------------------

  /**
   * Sends an original operation. HTTP is synchronous for the worker; SQS is handed
   * off (see dispatchSqs) so a slow broker does not change the HTTP concurrency.
   * `onDelivered` runs once the operation is known to be delivered.
   */
  private async sendOriginal(
    operation: SentOperation,
    label: string,
    scheduled: number | undefined,
    onDelivered: () => void,
  ): Promise<void> {
    this.operations.push(operation);
    if (operation.channel === 'sqs') {
      const envelope = envelopeOf(operation);
      operation.envelope = envelope;
      await this.dispatchSqs(operation, envelope, label, scheduled, (accepted) => {
        operation.delivered = accepted;
        if (!accepted) return;
        this.remember(operation);
        onDelivered();
      });
      return;
    }
    operation.outcome = await this.post(operation, label, this.target(), scheduled);
    operation.delivered = operation.outcome !== undefined;
    if (!operation.delivered) return;
    this.remember(operation);
    onDelivered();
  }

  /**
   * Starts an SQS send without waiting for it, like a producer publishing
   * asynchronously; at most `concurrency` sends are in flight (back-pressure).
   */
  private async dispatchSqs(
    operation: SentOperation,
    envelope: Record<string, unknown>,
    label: string,
    scheduled: number | undefined,
    onSettled: (accepted: boolean) => void,
  ): Promise<void> {
    while (this.inFlightSqs.size >= this.options.config.concurrency) await Promise.race(this.inFlightSqs);
    const task: Promise<void> = this.sendSqs(operation, envelope, label, scheduled)
      .then(onSettled)
      .finally(() => this.inFlightSqs.delete(task));
    this.inFlightSqs.add(task);
  }

  /** Waits for the SQS sends still in flight. */
  async flush(): Promise<void> {
    while (this.inFlightSqs.size > 0) await Promise.allSettled([...this.inFlightSqs]);
  }

  /** POST /wagering/transactions; returns the outcome when the answer is definitive. */
  private async post(
    operation: SentOperation,
    label: string,
    target: number,
    scheduled: number | undefined,
  ): Promise<HttpOutcome | undefined> {
    const startedAt = performance.now();
    let status = -1;
    let code: string | undefined;
    let outcome: HttpOutcome | undefined;
    try {
      const response = await fetch(`${this.options.targets[target]}/wagering/transactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': operation.key },
        body: operation.payload,
        signal: AbortSignal.timeout(this.options.config.requestTimeoutMs),
      });
      status = response.status;
      const document = parseJson(await response.text());
      outcome = toOutcome(status, document);
      if (status === 422) code = outcome?.failureCode ?? 'UNKNOWN_FAILURE_CODE';
      else if (status >= 300) code = stringField(document, 'code') ?? outcome?.failureCode ?? `HTTP_${status}`;
    } catch (error) {
      code = errorName(error);
    }
    this.record({
      label,
      channel: 'http',
      hot: operation.wallet.hot,
      startedAt: (scheduled ?? startedAt) - this.options.t0,
      latencyMs: performance.now() - (scheduled ?? startedAt),
      status,
      code,
      target,
    });
    return outcome !== undefined && (DEFINITIVE.has(status) || status === 500) ? outcome : undefined;
  }

  private async sendSqs(
    operation: SentOperation,
    envelope: Record<string, unknown>,
    label: string,
    scheduled: number | undefined,
  ): Promise<boolean> {
    const sqs = this.options.sqs;
    if (sqs === undefined) throw new Error('SQS channel is not configured');
    const startedAt = performance.now();
    let status = 0;
    let code: string | undefined;
    try {
      await sqs.send(envelope, operation.body.walletId);
    } catch (error) {
      status = -1;
      code = errorName(error);
    }
    this.record({
      label,
      channel: 'sqs',
      hot: operation.wallet.hot,
      startedAt: (scheduled ?? startedAt) - this.options.t0,
      latencyMs: performance.now() - (scheduled ?? startedAt),
      status,
      code,
      target: -1,
    });
    return status === 0;
  }

  // ---- helpers ------------------------------------------------------------------

  private body(
    wallet: LoadWallet,
    kind: OperationKind,
    amount: string,
    round: { readonly roundId: string; readonly gameId: string; readonly reference?: string },
  ): WagerBody {
    return {
      providerId: this.options.providerId,
      externalTransactionId: `${kind.toLowerCase()}-${randomUUID()}`,
      playerId: wallet.playerId,
      walletId: wallet.walletId,
      roundId: round.roundId,
      gameId: round.gameId,
      kind,
      money: { amount, currency: 'BRL' },
      ...(round.reference === undefined ? {} : { referenceExternalTransactionId: round.reference }),
    };
  }

  private operation(body: WagerBody, wallet: LoadWallet, channel: Channel): SentOperation {
    return {
      body,
      payload: JSON.stringify(body),
      key: `${body.providerId}:${body.externalTransactionId}`,
      channel,
      wallet,
      sentAtEpochMs: Date.now(),
      envelope: undefined,
      outcome: undefined,
      delivered: false,
    };
  }

  private channel(random: Random): Channel {
    return this.options.sqs !== undefined && random.chance(this.options.config.sqsShare) ? 'sqs' : 'http';
  }

  /** Round-robin over the HTTP targets, like a load balancer. */
  private target(): number {
    const index = this.nextTargetIndex % this.options.targets.length;
    this.nextTargetIndex += 1;
    return index;
  }

  private remember(operation: SentOperation): void {
    if (this.recent.length < RECENT_CAPACITY) {
      this.recent.push(operation);
    } else {
      this.recent[this.operations.length % RECENT_CAPACITY] = operation;
    }
  }

  private record(sample: Sample): void {
    if (this.recording) this.samples.push(sample);
  }

  private violation(message: string): void {
    this.violationCount += 1;
    if (this.violations.length < MAX_RECORDED_VIOLATIONS) this.violations.push(message);
  }
}

/** A BET is settleable when the API applied it, or when it was handed to SQS (outcome unknown yet). */
function opensRound(operation: SentOperation): boolean {
  if (!operation.delivered) return false;
  return operation.channel === 'sqs' || operation.outcome?.transactionStatus === 'PROCESSED';
}

function canBeRolledBack(operation: SentOperation): boolean {
  if (!operation.delivered) return false;
  const status = operation.outcome?.transactionStatus;
  return operation.channel === 'sqs' || status === 'PROCESSED' || status === 'PENDING_REFERENCE';
}

/** WIN between 0.5x and 4x the bet (at least 0.01). */
function winAmount(random: Random, betAmount: string): string {
  const minor = (toMinorUnits(betAmount) * BigInt(random.int(50, 400))) / 100n;
  return fromMinorUnits(minor > 0n ? minor : 1n);
}

function envelopeOf(operation: SentOperation): Record<string, unknown> {
  return buildWagerEnvelope({
    messageId: `load-${randomUUID()}`,
    data: { ...operation.body, idempotencyKey: operation.key },
  });
}

function parseJson(text: string): unknown {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function stringField(document: unknown, name: string): string | undefined {
  if (typeof document !== 'object' || document === null) return undefined;
  const value = (document as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : undefined;
}

function toOutcome(status: number, document: unknown): HttpOutcome | undefined {
  const transactionId = stringField(document, 'transactionId');
  const transactionStatus = stringField(document, 'status');
  if (transactionId === undefined || transactionStatus === undefined) return undefined;
  const balance = (document as { balance?: { amount?: unknown } | null }).balance;
  return {
    status,
    transactionId,
    transactionStatus,
    balance: typeof balance?.amount === 'string' ? balance.amount : null,
    idempotentReplay: (document as { idempotentReplay?: unknown }).idempotentReplay === true,
    failureCode: stringField(document, 'failureCode'),
  };
}

export function errorName(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && code.length > 0 ? `${error.name}:${code}` : error.name;
  }
  return 'UnknownError';
}
