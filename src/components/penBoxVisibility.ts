import { useEffect, useSyncExternalStore } from 'react';

let mountedPenBoxCount = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot(): boolean {
  return mountedPenBoxCount > 0;
}

/** Tracks whether RadialPenWheel or FloatingPenBox is currently mounted and visible. */
export function useRegisterPenBoxVisible(visible = true): void {
  useEffect(() => {
    if (!visible) return;
    mountedPenBoxCount += 1;
    if (mountedPenBoxCount === 1) emit();
    return () => {
      mountedPenBoxCount = Math.max(0, mountedPenBoxCount - 1);
      if (mountedPenBoxCount === 0) emit();
    };
  }, [visible]);
}

export function usePenBoxVisible(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
