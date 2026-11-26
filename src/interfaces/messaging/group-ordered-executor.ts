/** Outcome of one item: `halt` stops its group, handing the items queued behind it to `onHalted`. */
export type ItemResult = 'continue' | 'halt';

export interface GroupOrderedHandlers<T> {
  /** Must not throw; a thrown error is reported to `onError` and halts the group. */
  process(item: T): Promise<ItemResult>;
  /** Items that will not run because an earlier item of their group halted it. */
  onHalted(items: readonly T[]): Promise<void>;
  onError(error: unknown): void;
}

interface GroupQueue<T> {
  readonly items: T[];
  done: Promise<void>;
}

/**
 * Runs items grouped by key (the SQS FIFO message group): items of one group run one
 * at a time in the order they were enqueued; different groups run concurrently,
 * with at most `concurrency` groups running at once. Groups waiting for a slot start
 * in arrival order.
 */
export class GroupOrderedExecutor<T extends object> {
  private readonly groups = new Map<string, GroupQueue<T>>();
  private readonly slots: Semaphore;
  private capacityWaiters: Array<() => void> = [];

  constructor(
    private readonly concurrency: number,
    private readonly handlers: GroupOrderedHandlers<T>,
  ) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`);
    }
    this.slots = new Semaphore(concurrency);
  }

  /** Groups with queued or running items. */
  get activeGroups(): number {
    return this.groups.size;
  }

  /** Resolves as soon as fewer than `concurrency` groups are active. */
  whenCapacityAvailable(): Promise<void> {
    if (this.groups.size < this.concurrency) return Promise.resolve();
    return new Promise((resolve) => this.capacityWaiters.push(resolve));
  }

  enqueue(groupId: string, item: T): void {
    const existing = this.groups.get(groupId);
    if (existing !== undefined) {
      existing.items.push(item);
      return;
    }
    const group: GroupQueue<T> = { items: [item], done: Promise.resolve() };
    this.groups.set(groupId, group);
    group.done = this.run(groupId, group);
  }

  /** Removes and returns every item that has not started yet. */
  takePending(): T[] {
    const pending: T[] = [];
    for (const group of this.groups.values()) pending.push(...group.items.splice(0));
    return pending;
  }

  /** Resolves once no group has a running or queued item. */
  async whenIdle(): Promise<void> {
    while (this.groups.size > 0) {
      await Promise.all([...this.groups.values()].map((group) => group.done));
    }
  }

  private async run(groupId: string, group: GroupQueue<T>): Promise<void> {
    const release = await this.slots.acquire();
    try {
      for (;;) {
        const item = group.items.shift();
        if (item === undefined) break;
        const result = await this.processSafely(item);
        if (result === 'halt' && group.items.length > 0) {
          await this.haltSafely(group.items.splice(0));
        }
      }
    } finally {
      release();
      this.groups.delete(groupId);
      this.notifyCapacity();
    }
  }

  private async processSafely(item: T): Promise<ItemResult> {
    try {
      return await this.handlers.process(item);
    } catch (error) {
      this.report(error);
      return 'halt';
    }
  }

  private async haltSafely(items: readonly T[]): Promise<void> {
    try {
      await this.handlers.onHalted(items);
    } catch (error) {
      this.report(error);
    }
  }

  private report(error: unknown): void {
    try {
      this.handlers.onError(error);
    } catch {
      // A failing error reporter must not break the group loop.
    }
  }

  private notifyCapacity(): void {
    if (this.groups.size >= this.concurrency || this.capacityWaiters.length === 0) return;
    const waiters = this.capacityWaiters;
    this.capacityWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

/** Counting semaphore; permits are handed to waiters in FIFO order. */
class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(permits: number) {
    this.available = permits;
  }

  async acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available -= 1;
    } else {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next === undefined) this.available += 1;
      else next();
    };
  }
}
