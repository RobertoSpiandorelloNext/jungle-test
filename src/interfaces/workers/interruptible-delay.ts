/**
 * Sleeps that end early on shutdown. After `interrupt()` every pending wait
 * resolves immediately and later waits do not sleep at all.
 */
export class InterruptibleDelay {
  private interrupted = false;
  private readonly pending = new Set<{ readonly timer: ReturnType<typeof setTimeout>; readonly wake: () => void }>();

  get isInterrupted(): boolean {
    return this.interrupted;
  }

  wait(ms: number): Promise<void> {
    if (this.interrupted || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const entry = {
        timer: setTimeout(() => {
          this.pending.delete(entry);
          resolve();
        }, ms),
        wake: resolve,
      };
      this.pending.add(entry);
    });
  }

  interrupt(): void {
    this.interrupted = true;
    for (const entry of this.pending) {
      clearTimeout(entry.timer);
      entry.wake();
    }
    this.pending.clear();
  }
}

/** Resolves `true` when `work` settles within `ms`, `false` otherwise. Never rejects. */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(ms, 0));
  });
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Plain sleep that no shutdown interrupts; resolves at once when `ms <= 0`. */
export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Gives timers and I/O callbacks a turn between back-to-back iterations. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
