import { deferDuringWritingFreeze, isWritingFrozen } from '../runtime/writingFreeze';

interface AutoSyncOptions {
  run(): Promise<unknown>;
  attempts(): number;
  changed(): boolean;
  hasConflicts(): Promise<boolean>;
  inFlight?(): boolean;
  shouldRetry?(): boolean;
}

const retryDelays = [20_000, 60_000, 180_000, 600_000];

export function installAutoSync(options: AutoSyncOptions) {
  let closed = false;
  let running = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelDeferred: (() => void) | undefined;
  let editDue: number | undefined;
  let halted = false;
  const active = () => !closed && document.visibilityState === 'visible';

  function scheduleNext(delay: number) {
    clearTimeout(retryTimer);
    if (!halted && active()) retryTimer = setTimeout(sync, delay);
  }

  async function sync() {
    if (running || halted || !active()) return;
    clearTimeout(retryTimer);
    cancelDeferred?.();
    cancelDeferred = undefined;
    if (isWritingFrozen()) {
      cancelDeferred = deferDuringWritingFreeze('auto-sync', () => void sync());
      return;
    }
    running = true;
    if (!options.inFlight?.()) editDue = undefined;
    let blocked = false;
    let failed = false;
    try {
      const result = await options.run();
      failed = Boolean(result);
      if (!active() || options.attempts() >= 8) return;
      blocked = await options.hasConflicts();
      if (!active()) return;
    } catch {
      failed = true;
    } finally {
      running = false;
      if (options.shouldRetry?.() === false) halted = true;
      const attempts = options.attempts();
      if (!halted && active() && !blocked && attempts < 8) {
        const delay = attempts || failed ? retryDelays[Math.min(Math.max(0, attempts - 1), retryDelays.length - 1)]
          : options.changed() ? 20_000 : 60_000;
        scheduleNext(editDue === undefined ? delay : Math.max(0, editDue - Date.now()));
      }
    }
  }

  function visibilityChanged() {
    if (active()) void sync();
    else {
      clearTimeout(retryTimer);
      cancelDeferred?.();
      editDue = undefined;
    }
  }

  window.addEventListener('online', sync);
  document.addEventListener('visibilitychange', visibilityChanged);
  scheduleNext(150);
  return {
    sync,
    halt() {
      halted = true;
      clearTimeout(retryTimer);
      cancelDeferred?.();
      cancelDeferred = undefined;
    },
    resetHalt() { halted = false; },
    queueChanged(added: boolean, pending: number) {
      if (!pending) editDue = undefined;
      if (!added || halted || !active()) return;
      editDue = Date.now() + 2000;
      if (!running) scheduleNext(2000);
    },
    close() {
      closed = true;
      clearTimeout(retryTimer);
      cancelDeferred?.();
      window.removeEventListener('online', sync);
      document.removeEventListener('visibilitychange', visibilityChanged);
    },
  };
}
