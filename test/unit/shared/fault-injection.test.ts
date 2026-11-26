import { describe, expect, test } from 'bun:test';
import { NO_FAULTS, ProcessKillingFaultInjector } from '../../../src/shared/fault-injection';

/*
 * Only the paths that do NOT kill the process are exercised here: an armed point
 * sends SIGKILL to the current process, which is covered by the multi-process
 * concurrency tests instead.
 */
describe('ProcessKillingFaultInjector.fromEnvironment', () => {
  test.each([
    ['development', 'consumer:crash-after-commit'],
    ['production', 'outbox:crash-after-publish'],
  ])('is disabled outside NODE_ENV=test (%s)', (nodeEnv, spec) => {
    expect(ProcessKillingFaultInjector.fromEnvironment(nodeEnv, spec)).toBe(NO_FAULTS);
  });

  test.each([
    ['no specification', undefined],
    ['an empty specification', ''],
    ['a blank specification', '  ,  '],
    ['only unknown points', 'database:explode, consumer:crash-before-commit'],
  ])('is disabled with %s', (_label, spec) => {
    expect(ProcessKillingFaultInjector.fromEnvironment('test', spec)).toBe(NO_FAULTS);
  });

  test('arms the listed points in test mode', () => {
    const injector = ProcessKillingFaultInjector.fromEnvironment('test', ' consumer:crash-after-commit , unknown ');

    expect(injector).toBeInstanceOf(ProcessKillingFaultInjector);
  });

  test('a point that is not armed is a no-op', () => {
    const injector = new ProcessKillingFaultInjector(['consumer:crash-after-commit']);

    expect(() => injector.hit('outbox:crash-after-publish')).not.toThrow();
  });

  test('NO_FAULTS never does anything', () => {
    expect(() => NO_FAULTS.hit('consumer:crash-after-commit')).not.toThrow();
    expect(Object.isFrozen(NO_FAULTS)).toBe(true);
  });
});
