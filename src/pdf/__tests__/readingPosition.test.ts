import { describe, expect, it, vi } from 'vitest';
import { pageRenderWindow } from '../pageRenderWindow';
import { createReadingPositionWriter, readingFocusPosition, readingOffsetRatio, restoreReadingScrollTop } from '../readingPosition';

describe('normalized reading position', () => {
  it('retains the part of the preceding page visible above the active frame', () => {
    const frame = { top: 900, height: 700 };
    const saved = { scrollY: 705, cameraY: -195, offsetRatio: readingOffsetRatio(705, frame) };
    expect(restoreReadingScrollTop(saved, frame)).toBe(705);
    expect(restoreReadingScrollTop({ ...saved, scrollY: 0 }, frame)).toBe(0);
  });

  it('centers explicit region jumps in both axes with page margins and zoom', () => {
    const viewport = { clientWidth: 600, clientHeight: 400 };
    const region = { minX: 500, maxX: 600, minY: 200, maxY: 240 };
    expect(readingFocusPosition(region, { top: 1100, width: 1400 }, viewport, 1500, 24, 2))
      .toEqual({ left: 874, top: 1340 });
  });

  it('clamps ratios to the active frame and restores the same scroll position', () => {
    const frame = { top: 400, height: 800 };
    expect(readingOffsetRatio(200, frame)).toBe(0);
    expect(readingOffsetRatio(1400, frame)).toBe(1);
    const scrollTop = 913;
    const ratio = readingOffsetRatio(scrollTop, frame);
    expect(ratio).toBeGreaterThanOrEqual(0);
    expect(ratio).toBeLessThanOrEqual(1);
    expect(restoreReadingScrollTop({ scrollY: 0, cameraY: 0, offsetRatio: ratio }, frame)).toBeCloseTo(scrollTop);
  });

  it('keeps the legacy restoration path when offsetRatio is missing', () => {
    expect(restoreReadingScrollTop({ scrollY: 740, cameraY: 90 }, { top: 500, height: 400 })).toBe(590);
    expect(restoreReadingScrollTop({ scrollY: 0, cameraY: 90 }, { top: 500, height: 400 })).toBe(0);
  });

  it('starts cold with an empty cache-compatible state and prefetches only adjacent pages', () => {
    expect(pageRenderWindow(4, 4, 20)).toEqual({ first: 3, last: 5 });
    expect(pageRenderWindow(4, 4, 20, 0)).toEqual({ first: 4, last: 4 });
    expect(pageRenderWindow(0, 0, 20)).toEqual({ first: 0, last: 1 });
  });

  it('writes once after 500ms idle and flushes pending position immediately on blur or exit', () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const writer = createReadingPositionWriter(write);
    writer.schedule({ page: 2, offsetRatio: 0.2 });
    writer.schedule({ page: 2, offsetRatio: 0.4 });
    vi.advanceTimersByTime(499);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledExactlyOnceWith({ page: 2, offsetRatio: 0.4 });
    writer.schedule({ page: 3, offsetRatio: 0.7 });
    writer.flush();
    writer.flush();
    expect(write).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
