// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createSafeStorage } from '../safeStorage';

function stubThrowingStorage(kind: 'localStorage' | 'sessionStorage', mode: 'getter' | 'methods') {
  const original = Object.getOwnPropertyDescriptor(window, kind);
  if (mode === 'getter') {
    Object.defineProperty(window, kind, {
      configurable: true,
      get() {
        throw new DOMException('Access is denied for this document.', 'SecurityError');
      },
    });
  } else {
    const blocked = {
      get length() { throw new DOMException('Blocked', 'SecurityError'); },
      key() { throw new DOMException('Blocked', 'SecurityError'); },
      getItem() { throw new DOMException('Blocked', 'SecurityError'); },
      setItem() { throw new DOMException('Blocked', 'SecurityError'); },
      removeItem() { throw new DOMException('Blocked', 'SecurityError'); },
      clear() { throw new DOMException('Blocked', 'SecurityError'); },
    } as unknown as Storage;
    Object.defineProperty(window, kind, {
      configurable: true,
      value: blocked,
    });
  }
  return () => {
    if (original) Object.defineProperty(window, kind, original);
  };
}

describe('safeStorage', () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('delegates to native localStorage when available', () => {
    const storage = createSafeStorage('localStorage');
    expect(storage.isNativeAvailable()).toBe(true);
    storage.setItem('theme', 'dark');
    expect(window.localStorage.getItem('theme')).toBe('dark');
    expect(storage.getItem('theme')).toBe('dark');
    expect(storage.isUsingMemoryFallback()).toBe(false);
    storage.removeItem('theme');
    expect(storage.getItem('theme')).toBeNull();
    expect(window.localStorage.getItem('theme')).toBeNull();
  });

  it.each(['getter', 'methods'] as const)(
    'falls back to an in-memory Map when localStorage throws SecurityError via %s',
    (mode) => {
      restore = stubThrowingStorage('localStorage', mode);
      const storage = createSafeStorage('localStorage');
      expect(storage.isNativeAvailable()).toBe(false);
      expect(storage.getItem('missing')).toBeNull();
      storage.setItem('welcome-dismissed', 'true');
      expect(storage.isUsingMemoryFallback()).toBe(true);
      expect(storage.getItem('welcome-dismissed')).toBe('true');
      expect(storage.length).toBe(1);
      expect(storage.key(0)).toBe('welcome-dismissed');
      storage.removeItem('welcome-dismissed');
      expect(storage.getItem('welcome-dismissed')).toBeNull();
      storage.setItem('a', '1');
      storage.setItem('b', '2');
      storage.clear();
      expect(storage.length).toBe(0);
    },
  );

  it('falls back to an in-memory Map when sessionStorage throws SecurityError', () => {
    restore = stubThrowingStorage('sessionStorage', 'methods');
    const storage = createSafeStorage('sessionStorage');
    expect(storage.isNativeAvailable()).toBe(false);
    storage.setItem('pkce', '{"state":"s1"}');
    expect(storage.getItem('pkce')).toBe('{"state":"s1"}');
    storage.removeItem('pkce');
    expect(storage.getItem('pkce')).toBeNull();
  });
});
