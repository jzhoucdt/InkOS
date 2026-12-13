import { describe, expect, it } from 'vitest';
import {
  clipBounds, findPdfPageAnchors, indexPdfPageAnchors, layoutAnchorBadges, resolveAnchorJump, scratchpadTargetId,
} from '../../components/scratchpadAnchors';
import type { CanvasTargetId, PdfClipCard } from '../../types/ink';

const docId = 'doc-a';
let created = 0;
function clip(targetId: CanvasTargetId, patch: Partial<PdfClipCard> = {}): PdfClipCard {
  created += 1;
  return {
    id: `clip-${created}`, targetId, sourceDocId: docId, sourcePage: 3,
    sourceRect: { minX: 40, minY: 100, maxX: 240, maxY: 180 }, imageDataUrl: 'data:image/png;base64,',
    x: 24, y: 24, width: 200, height: 80, createdAt: created, ...patch,
  };
}

describe('scratchpad target ids', () => {
  it('builds a companion notes target for a stable page ID', () => {
    expect(scratchpadTargetId(docId, 7)).toBe('pdf-scratch-page:doc-a:7');
  });
});

describe('findPdfPageAnchors', () => {
  const pageTarget = scratchpadTargetId(docId, 3);
  const legacyTarget = `pdf-scratch-doc:${docId}` as const;

  it('collects linked clips from page notes and the legacy canvas', () => {
    const onPage = clip(pageTarget);
    const inCanvas = clip(legacyTarget);
    const anchors = findPdfPageAnchors({ [pageTarget]: [onPage], [legacyTarget]: [inCanvas] }, docId, 3);
    expect(anchors.map(({ clip: { id }, destination, targetId }) => ({ id, destination, targetId }))).toEqual([
      { id: onPage.id, destination: 'page', targetId: pageTarget },
      { id: inCanvas.id, destination: 'canvas', targetId: legacyTarget },
    ]);
  });

  it('finds clips on the same source page in another page’s scratchpad', () => {
    const otherPage = clip(legacyTarget, { sourcePage: 4 });
    const otherDoc = clip(legacyTarget, { sourceDocId: 'doc-b' });
    const otherDocTarget = scratchpadTargetId('doc-b', 3);
    const elsewhereTarget = scratchpadTargetId(docId, 9);
    const elsewhere = clip(elsewhereTarget);
    const linked = clip(legacyTarget);
    const anchors = findPdfPageAnchors({
      [legacyTarget]: [otherPage, otherDoc, linked],
      [otherDocTarget]: [clip(otherDocTarget)],
      [elsewhereTarget]: [elsewhere],
    }, docId, 3);
    expect(anchors.map(({ clip: { id } }) => id)).toEqual([elsewhere.id, linked.id]);
    expect(resolveAnchorJump(anchors[0].clip)?.targetId).toBe(elsewhereTarget);
  });

  it('matches virtual note pages by their stable page id', () => {
    const virtualTarget = scratchpadTargetId(docId, 101);
    const linked = clip(virtualTarget, { sourcePage: 101 });
    expect(findPdfPageAnchors({ [virtualTarget]: [linked] }, docId, 101)).toHaveLength(1);
    expect(findPdfPageAnchors({ [virtualTarget]: [linked] }, docId, 3)).toHaveLength(0);
  });

  it('indexes a pinned page 8 clip under its source page 4 and drops the link if page 8 is gone', () => {
    const pinnedTarget = scratchpadTargetId(docId, 8);
    const crossPageClip = clip(pinnedTarget, { sourcePage: 4 });
    const clips = { [pinnedTarget]: [crossPageClip] };
    const anchors = indexPdfPageAnchors(clips, docId, new Set([4, 8]));

    expect(anchors.get(4)).toEqual([{ clip: crossPageClip, targetId: pinnedTarget, destination: 'page' }]);
    expect(anchors.has(8)).toBe(false);
    expect(resolveAnchorJump(crossPageClip)?.targetId).toBe(pinnedTarget);
    expect(indexPdfPageAnchors(clips, docId, new Set([4])).has(4)).toBe(false);
  });

  it('keeps creation order within each destination type and returns nothing without clips', () => {
    const late = clip(legacyTarget, { createdAt: 50 });
    const early = clip(legacyTarget, { createdAt: 10 });
    expect(findPdfPageAnchors({ [legacyTarget]: [late, early] }, docId, 3).map(({ clip: { id } }) => id)).toEqual([early.id, late.id]);
    expect(findPdfPageAnchors({}, docId, 3)).toEqual([]);
  });
});

describe('resolveAnchorJump', () => {
  it('resolves the page destination and the clip centre', () => {
    const jump = resolveAnchorJump(clip(scratchpadTargetId(docId, 3), { x: 100, y: 40, width: 200, height: 80 }));
    expect(jump).toEqual({
      destination: 'page', targetId: 'pdf-scratch-page:doc-a:3',
      center: { x: 200, y: 80 }, bbox: { minX: 100, minY: 40, maxX: 300, maxY: 120 },
    });
  });

  it('resolves the canvas destination from the original legacy target', () => {
    const jump = resolveAnchorJump(clip(`pdf-scratch-doc:${docId}`, { x: -50, y: 10, width: 100, height: 20 }));
    expect(jump?.destination).toBe('canvas');
    expect(jump?.targetId).toBe('pdf-scratch-doc:doc-a');
    expect(jump?.center).toEqual({ x: 0, y: 20 });
  });

  it('accounts for rotation when framing the clip', () => {
    const bounds = clipBounds({ x: 0, y: 0, width: 200, height: 100, rotation: Math.PI / 2 });
    expect(bounds.minX).toBeCloseTo(50);
    expect(bounds.maxX).toBeCloseTo(150);
    expect(bounds.minY).toBeCloseTo(-50);
    expect(bounds.maxY).toBeCloseTo(150);
  });

  it('jumps to both board and named canvas clips and rejects unrelated page targets', () => {
    expect(resolveAnchorJump(clip('board:doc-a'))?.destination).toBe('canvas');
    expect(resolveAnchorJump(clip('workspace-canvas:doc-a:notes'))?.destination).toBe('canvas');
    expect(resolveAnchorJump(clip('docx-page:doc-a:1'))).toBeNull();
  });
});

describe('layoutAnchorBadges', () => {
  it('pins badges right of the source rect and flips left near the page edge', () => {
    const [right, left] = layoutAnchorBadges([
      { minX: 10, minY: 10, maxX: 100, maxY: 40 },
      { minX: 300, minY: 200, maxX: 590, maxY: 260 },
    ], { zoom: 1, margin: 0, frameWidth: 600 });
    expect(right).toEqual({ left: 104, top: 10, side: 'right' });
    expect(left.side).toBe('left');
    expect(left.left).toBe(300 - 4 - 30);
  });

  it('stacks overlapping badges on the same side', () => {
    const rect = { minX: 10, minY: 10, maxX: 100, maxY: 40 };
    const [first, second] = layoutAnchorBadges([rect, rect], { zoom: 2, margin: 20, frameWidth: 1000 });
    expect(first.top).toBe(20);
    expect(second.top).toBe(first.top + 20 + 2);
    expect(first.left).toBe(20 + 200 + 4);
  });
});
