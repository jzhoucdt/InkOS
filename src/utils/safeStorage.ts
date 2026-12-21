export type WebStorageKind = 'localStorage' | 'sessionStorage';

export interface SafeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
  key(index: number): string | null;
  readonly length: number;
  isNativeAvailable(): boolean;
  isUsingMemoryFallback(): boolean;
  resetMemoryFallback(): void;
}

const probeKey = '__inkos_safe_storage_probe__';

function resolveNativeStorage(kind: WebStorageKind): Storage | null {
  try {
    const candidate = globalThis[kind];
    if (!candidate || typeof candidate.getItem !== 'function' || typeof candidate.setItem !== 'function') {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export function createSafeStorage(kind: WebStorageKind): SafeStorage {
  const memory = new Map<string, string>();
  let fallbackUsed = false;

  return {
    getItem(key: string): string | null {
      const native = resolveNativeStorage(kind);
      if (native) {
        try {
          const value = native.getItem(key);
          if (value !== null) return value;
          return memory.has(key) ? memory.get(key)! : null;
        } catch {
          fallbackUsed = true;
        }
      } else {
        fallbackUsed = true;
      }
      return memory.has(key) ? memory.get(key)! : null;
    },

    setItem(key: string, value: string): void {
      const normalized = String(value);
      const native = resolveNativeStorage(kind);
      if (native) {
        try {
          native.setItem(key, normalized);
          memory.delete(key);
          return;
        } catch {
          fallbackUsed = true;
        }
      } else {
        fallbackUsed = true;
      }
      memory.set(key, normalized);
    },

    removeItem(key: string): void {
      memory.delete(key);
      const native = resolveNativeStorage(kind);
      if (!native) return;
      try {
        native.removeItem(key);
      } catch {
        fallbackUsed = true;
      }
    },

    clear(): void {
      memory.clear();
      const native = resolveNativeStorage(kind);
      if (!native) return;
      try {
        native.clear();
      } catch {
        fallbackUsed = true;
      }
    },

    key(index: number): string | null {
      const native = resolveNativeStorage(kind);
      if (native) {
        try {
          const nativeKey = native.key(index);
          if (nativeKey !== null) return nativeKey;
        } catch {
          fallbackUsed = true;
        }
      }
      const keys = Array.from(memory.keys());
      return index >= 0 && index < keys.length ? keys[index] : null;
    },

    get length(): number {
      const native = resolveNativeStorage(kind);
      if (native) {
        try {
          return native.length + memory.size;
        } catch {
          fallbackUsed = true;
        }
      }
      return memory.size;
    },

    isNativeAvailable(): boolean {
      const native = resolveNativeStorage(kind);
      if (!native) return false;
      try {
        native.setItem(probeKey, '1');
        native.removeItem(probeKey);
        return true;
      } catch {
        return false;
      }
    },

    isUsingMemoryFallback(): boolean {
      return fallbackUsed || memory.size > 0;
    },

    resetMemoryFallback(): void {
      memory.clear();
      fallbackUsed = false;
    },
  };
}

export const safeLocalStorage = createSafeStorage('localStorage');
export const safeSessionStorage = createSafeStorage('sessionStorage');
