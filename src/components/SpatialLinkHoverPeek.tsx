import { ArrowUpRight, BookOpen, FileText, Film, Globe, Image, PenTool, StickyNote } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { renderSpatialAnchorPreview, type SpatialAnchorPreview } from '../store/spatialLinkPreview';
import { formatSpatialAnchorLabel } from '../store/spatialLinks';
import type { InkDocument, SpatialAnchor, WorkspaceResource } from '../types/ink';
import { useInkStore } from '../store/useInkStore';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import './spatialLink.css';

export interface SpatialLinkHoverPeekProps {
  anchor: SpatialAnchor;
  resources: WorkspaceResource[];
  allDocs: InkDocument[];
  triggerRef: React.RefObject<HTMLElement | null>;
  onJump?(): void;
  onDismiss(): void;
  /** Keeps the card open while the cursor glides from the badge onto it. */
  onPointerEnterCard?(): void;
  onPointerLeaveCard?(): void;
}

const CARD_WIDTH = 300;
const CARD_EST_HEIGHT = 190;
const EDGE = 8;
const GAP = 6;

export function anchorIcon(anchor: SpatialAnchor) {
  if (anchor.kind === 'video-timestamp') return Film;
  if (anchor.kind === 'web-anchor') return Globe;
  if (anchor.kind === 'image-region') return Image;
  if (anchor.kind === 'document' || anchor.targetId.startsWith('pdf-page:')) return FileText;
  if (anchor.targetId.startsWith('docx-page:')) return BookOpen;
  if (anchor.targetId.startsWith('pdf-scratch-')) return StickyNote;
  return PenTool;
}

/** Places the card below (or above) the trigger and clamps it inside the viewport. */
export function placePeekCard(
  trigger: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>, card: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  let left = trigger.left;
  if (left + card.width + EDGE > viewport.width) left = trigger.right - card.width;
  let top = trigger.bottom + GAP;
  if (top + card.height + EDGE > viewport.height && trigger.top - GAP - card.height >= EDGE) top = trigger.top - GAP - card.height;
  return {
    left: Math.max(EDGE, Math.min(left, viewport.width - card.width - EDGE)),
    top: Math.max(EDGE, Math.min(top, viewport.height - card.height - EDGE)),
  };
}

export function SpatialLinkHoverPeek({
  anchor, resources, allDocs, triggerRef, onJump, onDismiss, onPointerEnterCard, onPointerLeaveCard,
}: SpatialLinkHoverPeekProps) {
  const [preview, setPreview] = useState<SpatialAnchorPreview | null | 'loading'>('loading');
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const { targetId, docId, kind, resourceId } = anchor;
  const { minX, minY, maxX, maxY } = anchor.bbox;
  const latestRef = useRef({ anchor, allDocs });
  latestRef.current = { anchor, allDocs };
  const cover = useInkStore(({ documents }) => kind === 'document'
    ? documents.find(({ id, trashedAt }) => id === docId && trashedAt === null)?.coverDataUrl : undefined);

  useEffect(() => {
    if (kind === 'document' || resourceId) {
      setPreview(cover ? { dataUrl: cover, width: 160, height: 120 } : null);
      return;
    }
    let active = true;
    setPreview('loading');
    const state = useInkStore.getState();
    const { anchor: currentAnchor, allDocs: currentDocs } = latestRef.current;
    renderSpatialAnchorPreview({
      ...currentAnchor,
      targetId,
      docId,
      kind,
      resourceId,
      bbox: { minX, minY, maxX, maxY },
    }, {
      documents: currentDocs,
      strokesByTarget: state.strokesByTarget,
      notesByTarget: state.notesByTarget,
      clipsByTarget: state.clipsByTarget,
      docRefsByTarget: state.docRefsByTarget,
      imagesByTarget: state.imagesByTarget,
      boardPaper: state.boardPaper,
      scratchpadPaper: state.scratchpadPaper,
    }).then((result) => { if (active) setPreview(result); }, () => { if (active) setPreview(null); });
    return () => { active = false; };
  }, [targetId, docId, kind, resourceId, cover, minX, minY, maxX, maxY]);

  // Re-measure whenever content size changes (shimmer → image) so the card never clips off-screen.
  useLayoutEffect(() => {
    const trigger = triggerRef.current?.getBoundingClientRect();
    if (!trigger) return;
    const measured = cardRef.current?.getBoundingClientRect();
    setPos(placePeekCard(trigger, {
      width: measured?.width || CARD_WIDTH, height: measured?.height || CARD_EST_HEIGHT,
    }, { width: window.innerWidth, height: window.innerHeight }));
  }, [triggerRef, preview]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onDismiss(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDismiss]);

  const title = formatSpatialAnchorLabel(anchor, resources, allDocs);
  const ready = preview !== 'loading' && preview?.dataUrl;
  const Icon = anchorIcon(anchor);

  return createPortal(<LiquidSurface ref={cardRef} tier="modal" bucket="lg-refract-card"
    className="spatial-link-hover-peek" role="dialog" aria-label={`关联预览 ${title}`}
    data-spatial-link-peek={anchor.targetId}
    style={{ width: CARD_WIDTH, left: pos?.left ?? -9999, top: pos?.top ?? -9999, visibility: pos ? 'visible' : 'hidden' }}
    onMouseEnter={onPointerEnterCard} onMouseLeave={onPointerLeaveCard ?? onDismiss}>
    <div className="spatial-peek-header">
      <span className="spatial-peek-icon" aria-hidden="true"><Icon size={14} strokeWidth={1.5} /></span>
      <span className="spatial-peek-title" title={title}>{title}</span>
      {onJump && <button className="spatial-peek-jump lg-control" type="button" onClick={onJump}>
        点击跳转 <ArrowUpRight size={12} strokeWidth={1.5} aria-hidden="true" />
      </button>}
    </div>
    {!anchor.resourceId && (anchor.kind !== 'document' || preview) && <div className="spatial-peek-body">
      {preview === 'loading' && <div className="spatial-peek-shimmer" role="status" aria-label="正在生成预览" />}
      {ready && <img className="spatial-peek-preview" src={preview.dataUrl} alt={title} draggable={false}
        style={{ aspectRatio: `${preview.width} / ${preview.height}`, maxHeight: 220, objectFit: 'contain' }} />}
      {preview !== 'loading' && !ready && <div className="spatial-peek-empty">此区域暂无内容 · {title}</div>}
    </div>}
  </LiquidSurface>, document.body);
}
