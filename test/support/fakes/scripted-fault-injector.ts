import { type FaultInjector, type FaultPoint } from '../../../src/shared/fault-injection';

/** Stands in for the SIGKILL of the real injector: nothing after the fault point runs. */
export class SimulatedCrashError extends Error {
  constructor(readonly point: FaultPoint) {
    super(`Simulated crash at ${point}`);
    this.name = 'SimulatedCrashError';
  }
}

/**
 * FaultInjector double. An armed point throws SimulatedCrashError once, which
 * aborts the surrounding unit of work exactly like a process crash before the
 * commit would (the transaction is rolled back).
 */
export class ScriptedFaultInjector implements FaultInjector {
  /** Every point reached, armed or not, in order. */
  readonly hits: FaultPoint[] = [];
  private readonly armed = new Set<FaultPoint>();

  arm(point: FaultPoint): void {
    this.armed.add(point);
  }

  hit(point: FaultPoint): void {
    this.hits.push(point);
    if (this.armed.delete(point)) {
      throw new SimulatedCrashError(point);
    }
  }
}
