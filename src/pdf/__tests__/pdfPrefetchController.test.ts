import { describe, expect, it, vi } from 'vitest';
import { PdfPrefetchController } from '../pdfPrefetchController';
import { listPdfPages } from '../pdfPageOrder';

describe('sliding PDF prefetch', () => {
  it('prioritizes the visible page and aborts each stale window on navigation and unmount', async () => {
    const current = vi.fn(async (_page: number, _signal: AbortSignal) => {});
    const prefetch = vi.fn(async (_pages: number[], _signal: AbortSignal) => {});
    const controller = new PdfPrefetchController(listPdfPages(12), current, prefetch);
    controller.onPageChange(6);
    expect(current.mock.calls[0][0]).toBe(6);
    expect(prefetch).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(prefetch.mock.calls[0][0]).toEqual([7, 5, 8, 4, 9, 3]);
    controller.onPageChange(1);
    expect(prefetch.mock.calls[0][1].aborted).toBe(true);
    await Promise.resolve();
    expect(prefetch.mock.calls[1][0]).toEqual([2, 3, 4]);
    controller.onPageChange(12);
    await Promise.resolve();
    expect(prefetch.mock.calls[2][0]).toEqual([11, 10, 9]);
    controller.dispose();
    expect(prefetch.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  });

  it('skips superseded pages before opening a reader and respects hidden and virtual pages', async () => {
    const pages = listPdfPages(7, [{ id: 9, paper: 'blank', afterPage: 3 }], [2]);
    const prefetch = vi.fn(async (_pages: number[], _signal: AbortSignal) => {});
    const controller = new PdfPrefetchController(pages, async () => {}, prefetch);
    controller.onPageChange(7);
    controller.onPageChange(1);
    await Promise.resolve();
    expect(prefetch).toHaveBeenCalledExactlyOnceWith([3, 4], expect.any(AbortSignal));
  });
});
