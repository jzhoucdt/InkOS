import { useEffect, useSyncExternalStore } from 'react';

// A native child WebView is composited above the DOM. Keep a shared count so
// overlapping menus and dialogs cannot thaw it until the last overlay closes.
let activeOverlayCount = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getNativeWebPaneOverlayFreezeCount() {
  return activeOverlayCount;
}

export function isNativeWebPaneOverlayFrozen() {
  return activeOverlayCount > 0;
}

/** Register one mounted overlay while it is open. Cleanup is idempotent. */
export function useNativeWebPaneOverlayFreeze(active: boolean) {
  useEffect(() => {
    if (!active) return;
    activeOverlayCount += 1;
    notify();
    return () => {
      activeOverlayCount = Math.max(0, activeOverlayCount - 1);
      notify();
    };
  }, [active]);
}

/** Read the aggregate overlay state from a native WebPaneWorkspace. */
export function useNativeWebPaneOverlayFrozen() {
  return useSyncExternalStore(subscribe, isNativeWebPaneOverlayFrozen, () => false);
}

