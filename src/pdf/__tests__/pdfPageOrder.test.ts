import { describe, expect, it } from 'vitest';
import { listPdfPages, resolveActivePdfPage } from '../pdfPageOrder';

describe('listPdfPages', () => {
  it('hides original pages after resolving inserted pages and their anchors', () => {
    const virtualPages = [
      { id: 5, afterPage: 1, paper: 'blank' },
      { id: 6, afterPage: 5, paper: 'grid' },
      { id: 7, afterPage: 3, paper: 'dot-ruled' },
    ] as const;

    expect(listPdfPages(4, virtualPages, [3, 1, 1, 5]).map(({ id }) => id)).toEqual([5, 6, 2, 7, 4]);
    expect(listPdfPages(4, virtualPages, [1, 2, 3, 4]).map(({ id }) => id)).toEqual([5, 6, 7]);
  });
});

describe('resolveActivePdfPage', () => {
  const frames = [
    { top: 40, height: 800 },
    { top: 880, height: 800 },
    { top: 1720, height: 800 },
  ];

  it('uses the first page at the top or when there are no frames', () => {
    expect(resolveActivePdfPage(frames, 0, 600)).toBe(1);
    expect(resolveActivePdfPage(frames, 0, 20)).toBe(1);
    expect(resolveActivePdfPage([], 500, 600)).toBe(1);
  });

  it('turns the page as the next page crosses the 50% line', () => {
    expect(resolveActivePdfPage(frames, 559, 600)).toBe(1);
    expect(resolveActivePdfPage(frames, 561, 600)).toBe(2);
    expect(resolveActivePdfPage(frames, 580, 600)).toBe(2);
  });

  it('breaks a tie between page centers in favor of the earlier page', () => {
    expect(resolveActivePdfPage(frames, 560, 600)).toBe(1);
  });

  it('compares page centers in gaps of unequal-sized pages', () => {
    const mixed = [{ top: 0, height: 800 }, { top: 1000, height: 500 }];
    expect(resolveActivePdfPage(mixed, 524, 600)).toBe(1);
    expect(resolveActivePdfPage(mixed, 526, 600)).toBe(2);
  });

  it('prefers a containing frame including both edges', () => {
    const mixed = [{ top: 0, height: 800 }, { top: 840, height: 100 }];
    expect(resolveActivePdfPage(mixed, 500, 600)).toBe(1);
    expect(resolveActivePdfPage(mixed, 540, 600)).toBe(2);
  });

  it('uses the final page at and past the bottom of the document', () => {
    expect(resolveActivePdfPage(frames, 1920, 600)).toBe(3);
    expect(resolveActivePdfPage(frames, 2521, 600)).toBe(3);
  });
});
