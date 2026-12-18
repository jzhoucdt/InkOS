export const DEFAULT_WRITING_FREEZE_COOLDOWN_MS = 500;

type Listener = (frozen: boolean) => void;
const listeners = new Set<Listener>();
const pending = new Map<string, () => void>();
let writing = false;
let lastFrozen = false;
let cooldown: ReturnType<typeof setTimeout> | undefined;
let drain: ReturnType<typeof setTimeout> | undefined;
let observer: MutationObserver | undefined;

export function isWritingFrozen(): boolean {
  return writing || cooldown !== undefined ||
    (typeof document !== 'undefined' && document.documentElement?.dataset?.inkLock === 'writing');
}

function scheduleDrain() {
  if (!pending.size || drain !== undefined || isWritingFrozen()) return;
  drain = setTimeout(() => {
    drain = undefined;
    if (isWritingFrozen()) return;
    const next = pending.entries().next();
    if (next.done) return;
    const [key, task] = next.value;
    pending.delete(key);
    try {
      task();
    } finally {
      scheduleDrain();
    }
  }, 0);
}

function updateFreeze() {
  const frozen = isWritingFrozen();
  if (lastFrozen === frozen) return;
  lastFrozen = frozen;
  if (!frozen) scheduleDrain();
  for (const listener of listeners) listener(frozen);
}

function observeLock() {
  if (!observer && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
    observer = new MutationObserver(updateFreeze);
    observer.observe(document.documentElement, { attributeFilter: ['data-ink-lock'] });
  }
  updateFreeze();
}

export function enterWritingFreeze(): void {
  clearTimeout(cooldown);
  cooldown = undefined;
  writing = true;
  updateFreeze();
}

export function exitWritingFreeze(cooldownMs = DEFAULT_WRITING_FREEZE_COOLDOWN_MS): void {
  if (!writing) return;
  writing = false;
  if (cooldownMs > 0) {
    cooldown = setTimeout(() => {
      cooldown = undefined;
      updateFreeze();
    }, cooldownMs);
  }
  updateFreeze();
}

export function subscribeWritingFreeze(listener: Listener): () => void {
  observeLock();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function deferDuringWritingFreeze(key: string, task: () => void): () => void {
  if (!isWritingFrozen()) {
    pending.delete(key);
    task();
    return () => {};
  }
  observeLock();
  const entry = () => task();
  pending.set(key, entry);
  return () => {
    if (pending.get(key) === entry) pending.delete(key);
  };
}

export function waitForWritingIdle(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!isWritingFrozen()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const unsubscribe = subscribeWritingFreeze((frozen) => {
      if (frozen) return;
      unsubscribe();
      signal?.removeEventListener('abort', abort);
      resolve();
    });
    function abort() {
      unsubscribe();
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function resetWritingFreezeForTest(): void {
  clearTimeout(cooldown);
  clearTimeout(drain);
  cooldown = drain = undefined;
  writing = lastFrozen = false;
  observer?.disconnect();
  observer = undefined;
  listeners.clear();
  pending.clear();
}
