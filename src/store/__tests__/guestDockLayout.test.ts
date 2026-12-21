// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDockGroup } from '../dockLayout';
import {
  guestDockStorageKey, getGuestDockOverride, initializeGuestDockOverride,
  resetGuestDockOverride, setGuestDockOverride, subscribeGuestDockOverride,
} from '../guestDockLayout';

describe('guest dock layout overrides', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it('uses a separate session key for each share and workspace', () => {
    const first = guestDockStorageKey('workspace-a', 'share-a');
    const second = guestDockStorageKey('workspace-a', 'share-b');
    expect(first).toBe('inkos:guest-dock:share-a:workspace-a');
    expect(second).not.toBe(first);
  });

  it('restores only layouts whose pane and resource references are still valid', () => {
    const key = guestDockStorageKey('restore-workspace', 'restore-share');
    const owner = { dockRoot: createDockGroup('owner-group', [{ id: 'owner-tab', kind: 'canvas', canvasId: 'canvas-owner' }]),
      dockPreset: 'single' as const, activeGroupId: 'owner-group' };
    const restored = { dockRoot: createDockGroup('restored-group', [{ id: 'valid-tab', kind: 'canvas', canvasId: 'canvas-current' }]),
      dockPreset: 'single', activeGroupId: 'restored-group' };
    window.sessionStorage.setItem(key, JSON.stringify(restored));
    initializeGuestDockOverride(key, owner, (tab) => tab.canvasId === 'canvas-current');
    expect(getGuestDockOverride(key)).toEqual(restored);

    const staleKey = guestDockStorageKey('stale-workspace', 'restore-share');
    window.sessionStorage.setItem(staleKey, JSON.stringify({
      dockRoot: createDockGroup('stale-group', [{ id: 'stale-tab', kind: 'canvas', canvasId: 'deleted-canvas' }]),
      dockPreset: 'single', activeGroupId: 'stale-group',
    }));
    initializeGuestDockOverride(staleKey, owner, (tab) => tab.canvasId === 'canvas-current');
    expect(getGuestDockOverride(staleKey)).toEqual(owner);
  });

  it('persists local layout updates and removes the saved override when reset', () => {
    const key = guestDockStorageKey('reset-workspace', 'reset-share');
    const owner = { dockRoot: createDockGroup('owner-group'), dockPreset: 'single' as const, activeGroupId: 'owner-group' };
    const local = { dockRoot: createDockGroup('local-group'), dockPreset: 'single' as const, activeGroupId: 'local-group' };
    const listener = vi.fn();
    const unsubscribe = subscribeGuestDockOverride(key, listener);

    setGuestDockOverride(key, local);
    expect(JSON.parse(window.sessionStorage.getItem(key) ?? 'null')).toEqual(local);
    expect(listener).toHaveBeenCalledOnce();
    resetGuestDockOverride(key, owner);
    expect(window.sessionStorage.getItem(key)).toBeNull();
    expect(getGuestDockOverride(key)).toEqual(owner);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('tracks the owner layout until a guest makes a local override', () => {
    const key = guestDockStorageKey('live-owner-workspace', 'live-owner-share');
    const firstOwner = { dockRoot: createDockGroup('first-owner'), dockPreset: 'single' as const, activeGroupId: 'first-owner' };
    const nextOwner = { dockRoot: createDockGroup('next-owner'), dockPreset: 'single' as const, activeGroupId: 'next-owner' };
    initializeGuestDockOverride(key, firstOwner, () => true);
    initializeGuestDockOverride(key, nextOwner, () => true);
    expect(getGuestDockOverride(key)).toEqual(nextOwner);
    setGuestDockOverride(key, firstOwner);
    initializeGuestDockOverride(key, nextOwner, () => true);
    expect(getGuestDockOverride(key)).toEqual(firstOwner);
  });
});
