import { useRef, useState, type PointerEvent } from 'react';
import { useCanvasInteraction } from '../canvas/canvasInteraction';
import { addDocumentClip } from '../components/DocumentClip';
import { scratchpadTargetId } from '../components/scratchpadAnchors';
import { useSpatialLinkContext } from '../components/spatialLinkContext';
import { DOCX_PAGE_HEIGHT, DOCX_PAGE_WIDTH } from '../engine/docxConverter';
import { useInkStore } from '../store/useInkStore';
import type { BBox, CanvasTargetId } from '../types/ink';

export function DocxClipOverlay({ docId, title, page, html, margin, zoom, resolveClipTarget, onOpenNotes }: {
  docId: string; title: string; page: number; html: string; margin: number; zoom: number;
  resolveClipTarget?(docId: string, page: number): CanvasTargetId; onOpenNotes?(): void;
}) {
  const targetId = `docx-page:${docId}:${page}` as const;
  const links = useSpatialLinkContext();
  const { setActiveTarget, getCanvasCenter, notify } = useCanvasInteraction();
  const linking = useInkStore((state) => Boolean(links && (state.linkingDraft?.workspaceId === links.workspaceId
    || (state.clipMode && state.pdfLinkMode === 'link'))));
  const reboxing = useInkStore((state) => state.reboxingLink?.targetId === targetId);
  const drag = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const [selection, setSelection] = useState<BBox>();
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: Math.min(bounds.width, Math.max(0, event.clientX - bounds.left)),
      y: Math.min(bounds.height, Math.max(0, event.clientY - bounds.top)) };
  };
  function box(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.pointerId !== event.pointerId) return;
    const end = point(event);
    return { minX: Math.min(start.x, end.x), minY: Math.min(start.y, end.y),
      maxX: Math.max(start.x, end.x), maxY: Math.max(start.y, end.y) };
  }
  function cancel(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setSelection(undefined);
  }
  async function finish(event: PointerEvent<HTMLDivElement>) {
    const bounds = box(event);
    cancel(event);
    if (!bounds || bounds.maxX - bounds.minX < 5 || bounds.maxY - bounds.minY < 5) return;
    const rect = { minX: bounds.minX / zoom, minY: bounds.minY / zoom, maxX: bounds.maxX / zoom, maxY: bounds.maxY / zoom };
    const state = useInkStore.getState();
    if (reboxing) {
      if (state.commitSpatialLinkRebox(targetId, rect)) notify('已更新关联范围');
      return;
    }
    if (linking) {
      links?.linkRegion({ docId, targetId, kind: 'pdf-region', bbox: rect, pageNumber: page }, `${title} · P.${page}`);
      return;
    }
    const destination = resolveClipTarget?.(docId, page) ?? scratchpadTargetId(docId, state.scratchpadPinnedPageId ?? page);
    const element = event.currentTarget;
    try {
      const { captureDocxRegion } = await import('../export/pdfExport');
      const image = await captureDocxRegion(html, rect);
      if (!element.isConnected) return;
      if (addDocumentClip(docId, page, destination, rect, image.dataUrl, getCanvasCenter(destination))) onOpenNotes?.();
      else notify('无法添加摘录，请检查目标图层');
    } catch { notify('无法截取 DOCX 页面'); }
  }
  return <div className={`pdf-clip-overlay${linking || reboxing ? ' pdf-link-overlay' : ''}${selection ? ' has-clip-selection' : ''}`}
    style={{ left: margin, width: DOCX_PAGE_WIDTH * zoom, height: DOCX_PAGE_HEIGHT * zoom, touchAction: 'none' }}
    onPointerDown={(event) => {
      const stylus = useInkStore.getState().stylusSettings;
      if (event.button !== 0 || drag.current || (event.pointerType === 'touch' && (stylus.palmRejection || !stylus.allowMouseAndTouchDraw))) return;
      event.preventDefault();
      setActiveTarget(targetId);
      drag.current = { pointerId: event.pointerId, ...point(event) };
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => { if (drag.current?.pointerId === event.pointerId) setSelection(box(event)); }}
    onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={cancel}>
    {selection && <div className={`pdf-clip-selection ${linking || reboxing ? 'pdf-link-selection' : 'lg-control'}`}
      style={{ left: selection.minX, top: selection.minY, width: selection.maxX - selection.minX, height: selection.maxY - selection.minY }} />}
  </div>;
}
