import { describe, expect, test } from 'bun:test';
import { currentLogContext, enrichLogContext, type LogContext, runWithLogContext } from '../../../src/shared/log-context';

describe('log context', () => {
  test('is empty outside of a request or message', () => {
    expect(currentLogContext()).toBeUndefined();
  });

  test('carries the identifiers across awaits within one request', async () => {
    const seen = await runWithLogContext({ correlationId: 'corr-1', providerId: 'provider-a' }, async () => {
      await Bun.sleep(1);
      return currentLogContext();
    });

    expect(seen).toEqual({ correlationId: 'corr-1', providerId: 'provider-a' });
  });

  test('can be enriched with identifiers discovered while processing', () => {
    const seen = runWithLogContext({ correlationId: 'corr-1' }, () => {
      enrichLogContext({ transactionId: 'tx-1', walletId: undefined });
      return currentLogContext();
    });

    expect(seen).toEqual({ correlationId: 'corr-1', transactionId: 'tx-1' });
  });

  test('enriching outside of a context is a no-op', () => {
    expect(() => enrichLogContext({ transactionId: 'tx-1' })).not.toThrow();
    expect(currentLogContext()).toBeUndefined();
  });

  test('keeps concurrent requests apart', async () => {
    const handle = (correlationId: string, delayMs: number) =>
      runWithLogContext({ correlationId }, async () => {
        await Bun.sleep(delayMs);
        enrichLogContext({ messageId: `msg-of-${correlationId}` });
        await Bun.sleep(1);
        return currentLogContext();
      });

    const [first, second] = await Promise.all([handle('corr-a', 5), handle('corr-b', 1)]);

    expect(first).toEqual({ correlationId: 'corr-a', messageId: 'msg-of-corr-a' });
    expect(second).toEqual({ correlationId: 'corr-b', messageId: 'msg-of-corr-b' });
  });

  test('works on its own copy of the initial context', () => {
    const initial: LogContext = { correlationId: 'corr-1' };

    runWithLogContext(initial, () => enrichLogContext({ transactionId: 'tx-1' }));

    expect(initial).toEqual({ correlationId: 'corr-1' });
  });
});
