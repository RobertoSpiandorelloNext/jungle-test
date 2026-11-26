export const FAULT_INJECTOR = Symbol('FaultInjector');

/**
 * Points where tests can simulate a process crash (the process is killed with
 * SIGKILL, so nothing after the point runs: no ack, no commit, no cleanup).
 */
export type FaultPoint =
  /** SQS consumer: after the SQL transaction committed, before DeleteMessage. */
  | 'consumer:crash-after-commit'
  /** Outbox relay: after the broker accepted the batch, before marking it published. */
  | 'outbox:crash-after-publish';

export interface FaultInjector {
  hit(point: FaultPoint): void;
}

export const NO_FAULTS: FaultInjector = Object.freeze({ hit: () => undefined });

/**
 * Enabled only when NODE_ENV=test and FAULT_INJECTION lists the point
 * (comma separated). Each point fires once per process.
 */
export class ProcessKillingFaultInjector implements FaultInjector {
  private readonly armed: Set<FaultPoint>;

  constructor(points: readonly FaultPoint[]) {
    this.armed = new Set(points);
  }

  static fromEnvironment(nodeEnv: string, spec: string | undefined): FaultInjector {
    if (nodeEnv !== 'test' || spec === undefined || spec.trim() === '') return NO_FAULTS;
    const points = spec
      .split(',')
      .map((point) => point.trim())
      .filter((point): point is FaultPoint => FAULT_POINTS.includes(point as FaultPoint));
    return points.length === 0 ? NO_FAULTS : new ProcessKillingFaultInjector(points);
  }

  hit(point: FaultPoint): void {
    if (!this.armed.delete(point)) return;
    process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: 'fault injected', point })}\n`);
    process.kill(process.pid, 'SIGKILL');
  }
}

const FAULT_POINTS: readonly FaultPoint[] = ['consumer:crash-after-commit', 'outbox:crash-after-publish'];
