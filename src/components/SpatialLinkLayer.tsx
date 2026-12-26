import { ArrowLeft, ArrowRight, Ellipsis, Pencil, RotateCcw, Scan, Trash2 } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import { useInkStore } from '../store/useInkStore';
import {
  formatSpatialAnchorLabel, getEffectiveSpatialLinks, getSpatialLinksForTarget, isDocRefSpatialLink,
  layoutSpatialBadges, linksForTarget, selectClipsForSpatialTarget, type SpatialAnchorTransform, type TargetSpatialLink,
} from '../store/spatialLinks';
import { collectWorkspaceDocIds } from '../store/workspaceModel';
import type { BBox, CanvasTargetId, InkDocument, SpatialAnchor, SpatialLink, WorkspaceResource } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { placePeekCard, SpatialLinkHoverPeek } from './SpatialLinkHoverPeek';
import './spatialLink.css';

export function arrowForSide(side: 'from' | 'to') {
  return side === 'from' ? ArrowRight : ArrowLeft;
}

export interface SpatialLinkLayerProps {
  targetId: CanvasTargetId;
  workspaceId: string;
  resources: WorkspaceResource[];
  allDocs: InkDocument[];
  frameWidth: number;
  frameHeight: number;
  zoom?: number;
  margin?: number;
  project?(bbox: BBox): BBox;
  viewportCull?: boolean;
  hideClipLinks?: boolean;
  excludeIds?: ReadonlySet<string>;
  previewTransforms?: readonly SpatialAnchorTransform[];
  editable?: boolean;
  onBadgeClick?(link: SpatialLink, remoteAnchor: SpatialAnchor): void;
}

interface DragPreview { key: string; dx: number; dy: number }
interface BadgeMenu { key: string; left: number; top: number }

const HOVER_DELAY_MS = 220;
const DISMISS_GRACE_MS = 160;
const CLICK_DELAY_MS = 320;
const DRAG_THRESHOLD = 5;
const BADGE_WIDTH = 144;
const BADGE_HEIGHT = 24;
const BADGE_ACTIONS_WIDTH = 54;
const BADGE_GAP = 4;
const badgeKey = ({ link, side }: TargetSpatialLink) => `${link.id}:${side}`;
const clamp = (value: number, max: number) => Math.min(Math.max(0, value), Math.max(0, max));

function placeViewportBadge(anchor: SpatialAnchor, frameWidth: number, frameHeight: number, width: number, zoom: number) {
  const { minX, minY, maxX, maxY } = anchor.bbox;
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  if (maxX <= 0 || minX >= frameWidth || maxY <= 0 || minY >= frameHeight) return null;
  if (centerX < 0 || centerX > frameWidth || centerY < 0 || centerY > frameHeight) return null;

  const right = maxX + BADGE_GAP;
  const left = minX - BADGE_GAP - width;
  const naturalX = right + width <= frameWidth ? right : left;
  const x = naturalX + (anchor.badgeOffset?.dx ?? 0) * zoom;
  const y = minY + (anchor.badgeOffset?.dy ?? 0) * zoom;
  if (x >= 0 && x + width <= frameWidth && y >= 0 && y + BADGE_HEIGHT <= frameHeight) return { left: x, top: y };

  const visibleLeft = Math.max(8, minX);
  const visibleRight = Math.min(frameWidth - 8, maxX);
  const visibleTop = Math.max(8, minY);
  const insideX = visibleLeft + width <= frameWidth - 8 ? visibleLeft : visibleRight - width;
  if (insideX < 8 || insideX + width > frameWidth - 8) return null;
  return {
    left: naturalX >= 8 && naturalX + width <= frameWidth - 8 ? naturalX : insideX,
    top: visibleTop + BADGE_HEIGHT <= frameHeight - 8 ? visibleTop : Math.max(8, visibleTop - BADGE_HEIGHT),
  };
}

export const SpatialLinkLayer = memo(function SpatialLinkLayer({
  targetId, workspaceId, resources, allDocs, frameWidth, frameHeight, zoom = 1, margin = 0, project, excludeIds,
  viewportCull = false, hideClipLinks = false, previewTransforms, editable = true, onBadgeClick,
}: SpatialLinkLayerProps) {
  const docIds = useMemo(() => new Set(collectWorkspaceDocIds(workspaceId, allDocs)), [workspaceId, allDocs]);
  const spatialLinks = useInkStore(useShallow((state) => linksForTarget(state.spatialLinks, targetId)
    .filter(({ workspaceId: owner }) => owner === workspaceId)));
  const clips = useInkStore(useShallow((state) => selectClipsForSpatialTarget(state.clipsByTarget, targetId, workspaceId, docIds)));

  const effectiveLinks = useMemo(() => getEffectiveSpatialLinks(workspaceId, spatialLinks, clips, allDocs, resources),
    [workspaceId, spatialLinks, clips, allDocs, resources]);
  const targetLinks = useMemo(() => getSpatialLinksForTarget(effectiveLinks, targetId)
    .filter(({ link, localAnchor }) => localAnchor.kind !== 'document' && !isDocRefSpatialLink(link) && !excludeIds?.has(link.id)
      && (!hideClipLinks || link.kind !== 'clip')),
  [effectiveLinks, targetId, excludeIds, hideClipLinks]);
  const layoutAnchors = useMemo(() => targetLinks.map((item) => {
    const preview = previewTransforms?.find(({ linkId, side }) => linkId === item.link.id && side === item.side);
    const bbox = preview?.bbox ?? item.localAnchor.bbox;
    return { ...item.localAnchor, bbox: project ? project(bbox) : bbox,
      badgeOffset: preview?.badgeOffset ?? item.localAnchor.badgeOffset };
  }), [targetLinks, previewTransforms, project]);
  const badgeWidth = Math.min(BADGE_WIDTH, frameWidth);
  const layout = useMemo(() => viewportCull
    ? layoutAnchors.map((anchor) => placeViewportBadge(anchor, frameWidth, frameHeight, badgeWidth, zoom))
    : layoutSpatialBadges(layoutAnchors, {
      frameWidth, frameHeight, zoom: project ? 1 : zoom, offsetZoom: zoom, margin: project ? 0 : margin,
      badgeWidth, badgeHeight: BADGE_HEIGHT, repositionZeroMarginBadges: !project,
    }), [layoutAnchors, frameWidth, frameHeight, zoom, margin, project, badgeWidth, viewportCull]);

  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [menu, setMenu] = useState<BadgeMenu | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const triggerRef = useRef<HTMLElement | null>(null);
  const badgeEls = useRef(new Map<string, HTMLElement>());
  const menuRef = useRef<HTMLElement>(null);
  const drag = useRef<AbortController | null>(null);
  const suppressClick = useRef(false);

  function cancelHover() {
    clearTimeout(hoverTimer.current);
    clearTimeout(dismissTimer.current);
  }
  function dismissPeek() {
    cancelHover();
    setHoveredKey(null);
  }
  function scheduleOpen(key: string) {
    cancelHover();
    if (drag.current || menu || editingKey) return;
    hoverTimer.current = setTimeout(() => {
      triggerRef.current = badgeEls.current.get(key) ?? null;
      setHoveredKey(key);
    }, HOVER_DELAY_MS);
  }
  function scheduleDismiss() {
    cancelHover();
    dismissTimer.current = setTimeout(() => setHoveredKey(null), DISMISS_GRACE_MS);
  }
  function scheduleJump(item: TargetSpatialLink) {
    dismissPeek();
    clearTimeout(clickTimer.current);
    clickTimer.current = setTimeout(() => onBadgeClick?.(item.link, item.remoteAnchor), CLICK_DELAY_MS);
  }
  function startRename(key: string) {
    clearTimeout(clickTimer.current);
    dismissPeek();
    setMenu(null);
    setEditingKey(key);
  }
  function openMenu(key: string, element: HTMLElement) {
    clearTimeout(clickTimer.current);
    dismissPeek();
    setMenu({ key, ...placePeekCard(element.getBoundingClientRect(), { width: 176, height: 148 },
      { width: window.innerWidth, height: window.innerHeight }) });
  }

  useEffect(() => () => {
    clearTimeout(hoverTimer.current);
    clearTimeout(dismissTimer.current);
    clearTimeout(clickTimer.current);
    drag.current?.abort();
  }, []);
  useEffect(() => {
    if (editable) return;
    setEditingKey(null);
    setMenu(null);
    drag.current?.abort();
    drag.current = null;
    setDragPreview(null);
  }, [editable]);
  useEffect(() => {
    if (!menu) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setMenu(null);
        badgeEls.current.get(menu.key)?.focus();
      }
    };
    menuRef.current?.querySelector('button')?.focus();
    window.addEventListener('pointerdown', closeOutside, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', closeOutside, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [menu]);

  if (!layout.some(Boolean)) return null;

  function editLink(link: SpatialLink, action: (store: ReturnType<typeof useInkStore.getState>) => void) {
    const store = useInkStore.getState();
    if (link.kind === 'clip' && !store.spatialLinks.some(({ id }) => id === link.id)) {
      store.addSpatialLink(link, { recordHistory: false });
    }
    action(store);
  }

  const hovered = targetLinks.find((item, index) => layout[index] && badgeKey(item) === hoveredKey);
  const menuItem = targetLinks.find((item, index) => layout[index] && badgeKey(item) === menu?.key);
  return <div className="spatial-link-layer" data-spatial-link-target={targetId}>
    {targetLinks.map((item, index) => {
      const { link, side, localAnchor, remoteAnchor } = item;
      const key = badgeKey(item);
      const pos = layout[index];
      if (!pos || (!localAnchor.badgeOffset && (pos.top > frameHeight || pos.top < -BADGE_HEIGHT))) return null;
      const label = link.label || formatSpatialAnchorLabel(remoteAnchor, resources, allDocs);
      const moving = dragPreview?.key === key ? dragPreview : null;
      const editing = editable && editingKey === key;
      const Arrow = arrowForSide(side);
      const moveLeft = (dx: number) => viewportCull ? pos.left + dx : clamp(pos.left + dx, frameWidth - badgeWidth);
      const moveTop = (dy: number) => viewportCull ? pos.top + dy : clamp(pos.top + dy, frameHeight - BADGE_HEIGHT);
      const actionsOnLeft = pos.left >= BADGE_ACTIONS_WIDTH && pos.left + badgeWidth + BADGE_ACTIONS_WIDTH > frameWidth;
      return <div key={key}
        ref={(el) => { if (el) badgeEls.current.set(key, el); else badgeEls.current.delete(key); }}
        role="button" tabIndex={editing ? -1 : 0} className="spatial-badge lg-control" data-spatial-link-badge={link.id}
        data-spatial-link-side={side} data-dragging={moving ? 'true' : undefined} data-actions-side={actionsOnLeft ? 'left' : undefined}
        aria-label={`跳转到关联 ${label}`} title={label}
        style={{ left: moving ? moveLeft(moving.dx) : pos.left, top: moving ? moveTop(moving.dy) : pos.top, width: badgeWidth }}
        onPointerDown={(e) => {
          e.stopPropagation();
          if (e.button !== 0 || editing || drag.current) return;
          e.preventDefault();
          suppressClick.current = false;
          clearTimeout(clickTimer.current);
          const element = e.currentTarget;
          const { pointerId, clientX: startX, clientY: startY } = e;
          const controller = new AbortController();
          drag.current = controller;
          const options = { capture: true, signal: controller.signal };
          let moved = false;
          function finishDrag() {
            controller.abort();
            drag.current = null;
            setDragPreview(null);
          }
          function cancelDrag(event: PointerEvent) {
            if (event.pointerId !== pointerId) return;
            event.stopPropagation();
            finishDrag();
            suppressClick.current = true;
          }
          // Follow the initiating pointer even if capture is unavailable and it leaves the badge.
          window.addEventListener('pointermove', (event) => {
            if (event.pointerId !== pointerId || !editable) return;
            event.stopPropagation();
            const dx = event.clientX - startX, dy = event.clientY - startY;
            if (!moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
            moved = true;
            setDragPreview({ key, dx, dy });
          }, options);
          window.addEventListener('pointerup', (event) => {
            if (event.pointerId !== pointerId) return;
            event.stopPropagation();
            finishDrag();
            const dx = event.clientX - startX, dy = event.clientY - startY;
            if (editable && (moved || Math.hypot(dx, dy) >= DRAG_THRESHOLD)) {
              suppressClick.current = true;
              const old = localAnchor.badgeOffset ?? { dx: 0, dy: 0 };
              editLink(link, (store) => store.updateSpatialAnchorOffset(link.id, side, {
                dx: old.dx + (moveLeft(dx) - pos.left) / zoom,
                dy: old.dy + (moveTop(dy) - pos.top) / zoom,
              }));
            } else scheduleJump(item);
          }, options);
          window.addEventListener('pointercancel', cancelDrag, options);
          window.addEventListener('lostpointercapture', (event) => {
            if (event.target === element || !element.isConnected) cancelDrag(event);
          }, options);
          try { element.setPointerCapture?.(pointerId); } catch { /* Window listeners still follow the pointer. */ }
          element.focus({ preventScroll: true });
          dismissPeek();
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (!editing && !suppressClick.current && e.detail === 0) {
            clearTimeout(clickTimer.current);
            dismissPeek();
            onBadgeClick?.(link, remoteAnchor);
          }
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (editable && !suppressClick.current) startRename(key);
        }}
        onContextMenu={editable ? (e) => {
          e.preventDefault();
          e.stopPropagation();
          openMenu(key, e.currentTarget);
        } : undefined}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            dismissPeek();
            onBadgeClick?.(link, remoteAnchor);
          } else if (editable && e.key === 'F2') {
            e.preventDefault();
            startRename(key);
          } else if (editable && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) {
            e.preventDefault();
            openMenu(key, e.currentTarget);
          }
        }}
        onMouseEnter={() => scheduleOpen(key)} onMouseLeave={scheduleDismiss}>
        <Arrow className="spatial-badge-arrow" size={11} strokeWidth={1.5} aria-hidden="true" />
        {editing ? <LiquidSurface tier="modal" bucket="lg-refract-card" className="spatial-badge-rename">
          <input autoFocus className="spatial-badge-input" aria-label="重命名关联" defaultValue={label}
            onFocus={(e) => e.currentTarget.select()} onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
            onBlur={(e) => {
              const input = e.currentTarget;
              if (input.dataset.cancelled !== 'true') editLink(link, (store) => store.renameSpatialLink(link.id, input.value));
              setEditingKey(null);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Escape') e.currentTarget.dataset.cancelled = 'true';
              if (e.key === 'Escape' || e.key === 'Enter') {
                e.preventDefault();
                e.currentTarget.blur();
                badgeEls.current.get(key)?.focus();
              }
            }} />
        </LiquidSurface> : <span className="spatial-badge-label">{label}</span>}
        {editable && !editing && <span className="spatial-badge-actions lg-control" style={{ width: BADGE_ACTIONS_WIDTH }} onMouseEnter={dismissPeek}>
          <button type="button" className="fv-target-24" aria-label="重命名关联" title="重命名关联" onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); startRename(key); }}><Pencil size={11} strokeWidth={1.5} aria-hidden="true" /></button>
          <button type="button" className="fv-target-24" aria-label="关联选项" title="关联选项" aria-haspopup="menu" aria-expanded={menu?.key === key}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); openMenu(key, badgeEls.current.get(key) ?? e.currentTarget); }}><Ellipsis size={12} strokeWidth={1.5} aria-hidden="true" /></button>
        </span>}
      </div>;
    })}
    {editable && menu && menuItem && createPortal(<LiquidSurface ref={menuRef} tier="modal" bucket="lg-refract-card"
      className="spatial-badge-menu" role="menu" aria-label="关联选项"
      style={{ left: menu.left, top: menu.top }} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <button type="button" role="menuitem" onClick={() => startRename(menu.key)}><Pencil size={13} strokeWidth={1.5} aria-hidden="true" />重命名关联</button>
      <button type="button" role="menuitem" onClick={() => {
        setMenu(null);
        editLink(menuItem.link, (store) => store.startSpatialLinkRebox({ linkId: menuItem.link.id, side: menuItem.side, targetId }));
      }}><Scan size={13} strokeWidth={1.5} aria-hidden="true" />重框选关联范围</button>
      <button type="button" role="menuitem" disabled={!menuItem.localAnchor.badgeOffset} onClick={() => {
        setMenu(null);
        editLink(menuItem.link, (store) => store.updateSpatialAnchorOffset(menuItem.link.id, menuItem.side));
      }}><RotateCcw size={13} strokeWidth={1.5} aria-hidden="true" />重置徽章位置</button>
      {menuItem.link.kind !== 'clip' && <button type="button" role="menuitem" onClick={() => {
        setMenu(null);
        useInkStore.getState().deleteSpatialLink(menuItem.link.id);
      }}><Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />删除关联</button>}
    </LiquidSurface>, document.body)}
    {hovered && <SpatialLinkHoverPeek anchor={hovered.remoteAnchor} resources={resources} allDocs={allDocs}
      triggerRef={triggerRef} onPointerEnterCard={cancelHover} onPointerLeaveCard={scheduleDismiss}
      onJump={() => { dismissPeek(); onBadgeClick?.(hovered.link, hovered.remoteAnchor); }} onDismiss={dismissPeek} />}
  </div>;
});
