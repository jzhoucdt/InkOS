import type { DockLayoutPreset, DockNode } from './dockLayout';
import { findGroup, isDockNode, listAllGroups, listAllTabs } from './dockLayout';

export interface GuestDockOverride {
  dockRoot: DockNode;
  dockPreset?: DockLayoutPreset;
  activeGroupId: string;
}

const layouts = new Map<string, GuestDockOverride>();
const modified = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

export function guestDockStorageKey(workspaceId: string, shareToken?: string | null): string {
  return `inkos:guest-dock:${shareToken || 'shared'}:${workspaceId}`;
}

export function getGuestDockOverride(key: string): GuestDockOverride | undefined {
  return layouts.get(key);
}

export function subscribeGuestDockOverride(key: string, listener: () => void): () => void {
  const subscribers = listeners.get(key) ?? new Set<() => void>();
  subscribers.add(listener);
  listeners.set(key, subscribers);
  return () => {
    subscribers.delete(listener);
    if (!subscribers.size) listeners.delete(key);
  };
}

function notify(key: string): void {
  listeners.get(key)?.forEach((listener) => listener());
}

function persist(key: string, layout: GuestDockOverride): void {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(layout));
  } catch {
    // The in-memory layout remains available when session storage is unavailable.
  }
}

export function setGuestDockOverride(key: string, layout: GuestDockOverride): void {
  layouts.set(key, layout);
  modified.add(key);
  persist(key, layout);
  notify(key);
}

export function initializeGuestDockOverride(
  key: string,
  ownerLayout: GuestDockOverride,
  isTabValid: (tab: ReturnType<typeof listAllTabs>[number]) => boolean,
): void {
  if (modified.has(key)) return;
  let restored: GuestDockOverride | undefined;
  try {
    const raw = window.sessionStorage.getItem(key);
    const value = raw ? JSON.parse(raw) as Partial<GuestDockOverride> : undefined;
    const dockRoot = value?.dockRoot;
    if (value && dockRoot && isDockNode(dockRoot)) {
      const groups = listAllGroups(dockRoot);
      if (groups.length > 0
        && typeof value.activeGroupId === 'string'
        && findGroup(dockRoot, value.activeGroupId)
        && groups.every((group) => group.activeTabId === null || group.tabs.some(({ id }) => id === group.activeTabId))
        && listAllTabs(dockRoot).every(isTabValid)
        && (value.dockPreset === undefined || ['single', 'split-2', 't-3', 'cols-3', 'grid-2x2'].includes(value.dockPreset))) {
        restored = {
          dockRoot,
          dockPreset: value.dockPreset as DockLayoutPreset | undefined,
          activeGroupId: value.activeGroupId,
        };
      }
    }
  } catch {
    restored = undefined;
  }
  layouts.set(key, restored ?? ownerLayout);
  notify(key);
}

export function resetGuestDockOverride(key: string, ownerLayout: GuestDockOverride): void {
  layouts.set(key, ownerLayout);
  modified.delete(key);
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Reset still applies to the current in-memory guest view.
  }
  notify(key);
}

export function guestDockLayoutDiffers(layout: GuestDockOverride | undefined, ownerLayout: GuestDockOverride): boolean {
  return Boolean(layout && (layout.dockPreset !== ownerLayout.dockPreset
    || layout.activeGroupId !== ownerLayout.activeGroupId
    || JSON.stringify(layout.dockRoot) !== JSON.stringify(ownerLayout.dockRoot)));
}
