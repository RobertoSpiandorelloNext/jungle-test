type ErrorType<E> = abstract new (...args: never[]) => E;

const NOTHING_THROWN = Symbol('nothing thrown');

/** Runs `action` and returns what it threw, failing unless it is an instance of `type`. */
export function thrownBy<E extends Error>(action: () => unknown, type: ErrorType<E>): E {
  let thrown: unknown = NOTHING_THROWN;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  return requireInstance(thrown, type);
}

/** Awaits `operation` and returns its rejection, failing unless it is an instance of `type`. */
export async function rejectionOf<E extends Error>(
  operation: Promise<unknown> | (() => Promise<unknown>),
  type: ErrorType<E>,
): Promise<E> {
  let thrown: unknown = NOTHING_THROWN;
  try {
    await (typeof operation === 'function' ? operation() : operation);
  } catch (error) {
    thrown = error;
  }
  return requireInstance(thrown, type);
}

function requireInstance<E extends Error>(thrown: unknown, type: ErrorType<E>): E {
  if (thrown === NOTHING_THROWN) {
    throw new Error(`Expected ${type.name} to be thrown, but nothing was thrown`);
  }
  if (thrown instanceof type) return thrown;
  const description = thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : String(thrown);
  throw new Error(`Expected ${type.name}, but got ${description}`);
}
