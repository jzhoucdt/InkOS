// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCollabStore } from '../../store/collabStore';
import { ShareHydrationPill } from '../ShareHydrationPill';

describe('ShareHydrationPill', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useCollabStore.setState(useCollabStore.getInitialState(), true);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows percentage progress, then a synced checkmark that fades away', async () => {
    await act(() => root.render(<ShareHydrationPill />));
    expect(host.textContent).toBe('');
    await act(() => useCollabStore.getState().setHydration({ phase: 'hydrating', percent: 42, loadedBytes: 42,
      totalBytes: 100, loadedTargets: 1, totalTargets: 2 }));
    expect(host.textContent).toContain('正在同步画布 · 42%');
    expect(host.querySelector('.share-hydration-track > span')?.getAttribute('style')).toContain('42%');

    await act(() => useCollabStore.getState().setHydration({ phase: 'synced', percent: 100, loadedBytes: 100,
      totalBytes: 100, loadedTargets: 2, totalTargets: 2 }));
    expect(host.textContent).toContain('已同步');
    expect(host.querySelector('.share-hydration-icon svg')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1840); });
    expect(host.querySelector('.share-hydration-pill')).toBeNull();
  });
});
