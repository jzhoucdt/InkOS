import { deferDuringWritingFreeze } from '../runtime/writingFreeze';

let nextCoverTriggerId = 0;

export function createWorkspaceCoverTriggers(schedule: () => void | Promise<void>, delayMs = 10_000) {
  const key = `workspace-cover:${nextCoverTriggerId++}`;
  let cancelDeferred: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let pending = false;
  const clear = () => {
    cancelDeferred?.();
    cancelDeferred = undefined;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const run = () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      const result = schedule();
      if (result && typeof result.then === 'function') {
        void result.finally(() => {
          running = false;
          if (pending) {
            pending = false;
            run();
          }
        });
        return;
      }
    } catch {
      // A cover failure must not strand the scheduler in its running state.
    }
    running = false;
    if (pending) {
      pending = false;
      run();
    }
  };
  return {
    idle() {
      clear();
      timer = setTimeout(() => {
        timer = undefined;
        cancelDeferred = deferDuringWritingFreeze(key, run);
      }, delayMs);
    },
    immediate() {
      clear();
      run();
    },
    dispose() {
      clear();
      pending = false;
    },
  };
}
