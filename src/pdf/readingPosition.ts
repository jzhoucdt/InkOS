import type { ReadingState } from '../types/ink';

export interface ReadingPositionWriter {
  schedule(patch: Partial<ReadingState>): void;
  flush(): void;
  cancel(): void;
}

export function createReadingPositionWriter(write: (patch: Partial<ReadingState>) => void, delayMs = 500): ReadingPositionWriter {
  let pending: Partial<ReadingState> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const patch = pending;
    pending = undefined;
    if (patch) write(patch);
  };
  return {
    schedule(patch) {
      pending = patch;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
    },
    flush,
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      pending = undefined;
    },
  };
}

export interface ReadingFrame {
  top: number;
  height: number;
}

export function readingOffsetRatio(scrollTop: number, frame: ReadingFrame): number {
  if (!(frame.height > 0)) return 0;
  return Math.max(0, Math.min(1, (scrollTop - frame.top) / frame.height));
}

export function restoreReadingScrollTop(position: Pick<ReadingState, 'scrollY' | 'cameraY' | 'offsetRatio'>,
  frame: ReadingFrame): number {
  if (position.offsetRatio === undefined || !Number.isFinite(position.offsetRatio)) {
    return position.scrollY === 0 ? 0 : Math.max(0, frame.top + position.cameraY);
  }
  return Math.max(0, frame.top + Math.max(0, Math.min(1, position.offsetRatio)) * frame.height);
}
