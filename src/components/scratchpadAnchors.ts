import type { BBox, CanvasTargetId, PdfClipCard } from '../types/ink';

/** Persisted companion notes target for a stable page ID. */
export function scratchpadTargetId(docId: string, page: number): CanvasTargetId {
  return `pdf-scratch-page:${docId}:${page}`;
}

type AnchorDestination = 'page' | 'canvas';

function anchorDestination(targetId: CanvasTargetId): AnchorDestination | undefined {
  if (targetId.startsWith('pdf-scratch-page:')) return 'page';
  if (targetId.startsWith('pdf-scratch-doc:') || targetId.startsWith('workspace-canvas:') || targetId.startsWith('board:')) return 'canvas';
  return undefined;
}

/** Stable PDF page id encoded in a page-scoped target of this document. */
export function scratchpadPageIdOf(targetId: string, docId: string): number | null {
  const prefix = `pdf-scratch-page:${docId}:`;
  if (!targetId.startsWith(prefix)) return null;
  const suffix = targetId.slice(prefix.length);
  const pageId = Number(suffix);
  return Number.isSafeInteger(pageId) && pageId > 0 && String(pageId) === suffix ? pageId : null;
}

/** A clip card that links back to a rectangle on a PDF page. */
export interface ScratchpadAnchor {
  clip: PdfClipCard;
  targetId: CanvasTargetId;
  destination: AnchorDestination;
}

/**
 * Groups clips in the document's page notes and legacy canvas by PDF source page.
 * Each group lists page notes first and keeps creation order within each destination type.
 */
export function indexPdfPageAnchors(
  clipsByTarget: Partial<Record<CanvasTargetId, readonly PdfClipCard[]>>, docId: string, pageIds?: ReadonlySet<number>,
): Map<number, ScratchpadAnchor[]> {
  const byPage = new Map<number, ScratchpadAnchor[]>();
  const docTarget = `pdf-scratch-doc:${docId}`;
  for (const targetId of Object.keys(clipsByTarget) as CanvasTargetId[]) {
    const destination = targetId === docTarget ? 'canvas' : 'page';
    if (destination === 'page') {
      const pageId = scratchpadPageIdOf(targetId, docId);
      if (pageId === null || (pageIds && !pageIds.has(pageId))) continue;
    }
    const clips = clipsByTarget[targetId] ?? [];
    for (const clip of clips) {
      if (clip.sourceDocId !== docId) continue;
      const anchors = byPage.get(clip.sourcePage) ?? [];
      anchors.push({ clip, targetId, destination });
      byPage.set(clip.sourcePage, anchors);
    }
  }
  for (const anchors of byPage.values()) {
    anchors.sort((a, b) => a.destination === b.destination ? a.clip.createdAt - b.clip.createdAt : a.destination === 'page' ? -1 : 1);
  }
  return byPage;
}

export function findPdfPageAnchors(
  clipsByTarget: Partial<Record<CanvasTargetId, readonly PdfClipCard[]>>, docId: string, pageId: number,
): ScratchpadAnchor[] {
  return indexPdfPageAnchors(clipsByTarget, docId).get(pageId) ?? [];
}

/** Axis-aligned bounds of a clip card in scratchpad coordinates (rotation/skew are applied around the centre). */
export function clipBounds(clip: Pick<PdfClipCard, 'x' | 'y' | 'width' | 'height' | 'rotation'>): BBox {
  const cx = clip.x + clip.width / 2;
  const cy = clip.y + clip.height / 2;
  const angle = clip.rotation ?? 0;
  const halfW = (Math.abs(Math.cos(angle)) * clip.width + Math.abs(Math.sin(angle)) * clip.height) / 2;
  const halfH = (Math.abs(Math.sin(angle)) * clip.width + Math.abs(Math.cos(angle)) * clip.height) / 2;
  return { minX: cx - halfW, minY: cy - halfH, maxX: cx + halfW, maxY: cy + halfH };
}

export interface AnchorJump {
  destination: AnchorDestination;
  targetId: CanvasTargetId;
  /** Scratchpad camera centre, in scratchpad coordinates. */
  center: { x: number; y: number };
  /** Region to frame and pulse. */
  bbox: BBox;
}

/** Resolves the destination and region for a PDF clip badge. */
export function resolveAnchorJump(clip: PdfClipCard): AnchorJump | null {
  const destination = anchorDestination(clip.targetId);
  if (!destination) return null;
  const bbox = clipBounds(clip);
  return { destination, targetId: clip.targetId, bbox, center: { x: (bbox.minX + bbox.maxX) / 2, y: (bbox.minY + bbox.maxY) / 2 } };
}

/**
 * Position of an anchor badge in page-frame pixels: pinned to the right of `sourceRect`, or to its left when that would
 * leave the page frame. Badges on the same side are pushed down so they never overlap.
 */
export function layoutAnchorBadges(
  rects: readonly BBox[], options: { zoom: number; margin: number; frameWidth: number; badgeWidth?: number; badgeHeight?: number; gap?: number },
): { left: number; top: number; side: 'right' | 'left' }[] {
  const { zoom, margin, frameWidth, badgeWidth = 30, badgeHeight = 20, gap = 4 } = options;
  const order = rects.map((rect, index) => ({ rect, index })).sort((a, b) => a.rect.minY - b.rect.minY);
  const placed: { left: number; top: number; side: 'right' | 'left' }[] = new Array(rects.length);
  const bottoms = { right: -Infinity, left: -Infinity };
  for (const { rect, index } of order) {
    const right = margin + rect.maxX * zoom + gap;
    const side = right + badgeWidth <= frameWidth ? 'right' : 'left';
    const left = side === 'right' ? right : Math.max(0, margin + rect.minX * zoom - gap - badgeWidth);
    const top = Math.max(rect.minY * zoom, bottoms[side] + 2);
    bottoms[side] = top + badgeHeight;
    placed[index] = { left, top, side };
  }
  return placed;
}
