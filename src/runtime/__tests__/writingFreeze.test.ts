import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WRITING_FREEZE_COOLDOWN_MS, deferDuringWritingFreeze, enterWritingFreeze, exitWritingFreeze,
  isWritingFrozen, resetWritingFreezeForTest, subscribeWritingFreeze, waitForWritingIdle,
} from '../writingFreeze';

describe('writing freeze', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    resetWritingFreezeForTest();
    vi.useRealTimers();
  });

  it('runs idle work synchronously and waits only during a freeze', async () => {
    const task = vi.fn();
    deferDuringWritingFreeze('job', task)();
    expect(task).toHaveBeenCalledOnce();
    await expect(waitForWritingIdle()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('publishes one transition per change and restarts the full cooldown after another stroke', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeWritingFreeze(listener);
    expect(DEFAULT_WRITING_FREEZE_COOLDOWN_MS).toBe(500);
    enterWritingFreeze();
    enterWritingFreeze();
    const idle = waitForWritingIdle();
    exitWritingFreeze();
    vi.advanceTimersByTime(499);
    enterWritingFreeze();
    vi.advanceTimersByTime(500);
    expect(isWritingFrozen()).toBe(true);
    exitWritingFreeze();
    vi.advanceTimersByTime(499);
    expect(listener.mock.calls).toEqual([[true]]);
    vi.advanceTimersByTime(1);
    expect(isWritingFrozen()).toBe(false);
    await idle;
    unsubscribe();
    enterWritingFreeze();
    expect(listener.mock.calls).toEqual([[true], [false]]);
  });

  it('keeps the latest entry per key, even when cancelling an earlier copy of the same callback', () => {
    const task = vi.fn();
    const replaced = vi.fn();
    enterWritingFreeze();
    deferDuringWritingFreeze('job', replaced);
    const stale = deferDuringWritingFreeze('job', task);
    exitWritingFreeze(30);
    deferDuringWritingFreeze('job', task);
    stale();
    const cancel = deferDuringWritingFreeze('cancel', replaced);
    vi.advanceTimersByTime(30);
    expect(task).not.toHaveBeenCalled();
    cancel();
    vi.runAllTimers();
    expect(task).toHaveBeenCalledOnce();
    expect(replaced).not.toHaveBeenCalled();
  });

  it('yields between tasks, pauses on re-entry and supersedes queued work with idle work', () => {
    const order: string[] = [];
    enterWritingFreeze();
    for (const key of ['first', 'second', 'third']) deferDuringWritingFreeze(key, () => order.push(key));
    exitWritingFreeze(0);
    vi.advanceTimersToNextTimer();
    expect(order).toEqual(['first']);
    enterWritingFreeze();
    vi.runAllTimers();
    expect(order).toEqual(['first']);
    exitWritingFreeze(0);
    deferDuringWritingFreeze('second', () => order.push('new'));
    vi.runAllTimers();
    expect(order).toEqual(['first', 'new', 'third']);
  });

  it('aborts independent waiters before and during a freeze and detaches completed signals', async () => {
    const cancelled = new AbortController();
    const completed = new AbortController();
    const remove = vi.spyOn(completed.signal, 'removeEventListener');
    enterWritingFreeze();
    const waiting = waitForWritingIdle(cancelled.signal);
    const idle = waitForWritingIdle(completed.signal);
    cancelled.abort();
    await expect(waiting).rejects.toBe(cancelled.signal.reason);
    exitWritingFreeze(0);
    await idle;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    await expect(waitForWritingIdle(cancelled.signal)).rejects.toBe(cancelled.signal.reason);
  });

  it('clears pending timers, work and subscriptions on reset', () => {
    const task = vi.fn();
    enterWritingFreeze();
    subscribeWritingFreeze(task);
    deferDuringWritingFreeze('pending', task);
    exitWritingFreeze();
    resetWritingFreezeForTest();
    expect(isWritingFrozen()).toBe(false);
    enterWritingFreeze();
    exitWritingFreeze(0);
    vi.runAllTimers();
    expect(task).not.toHaveBeenCalled();
  });
});
