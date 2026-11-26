/**
 * FIFO asynchronous mutex.
 *
 * The in-memory unit of work holds it for the whole duration of a transaction,
 * which emulates the wallet row lock (`SELECT ... FOR UPDATE`) conservatively:
 * every transaction is serialized, so code that is correct under the real
 * per-wallet lock is also correct here, and races can only be produced on
 * purpose (see `InMemoryUnitOfWork` with `serialized: false`).
 */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  /** Resolves when the caller owns the mutex; the returned function releases it (idempotent). */
  async acquire(): Promise<() => void> {
    const previous = this.tail;
    let releaseTurn: () => void = () => undefined;
    const turn = new Promise<void>((resolve) => {
      releaseTurn = () => resolve();
    });
    this.tail = previous.then(() => turn);
    await previous;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseTurn();
    };
  }
}
