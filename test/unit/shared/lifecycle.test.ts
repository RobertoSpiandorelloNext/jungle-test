import { describe, expect, test } from 'bun:test';
import { LifecycleState } from '../../../src/shared/lifecycle';

describe('LifecycleState', () => {
  test('is not draining until shutdown starts', () => {
    expect(new LifecycleState().isDraining()).toBe(false);
  });

  test('stays draining once started, and starting again is harmless', () => {
    const state = new LifecycleState();

    state.startDraining(new Date('2026-07-29T15:00:00.000Z'));
    state.startDraining(new Date('2026-07-29T15:05:00.000Z'));

    expect(state.isDraining()).toBe(true);
  });
});
