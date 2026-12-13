import type { Point } from '../canvas/geometry';

export const IMPORT_PAGE_CONFIRM_THRESHOLD = 300;
const PAGE_FRAME_LONG_EDGE = 792;

export interface ImportPageSize {
  page: number;
  w: number;
  h: number;
}

export function parsePageRange(input: string, total: number): number[] {
  if (!Number.isSafeInteger(total) || total < 1) return [];

  const pages = new Set<number>();
  for (const part of input.split(',')) {
    const range = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part.trim());
    if (!range) continue;
    const first = Math.max(1, Number(range[1]));
    const last = Math.min(total, Number(range[2] ?? range[1]));
    for (let page = first; page <= last; page += 1) pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

export function mergePageSelections(rangePages: Iterable<number>, checkedPages: Iterable<number>): number[] {
  return [...new Set([...rangePages, ...checkedPages])].sort((a, b) => a - b);
}

/** Format a sorted selection as compact ranges when a checkbox removes a page. */
export function formatPageRange(pages: readonly number[]): string {
  const ranges: string[] = [];
  for (let index = 0; index < pages.length; index += 1) {
    const first = pages[index];
    while (pages[index + 1] === pages[index] + 1) index += 1;
    ranges.push(first === pages[index] ? String(first) : `${first}-${pages[index]}`);
  }
  return ranges.join(',');
}

export function normalizeImportPageSize(page: number, width: number, height: number): ImportPageSize {
  if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) {
    return { page, w: 612, h: PAGE_FRAME_LONG_EDGE };
  }
  const edge = Math.max(width, height);
  return { page, w: width / edge * PAGE_FRAME_LONG_EDGE, h: height / edge * PAGE_FRAME_LONG_EDGE };
}

export function layoutImportSpread(pages: readonly number[], center: Point, cellW: number, cellH: number, gap: number) {
  if (pages.length === 0) return [];

  const columns = Math.ceil(Math.sqrt(pages.length));
  const rows = Math.ceil(pages.length / columns);
  const stepX = cellW + gap;
  const stepY = cellH + gap;
  const startX = center.x - (columns * stepX - gap) / 2;
  const startY = center.y - (rows * stepY - gap) / 2;
  return [...pages].sort((a, b) => a - b).map((page, index) => ({
    page,
    x: startX + (index % columns) * stepX,
    y: startY + Math.floor(index / columns) * stepY,
  }));
}

export function placeImportSpread(pages: readonly ImportPageSize[], center: Point, gap: number) {
  let cellW = 0, cellH = 0;
  const sizes = new Map(pages.map((size) => {
    cellW = Math.max(cellW, size.w);
    cellH = Math.max(cellH, size.h);
    return [size.page, size];
  }));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const frames = layoutImportSpread([...sizes.keys()], center, cellW, cellH, gap).map(({ page, x, y }) => {
    const size = sizes.get(page)!;
    const left = x + (cellW - size.w) / 2, top = y + (cellH - size.h) / 2;
    minX = Math.min(minX, left);
    minY = Math.min(minY, top);
    maxX = Math.max(maxX, left + size.w);
    maxY = Math.max(maxY, top + size.h);
    return { ...size, x: left, y: top };
  });
  const dx = center.x - (minX + maxX) / 2, dy = center.y - (minY + maxY) / 2;
  return frames.map((frame) => ({ ...frame, x: frame.x + dx, y: frame.y + dy }));
}

export function needsImportConfirm(count: number): boolean {
  return count > IMPORT_PAGE_CONFIRM_THRESHOLD;
}
