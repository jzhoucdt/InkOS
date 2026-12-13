import { Link2, ScanLine } from 'lucide-react';
import { useInkStore } from '../store/useInkStore';
import type { BBox, CanvasTargetId } from '../types/ink';
import { LiquidSurface } from '../ui/glass';
import { useSpatialLinkContext } from './spatialLinkContext';

export function ClipModeBanner() {
  const linkContext = useSpatialLinkContext();
  const pdfLinkMode = useInkStore((state) => state.pdfLinkMode);
  return <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="pdf-link-mode-toggle pdf-clip-mode-banner"
      role={linkContext ? 'group' : 'status'} aria-label={linkContext ? '框选用途' : undefined}
      onPointerDown={(event) => event.stopPropagation()}>
      {linkContext ? <>
        <button type="button" className="pdf-link-mode-btn" aria-pressed={pdfLinkMode === 'clip'}
          onClick={() => useInkStore.getState().setPdfLinkMode('clip')}><ScanLine size={14} strokeWidth={1.5} aria-hidden="true" />摘录到画布</button>
        <button type="button" className="pdf-link-mode-btn" aria-pressed={pdfLinkMode === 'link'}
          onClick={() => useInkStore.getState().setPdfLinkMode('link')}><Link2 size={14} strokeWidth={1.5} aria-hidden="true" />牵线关联</button>
      </> : <span className="pdf-clip-mode-hint"><ScanLine size={14} strokeWidth={1.5} aria-hidden="true" />拖拽框选摘录</span>}
    </LiquidSurface>;
}

export function addDocumentClip(sourceDocId: string, sourcePage: number, targetId: CanvasTargetId,
  rect: BBox, imageDataUrl: string, center?: { x: number; y: number } | null) {
  const state = useInkStore.getState();
  const width = rect.maxX - rect.minX;
  const height = rect.maxY - rect.minY;
  const scale = Math.min(1, 480 / width, 420 / height);
  const existing = state.clipsByTarget[targetId] ?? [];
  const offset = (existing.length % 5) * 18;
  return state.addClipCard({
    id: crypto.randomUUID(), targetId, sourceDocId, sourcePage, sourceRect: rect, imageDataUrl,
    x: center ? center.x - width * scale / 2 + offset : 24 + offset,
    y: center ? center.y - height * scale / 2 + offset : 24 + offset,
    width: width * scale, height: height * scale, createdAt: Date.now(),
  });
}
