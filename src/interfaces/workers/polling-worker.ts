import { type AppLogger } from '../../application/ports/logger';
import { describeError } from '../../infrastructure/messaging/sqs-errors';
import { type BackgroundWorker } from '../../shared/lifecycle';
import { InterruptibleDelay, settlesWithin, yieldToEventLoop } from './interruptible-delay';

/** Upper bound of the pause after consecutive failed iterations. */
const MAX_ERROR_BACKOFF_MS = 30_000;

export interface PollingSchedule {
  /** Pause after an iteration that found no more work. */
  readonly intervalMs: number;
  /** How long `stop()` waits for the running iteration before giving up on it. */
  readonly stopTimeoutMs: number;
}

/**
 * Loop that runs `runIteration` until stopped: immediately again while it reports
 * more work, after `intervalMs` otherwise, and with capped exponential backoff after
 * failures. An iteration error never escapes the loop. `stop()` lets the running
 * iteration finish, interrupts the pause and starts no new iteration.
 */
export abstract class PollingWorker implements BackgroundWorker {
  abstract readonly name: string;
  abstract readonly role: BackgroundWorker['role'];

  private readonly delay = new InterruptibleDelay();
  private loop: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;

  protected constructor(
    protected readonly logger: AppLogger,
    private readonly schedule: PollingSchedule,
  ) {}

  /** One unit of work. Resolves `true` when more work is probably waiting. */
  protected abstract runIteration(): Promise<boolean>;

  /** Called after a failed iteration (before the backoff pause). */
  protected onIterationFailed(error: unknown, consecutiveFailures: number, retryInMs: number): void {
    this.logger.warn(
      { worker: this.name, error: describeError(error), consecutiveFailures, retryInMs },
      'background worker iteration failed',
    );
  }

  start(): void {
    if (this.loop !== undefined || this.stopping !== undefined) return;
    // Iteration failures are handled inside the loop; this guard only keeps a
    // programming error from surfacing as an unhandled rejection.
    this.loop = this.run().catch((error: unknown) => {
      this.logger.error({ worker: this.name, error: describeError(error) }, 'background worker loop terminated');
    });
  }

  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async run(): Promise<void> {
    let consecutiveFailures = 0;
    while (!this.delay.isInterrupted) {
      let pauseMs: number;
      try {
        const moreWork = await this.runIteration();
        consecutiveFailures = 0;
        pauseMs = moreWork ? 0 : this.schedule.intervalMs;
      } catch (error) {
        consecutiveFailures += 1;
        pauseMs = errorBackoffMs(this.schedule.intervalMs, consecutiveFailures);
        this.onIterationFailed(error, consecutiveFailures, pauseMs);
      }
      if (pauseMs > 0) {
        await this.delay.wait(pauseMs);
      } else {
        await yieldToEventLoop();
      }
    }
  }

  private async shutdown(): Promise<void> {
    this.delay.interrupt();
    if (this.loop === undefined) return;
    if (await settlesWithin(this.loop, this.schedule.stopTimeoutMs)) {
      this.logger.info({ worker: this.name }, 'background worker stopped');
    } else {
      this.logger.warn(
        { worker: this.name, stopTimeoutMs: this.schedule.stopTimeoutMs },
        'background worker iteration still running after the stop timeout',
      );
    }
  }
}

function errorBackoffMs(intervalMs: number, consecutiveFailures: number): number {
  const base = Math.max(intervalMs, 100);
  return Math.min(base * 2 ** Math.min(consecutiveFailures - 1, 16), MAX_ERROR_BACKOFF_MS);
}
