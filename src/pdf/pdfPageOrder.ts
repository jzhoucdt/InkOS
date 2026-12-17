import type { PaperConfig, VirtualPdfPage } from '../types/ink';

export const VIRTUAL_PDF_PAGE_SIZE = { width: 595.28, height: 841.89 } as const;

export interface OrderedPdfPage {
  id: number;
  paper?: VirtualPdfPage['paper'];
  paperConfig?: PaperConfig;
}

export function resolveActivePdfPage(frames: readonly { top: number; height: number }[], scrollTop: number, viewportHeight: number, scrollHeight = 0): number {
  if (frames.length && viewportHeight > 0 && scrollHeight > viewportHeight && scrollTop > 0 &&
    scrollTop + viewportHeight >= scrollHeight - 1) return frames.length;
  const centerY = scrollTop + viewportHeight * 0.5;
  let closestPage = 1;
  let closestDistance = Infinity;
  for (const [index, frame] of frames.entries()) {
    if (centerY >= frame.top && centerY <= frame.top + frame.height) return index + 1;
    const distance = Math.abs(centerY - (frame.top + frame.height * 0.5));
    if (distance < closestDistance) {
      closestPage = index + 1;
      closestDistance = distance;
    }
  }
  return closestPage;
}

export function listPdfPages(
  originalCount: number, virtualPages: readonly VirtualPdfPage[] = [], hiddenPages: readonly number[] = [],
): OrderedPdfPage[] {
  const pages: OrderedPdfPage[] = Array.from({ length: originalCount }, (_, index) => ({ id: index + 1 }));
  const seen = new Set<number>();
  for (const { id, afterPage, paper, paperConfig } of virtualPages) {
    if (!Number.isSafeInteger(id) || id <= originalCount || seen.has(id)) continue;
    const previous = afterPage === 0 ? 0 : pages.findIndex((page) => page.id === afterPage) + 1;
    pages.splice(afterPage === 0 || previous > 0 ? previous : pages.length, 0, { id, paper, paperConfig });
    seen.add(id);
  }
  if (!hiddenPages.length) return pages;
  const hidden = new Set(hiddenPages);
  return pages.filter(({ id, paper }) => paper || !hidden.has(id));
}
