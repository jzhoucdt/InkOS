import { ArrowDownRight, ArrowUpLeft, FileText, GitCompareArrows, Link2, ScanLine, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useCanvasSurfaceCommands } from '../canvas/canvasInteraction';
import { stopFollowingViewport } from '../canvas/collabViewport';
import { routeAnchorToPopout } from '../runtime/popoutTabs';
import { useCollabStore } from '../store/collabStore';
import { openDockTarget, openTab } from '../store/library';
import { documentReferenceWorkspace } from '../store/spatialLinkNavigation';
import {
  createDocRefSpatialLink, docRefLinkId, formatSpatialAnchorLabel, getEffectiveSpatialLinks, isDocRefSpatialLink, resolveSpatialLinkJump,
} from '../store/spatialLinks';
import { useInkStore } from '../store/useInkStore';
import { collectWorkspaceDocIds, resolveStudyWorkspace, targetBelongsToWorkspace } from '../store/workspaceModel';
import { documentIdForTarget } from '../sync/syncClient';
import type { InkDocument, SpatialAnchor, SpatialLink, WorkspaceResource } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { useNativeWebPaneOverlayFreeze } from '../web/nativePaneOverlayFreeze';
import { iconButtonClass } from './Popover';
import { SpatialLinkHoverPeek } from './SpatialLinkHoverPeek';
import './spatialLink.css';

const hoverDelayMs = 220;
const dismissGraceMs = 160;

function ReferenceList({ doc, links, documents, resources, onClose }: {
  doc: InkDocument;
  links: SpatialLink[];
  documents: InkDocument[];
  resources: WorkspaceResource[];
  onClose(): void;
}) {
  const { revealSearchResult } = useCanvasSurfaceCommands();
  const canEdit = useCollabStore(({ mode, permission, connectionStatus }) => mode !== 'guest'
    || (permission === 'edit' && connectionStatus !== 'closed'));
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState(false);
  const hoverTimer = useRef<number | undefined>(undefined);
  const previewTrigger = useRef<HTMLElement | null>(null);
  const hoveredLink = links.find(({ id }) => id === hoveredId);

  const cancelHover = useCallback(() => window.clearTimeout(hoverTimer.current), []);
  useEffect(() => cancelHover, [cancelHover]);

  function dismissPreview() {
    cancelHover();
    setHoveredId(null);
  }

  function schedulePreview(id: string, row: HTMLElement) {
    cancelHover();
    if (opening || id === hoveredId) return;
    hoverTimer.current = window.setTimeout(() => {
      previewTrigger.current = row;
      setHoveredId(id);
    }, hoverDelayMs);
  }

  function scheduleDismiss() {
    cancelHover();
    hoverTimer.current = window.setTimeout(() => setHoveredId(null), dismissGraceMs);
  }

  async function jump(anchor: SpatialAnchor, originAnchor?: SpatialAnchor) {
    if (opening) return;
    dismissPreview();
    setOpening(true);
    setError(false);
    stopFollowingViewport();
    try {
      const { documents: currentDocs } = useInkStore.getState();
      const owner = currentDocs.find(({ id, trashedAt }) => id === documentIdForTarget(anchor.targetId) && trashedAt === null);
      const workspaceIds = anchor.kind === 'document'
        ? [documentReferenceWorkspace(anchor.docId, doc.id)] : [doc.id, owner?.parentWorkspaceId ?? owner?.id];
      for (const workspaceId of new Set(workspaceIds)) {
        const workspace = currentDocs.find(({ id, trashedAt }) => id === workspaceId && trashedAt === null);
        if (!workspace) continue;
        const config = resolveStudyWorkspace(workspace, currentDocs);
        if (routeAnchorToPopout(workspace.id, anchor, config, currentDocs, {})) {
          onClose();
          return;
        }
        if (!await openDockTarget(workspace.id, anchor.targetId)) continue;
        if (originAnchor) {
          const originJump = resolveSpatialLinkJump(resolveStudyWorkspace(doc, currentDocs), originAnchor, undefined, currentDocs);
          useInkStore.getState().pushNavHistory({
            workspaceId: doc.id,
            docId: originAnchor.docId,
            targetId: originAnchor.targetId,
            ...(workspace.id !== doc.id && { destinationWorkspaceId: workspace.id }),
            ...(originJump.pageNumber !== undefined && { pageNumber: originJump.pageNumber }),
            label: formatSpatialAnchorLabel(originAnchor, resources, currentDocs),
            timestamp: Date.now(),
          });
        }
        if (workspace.id !== doc.id) openTab(workspace.id);
        if (anchor.kind !== 'document') {
          const { targetId, bbox, pageNumber } = resolveSpatialLinkJump(config, anchor, undefined, currentDocs);
          if (pageNumber !== undefined && (targetId.startsWith('pdf-page:') || targetId.startsWith('docx-page:'))) {
            useInkStore.getState().requestPdfJump(pageNumber, bbox, anchor.docId);
          } else {
            revealSearchResult(targetId, bbox);
          }
        }
        onClose();
        return;
      }
      setError(true);
    } catch {
      setError(true);
    } finally {
      setOpening(false);
    }
  }

  return <>
    {error && <p className="references-popover-error" role="alert">无法打开引用位置</p>}
    <ul className="references-popover-list">
      {links.map((link) => {
        const documentLink = link.from.kind === 'document' || link.to.kind === 'document';
        const Kind = documentLink ? FileText : link.kind === 'clip' ? ScanLine : GitCompareArrows;
        const kind = documentLink ? '文档引用' : link.kind === 'clip' ? 'PDF 摘录' : '空间双向链接';
        const source = formatSpatialAnchorLabel(link.from, resources, documents);
        const target = formatSpatialAnchorLabel(link.to, resources, documents);
        return <li className="references-popover-row" key={link.id} data-reference-id={link.id}
          onMouseEnter={(event) => schedulePreview(link.id, event.currentTarget)} onMouseLeave={scheduleDismiss}>
          <button type="button" className="references-popover-item" disabled={opening} onClick={() => void jump(link.to, link.from)}>
            <span className="references-popover-kind" title={kind}>
              <Kind size={15} strokeWidth={1.5} role="img" aria-label={kind} />
            </span>
            <span className="references-popover-text">
              <span className="references-popover-label" title={link.label || target}>{link.label || target}</span>
              <span className="references-popover-path" title={`${source} → ${target}`}>{source} → {target}</span>
            </span>
          </button>
          <div className="references-popover-actions">
            <button type="button" className="references-popover-action" aria-label={`跳至起点 · ${source}`} title="跳至起点"
              disabled={opening} onClick={() => void jump(link.from, link.to)}><ArrowUpLeft size={14} strokeWidth={1.5} aria-hidden="true" /></button>
            <button type="button" className="references-popover-action" aria-label={`跳至终点 · ${target}`} title="跳至终点"
              disabled={opening} onClick={() => void jump(link.to, link.from)}><ArrowDownRight size={14} strokeWidth={1.5} aria-hidden="true" /></button>
            {canEdit && link.kind === 'link' && !isDocRefSpatialLink(link) && <button type="button" className="references-popover-action"
              aria-label={`删除关联 · ${link.label || target}`} title="删除关联" disabled={opening} onClick={() => {
                dismissPreview();
                useInkStore.getState().deleteSpatialLink(link.id);
              }}><Trash2 size={14} strokeWidth={1.5} aria-hidden="true" /></button>}
          </div>
        </li>;
      })}
    </ul>
    {hoveredLink && <SpatialLinkHoverPeek key={hoveredLink.id} anchor={hoveredLink.to} resources={resources} allDocs={documents}
      triggerRef={previewTrigger} onPointerEnterCard={cancelHover} onPointerLeaveCard={scheduleDismiss}
      onJump={() => void jump(hoveredLink.to, hoveredLink.from)} onDismiss={dismissPreview} />}
  </>;
}

export function WorkspaceReferencesPopover({ doc, menuRow = false }: { doc: InkDocument; menuRow?: boolean }) {
  const documents = useInkStore((state) => state.documents);
  const spatialLinks = useInkStore((state) => state.spatialLinks);
  const clipsByTarget = useInkStore((state) => state.clipsByTarget);
  const docRefsByTarget = useInkStore((state) => state.docRefsByTarget);
  const { resources } = useMemo(() => resolveStudyWorkspace(doc, documents), [doc, documents]);
  const links = useMemo(() => {
    const workspaceId = doc.id;
    const docIds = new Set(collectWorkspaceDocIds(workspaceId, documents));
    const docsById = new Map([...documents, doc].map((entry) => [entry.id, entry]));
    const workspaceLinks = spatialLinks.filter((link) => link.workspaceId === workspaceId);
    const workspaceClips = Object.values(clipsByTarget).flat()
      .filter((clip) => targetBelongsToWorkspace(clip.targetId, workspaceId, docIds));
    const storedIds = new Set(workspaceLinks.map(({ id }) => id));
    for (const card of Object.values(docRefsByTarget).flat()) {
      if (targetBelongsToWorkspace(card.targetId, workspaceId, docIds) && !storedIds.has(docRefLinkId(card.id))) {
        workspaceLinks.push(createDocRefSpatialLink(workspaceId, card));
      }
    }
    const available = (anchor: SpatialAnchor) => docsById.get(documentIdForTarget(anchor.targetId))?.trashedAt === null;
    return getEffectiveSpatialLinks(workspaceId, workspaceLinks, workspaceClips, documents, resources)
      .filter(({ from, to }) => available(from) && available(to))
      .sort((a, b) => b.createdAt - a.createdAt);
  }, [doc, documents, spatialLinks, clipsByTarget, docRefsByTarget, resources]);

  const [open, setOpen] = useState(false);
  useNativeWebPaneOverlayFreeze(open);
  const popoverId = useId();
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocusTimer = useRef<number | undefined>(undefined);
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => () => window.clearTimeout(restoreFocusTimer.current), []);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || wrapper.current?.contains(event.target)) return;
      close();
      // A focusable element under the pointer receives focus after pointerdown dispatch.
      window.clearTimeout(restoreFocusTimer.current);
      restoreFocusTimer.current = window.setTimeout(() => trigger.current?.focus({ preventScroll: true }), 0);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      close();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open, close]);

  return <div className={`ink-popover references-popover${menuRow ? ' w-full' : ''}`} ref={wrapper} onPointerDown={(event) => {
    // React bubbles events from the preview portal through this wrapper.
    if (event.target instanceof Element && event.target.closest('[data-spatial-link-peek]')) event.stopPropagation();
  }}>
    <button ref={trigger} type="button"
      className={menuRow
        ? 'flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]'
        : `ws-icon-button references-trigger ${iconButtonClass(open)}`}
      data-references-trigger aria-label="引用清单" title="引用清单" aria-expanded={open} aria-controls={popoverId}
      onClick={() => { if (open) close(); else setOpen(true); }}>
      {menuRow ? <>
        <span className="flex min-w-0 items-center gap-2">
          <Link2 className="h-3.5 w-3.5 shrink-0 text-[var(--ink-text-muted)]" strokeWidth={1.5} aria-hidden="true" />
          <span className="truncate">引用清单</span>
        </span>
        {links.length > 0 && <span className="font-mono-tabular text-[10.5px] text-[var(--ink-text-muted)]">{links.length}</span>}
      </> : <>
        <Link2 size={15} strokeWidth={1.5} aria-hidden="true" />
        {links.length > 0 && <span className="references-trigger-count" aria-hidden="true">{links.length}</span>}
      </>}
    </button>
    {open && <LiquidSurface tier="control" bucket="lg-refract-card" id={popoverId}
      className="ink-popover-panel ink-popover-end references-popover-panel lg-popover-glass" role="group" aria-label="引用清单" data-references-popover>
      <header className="references-popover-header">
        <h2 className="references-popover-title">引用清单</h2>
        <span className="references-popover-count">{links.length} 条引用</span>
      </header>
      {links.length > 0 ? <ReferenceList doc={doc} links={links} documents={documents} resources={resources} onClose={close} />
        : <p className="references-popover-empty">当前工作区暂无引用 · 框选内容可建立跨文档关联</p>}
    </LiquidSurface>}
  </div>;
}
