import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installAutoSync } from '../autoSync';

describe('auto sync scheduler', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  let visibility: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    const documentTarget = new EventTarget();
    Object.defineProperty(documentTarget, 'visibilityState', { get: () => visibility });
    globalThis.document = documentTarget as Document;
    globalThis.window = new EventTarget() as Window & typeof globalThis;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
  });

  it('keeps one timer chain when triggers overlap', async () => {
    let resolve!: () => void;
    const run = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const scheduler = installAutoSync({ run, attempts: () => 0, changed: () => false, hasConflicts: async () => false });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(150);
    expect(run).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(run).toHaveBeenCalledOnce();
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    scheduler.close();
  });

  it('pauses hidden polling and resumes immediately when visible', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const scheduler = installAutoSync({ run, attempts: () => 0, changed: () => false, hasConflicts: async () => false });
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).not.toHaveBeenCalled();
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();
    scheduler.close();
  });
});
