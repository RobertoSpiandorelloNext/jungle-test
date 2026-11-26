export const LIFECYCLE_STATE = Symbol('LifecycleState');
export const BACKGROUND_WORKERS = Symbol('BackgroundWorkers');

/** Process-wide shutdown flag. Readiness reports 503 as soon as draining starts. */
export class LifecycleState {
  private drainingSince: Date | undefined;

  startDraining(at: Date = new Date()): void {
    this.drainingSince ??= at;
  }

  isDraining(): boolean {
    return this.drainingSince !== undefined;
  }
}

/** Long-running loop owned by the process (SQS consumer, outbox relay, schedulers). */
export interface BackgroundWorker {
  readonly name: string;
  /** Role that enables this worker (see APP_ROLES); `always` runs on every instance. */
  readonly role: 'consumer' | 'outbox-relay' | 'pending-worker' | 'always';
  start(): void;
  /** Stops taking new work and resolves once in-flight work finished (or was released). */
  stop(): Promise<void>;
}
