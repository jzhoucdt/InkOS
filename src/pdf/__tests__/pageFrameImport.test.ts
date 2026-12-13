import { describe, expect, it } from 'vitest';
import { formatPageRange, layoutImportSpread, mergePageSelections, needsImportConfirm, normalizeImportPageSize, parsePageRange, placeImportSpread } from '../pageFrameImport';

describe('parsePageRange', () => {
  it('accepts comma-separated pages and inclusive intervals', () => {
    expect(parsePageRange('1,3,5-7', 12)).toEqual([1, 3, 5, 6, 7]);
  });

  it('clips intervals to the document and sorts unique page numbers', () => {
    expect(parsePageRange(' 5 - 9 , 3, 0-3, 5, 7, 8-20 ', 6)).toEqual([1, 2, 3, 5, 6]);
  });

  it('ignores blanks, malformed numbers and reversed intervals', () => {
    expect(parsePageRange(' , invalid, 3.5, -1, 4-2, 3-4-5, 2', 8)).toEqual([2]);
    expect(parsePageRange('', 8)).toEqual([]);
    expect(parsePageRange('invalid', 8)).toEqual([]);
    expect(parsePageRange('1-3', 0)).toEqual([]);
  });
});

describe('mergePageSelections', () => {
  it('combines ranges and checkbox selections into a sorted union', () => {
    expect(mergePageSelections([1, 3, 5, 6, 7], new Set([8, 5, 2]))).toEqual([1, 2, 3, 5, 6, 7, 8]);
    expect(mergePageSelections([], [])).toEqual([]);
  });

  it('rewrites the range after a range-selected page is unchecked', () => {
    expect(formatPageRange(parsePageRange('1-8, 11', 20).filter((page) => page !== 3))).toBe('1-2,4-8,11');
  });
});

describe('layoutImportSpread', () => {
  it('lays pages out in order with equal gaps and centers the full grid', () => {
    expect(layoutImportSpread([8, 3, 5, 1, 7], { x: 300, y: 220 }, 100, 140, 20)).toEqual([
      { page: 1, x: 130, y: 70 },
      { page: 3, x: 250, y: 70 },
      { page: 5, x: 370, y: 70 },
      { page: 7, x: 130, y: 230 },
      { page: 8, x: 250, y: 230 },
    ]);
  });

  it('centers a single page and returns no positions for an empty selection', () => {
    const center = { x: -30, y: 45 };
    expect(layoutImportSpread([4], center, 100, 150, 20)).toEqual([{ page: 4, x: -80, y: -30 }]);
    expect(layoutImportSpread([], center, 100, 150, 20)).toEqual([]);
  });

  it('keeps mixed page ratios and centers their actual bounds', () => {
    const portrait = normalizeImportPageSize(1, 612, 792);
    const landscape = normalizeImportPageSize(2, 792, 612);
    const pages = placeImportSpread([landscape, portrait], { x: 50, y: 70 }, 24);
    expect(pages).toEqual([
      { page: 1, w: 612, h: 792, x: -709, y: -326 },
      { page: 2, w: 792, h: 612, x: 17, y: -236 },
    ]);
  });
});

describe('needsImportConfirm', () => {
  it('requires confirmation starting at 301 pages', () => {
    expect(needsImportConfirm(0)).toBe(false);
    expect(needsImportConfirm(300)).toBe(false);
    expect(needsImportConfirm(301)).toBe(true);
  });
});
