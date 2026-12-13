import type { ReadingState } from '../types/ink';

export const MAX_PDF_MARGIN_PX = 320;

export function clampMarginPx(value: number): number {
  const clamped = Math.max(0, Math.min(MAX_PDF_MARGIN_PX, value));
  return Number.isNaN(clamped) ? 0 : clamped;
}

export function effectiveMarginPx(readingState: Pick<ReadingState, 'marginPx'> | undefined, globalDefault: number): number {
  return clampMarginPx(readingState?.marginPx ?? globalDefault);
}
