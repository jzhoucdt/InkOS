import { ArrowDown, ArrowUp, Eye, EyeOff, GripVertical, LockKeyhole, LockKeyholeOpen, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { autoLayerIdForTool, isWritableLayer, resolveImageLayerId, resolveManualLayer, resolveNoteLayerId, resolveStrokeLayerId } from '../store/layers';
import { AI_AUTHOR_KEY, authorFilterHelper, selectDocumentLayers, useInkStore } from '../store/useInkStore';
import { documentIdForTarget } from '../sync/syncClient';
import type { CanvasTargetId, LayerId, LayerMeta, LayerMode } from '../types/ink';
import { LiquidSlider } from '../ui/glass/LiquidSlider';
import { LiquidSurface } from '../ui/glass/LiquidSurface';

const icon = 'h-3.5 w-3.5';
const rowButton = 'grid h-6 w-6 shrink-0 place-items-center rounded-full text-[var(--ink-text-secondary)] enabled:hover:bg-[var(--lg-well-hover)] enabled:hover:text-[var(--ink-text-primary)] disabled:opacity-30';
const layerPanelStyles = `
  .ink-popover-panel.has-layer-controls { display: contents; }
  .ink-layer-controls.lg-modal {
    --ink-text-secondary: #474950;
    --ink-text-muted: #63666d;
    --accent: #005bbe;
    --lg-modal-bg: rgba(250, 251, 253, .94);
    box-sizing: border-box;
    width: min(calc(348px * var(--ink-ui-scale, 1)), calc(100vw - 16px));
    min-width: 0;
    padding: 12px;
    border: 0.5px solid var(--lg-outer-border);
    border-radius: 20px;
    white-space: normal;
  }
  :is(:root.dark, [data-theme="dark"]) .ink-layer-controls.lg-modal {
    --ink-text-secondary: #e0e2e9;
    --ink-text-muted: #c9cdd5;
    --accent: #8ecaff;
    --lg-modal-bg: rgba(28, 30, 35, .94);
  }
  .ink-popover-panel > .ink-layer-controls.lg-modal {
    position: absolute;
    z-index: 45;
    top: calc(100% + 8px * var(--ink-ui-scale, 1));
    max-height: calc(100vh - 60px);
    max-height: calc(100dvh - 60px);
  }
  .ink-layer-authors button { color: var(--accent); }
  .ink-layer-authors button[aria-pressed="false"] { color: var(--ink-text-muted); }
  .ink-popover-start > .ink-layer-controls.lg-modal { left: 0; }
  .ink-popover-end > .ink-layer-controls.lg-modal { right: 0; }
  .ink-topbar-document-tools > .ink-popover .ink-layer-controls.lg-modal {
    right: auto;
    left: 50%;
    transform: translateX(-50%);
  }
  .ink-topbar-compact-document-tools > .ink-popover-panel.has-layer-controls-descendant {
    width: calc(384px * var(--ink-ui-scale, 1));
  }
  .ws-compact-context > .ink-popover.has-layer-controls { display: contents; }
  .ink-topbar-compact-document-tools .ink-popover-panel .ink-popover-panel > .ink-layer-controls.lg-modal {
    position: relative;
    inset: auto;
    width: 100%;
    order: 1;
    flex: 0 0 100%;
    margin-block: 4px;
  }
`;

function LayerButton({ label, ...props }: ComponentProps<'button'> & { label: string }) {
  return <button type="button" className={rowButton} aria-label={label} title={label} {...props} />;
}

function authorColor(authorId: string): string {
  let hash = 0;
  for (const character of authorId) hash = (hash * 31 + character.charCodeAt(0)) | 0;
  return `hsl(${Math.abs(hash) % 360} 72% 42%)`;
}

function LayerNameInput({ layer, ownerDocId, close }: { layer: LayerMeta; ownerDocId: string; close(): void }) {
  const cancelled = useRef(false);
  return <input aria-label={`重命名 ${layer.name}`} defaultValue={layer.name} autoFocus
    className="h-6 w-full min-w-0 rounded-[4px] border border-[var(--accent)] bg-[var(--ink-surface)] px-1 text-[12px] outline-none"
    onFocus={(event) => event.currentTarget.select()}
    onBlur={(event) => {
      if (!cancelled.current) useInkStore.getState().renameLayer(layer.id, event.currentTarget.value, ownerDocId);
      close();
    }} onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        event.currentTarget.blur();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelled.current = true;
        close();
      }
    }} />;
}

export function LayerPanel({ ownerDocId, resourceKind, targetId }: {
  ownerDocId: string;
  resourceKind: 'pdf' | 'docx' | 'canvas' | 'companion';
  targetId?: CanvasTargetId;
}) {
  const doc = useInkStore((state) => state.documents.find(({ id }) => id === ownerDocId));
  const layers = useInkStore((state) => selectDocumentLayers(state, ownerDocId));
  const mode = useInkStore((state) => doc ? doc.layerMode ?? 'auto' : state.layerMode);
  const selected = useInkStore((state) => doc ? doc.activeLayerId : state.activeLayerId);
  const toolLayer = useInkStore((state) => autoLayerIdForTool(state.clipMode && doc?.kind === 'pdf' ? 'clip' : state.activeTool));
  const contentTarget = targetId ?? `board:${ownerDocId}`;
  const strokesByTarget = useInkStore((state) => state.strokesByTarget);
  const hiddenAuthorIds = useInkStore((state) => state.hiddenAuthorIds);
  const highlightedAuthorId = useInkStore((state) => state.highlightedAuthorId);
  const isSharedWorkspace = useInkStore((state) => state.isSharedWorkspace);
  const protectOwnerLayer = useInkStore((state) => state.protectOwnerLayer);
  const workspaceOwnerUserId = useInkStore((state) => state.workspaceOwnerUserId);
  const accountId = useInkStore((state) => state.workspaceSettings.accountId);
  const currentUserId = accountId || (!isSharedWorkspace ? 'local' : null);
  const notesByTarget = useInkStore((state) => state.notesByTarget);
  const imagesByTarget = useInkStore((state) => state.imagesByTarget);
  const clipsByTarget = useInkStore((state) => state.clipsByTarget);
  const docRefsByTarget = useInkStore((state) => state.docRefsByTarget);
  const pageFramesByTarget = useInkStore((state) => state.pageFramesByTarget);
  const [showEmpty, setShowEmpty] = useState(false);
  const [renaming, setRenaming] = useState<LayerId>();
  const [opacityOpen, setOpacityOpen] = useState<LayerId>();
  const [opacityClosed, setOpacityClosed] = useState<LayerId>();
  const [dropTarget, setDropTarget] = useState<LayerId>();
  const dragged = useRef<LayerId | undefined>(undefined);
  const listId = useId();

  const currentLayer = mode === 'auto' ? toolLayer : resolveManualLayer(layers, selected)?.id;
  const occupied = new Set<LayerId>();
  const authors = new Map<string, { name: string; count: number }>();
  const registerAuthor = (authorUserId: string, authorName?: string, strokes = 0) => {
    const previous = authors.get(authorUserId);
    authors.set(authorUserId, { name: authorName || previous?.name || authorUserId, count: (previous?.count ?? 0) + strokes });
  };
  const authorCanBeShown = (layerId: LayerId) => {
    const layer = layers.find(({ id }) => id === layerId);
    if (!layer) return true;
    return layer.visible && (layer.visibility !== 'private' || layer.ownerUserId === currentUserId);
  };
  const visibleWithoutAi = authorFilterHelper([AI_AUTHOR_KEY], layers);
  let hasAiInk = false;
  const matchesDoc = (key: string) => key === contentTarget || documentIdForTarget(key as CanvasTargetId) === ownerDocId;
  for (const [key, list] of Object.entries(strokesByTarget)) {
    if (!matchesDoc(key)) continue;
    for (const stroke of list) {
      const layerId = resolveStrokeLayerId(stroke, layers);
      occupied.add(layerId);
      if (stroke.authorUserId && authorCanBeShown(layerId)) registerAuthor(stroke.authorUserId, stroke.authorName, 1);
      if (!hasAiInk && !visibleWithoutAi(stroke)) hasAiInk = true;
    }
  }
  if (hasAiInk) authors.set(AI_AUTHOR_KEY, { name: 'AI', count: Object.entries(strokesByTarget)
    .filter(([key]) => matchesDoc(key)).flatMap(([, list]) => list).filter((stroke) => !visibleWithoutAi(stroke)).length });
  for (const [key, list] of Object.entries(notesByTarget)) {
    if (matchesDoc(key)) list.forEach((note) => {
      const layerId = resolveNoteLayerId(note, layers);
      occupied.add(layerId);
      if (note.authorUserId && authorCanBeShown(layerId)) registerAuthor(note.authorUserId, note.authorName);
    });
  }
  for (const collection of [imagesByTarget, clipsByTarget, docRefsByTarget, pageFramesByTarget]) {
    for (const [key, list] of Object.entries<{ layerId?: LayerId; authorUserId?: string; authorName?: string }[]>(collection)) {
      if (!matchesDoc(key)) continue;
      list.forEach((image) => {
        const layerId = resolveImageLayerId(image, layers);
        occupied.add(layerId);
        if (image.authorUserId && authorCanBeShown(layerId)) registerAuthor(image.authorUserId, image.authorName);
      });
    }
  }

  const renderOrder = layers.filter(({ id }) => id !== 'base' || resourceKind === 'pdf' || resourceKind === 'docx').reverse();
  const foldable = new Set(renderOrder.filter((layer) => layer.autoKey && layer.id !== 'base' && layer.id !== currentLayer
    && layer.visible && !layer.locked && layer.opacity === 1 && !occupied.has(layer.id)).map(({ id }) => id));
  const shown = mode === 'manual' || showEmpty ? renderOrder : renderOrder.filter(({ id }) => !foldable.has(id));
  const actions = useInkStore.getState();
  const stopDrag = () => {
    dragged.current = undefined;
    setDropTarget(undefined);
  };

  const panelRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const directPanel = el.parentElement?.classList.contains('ink-popover-panel') ? el.parentElement : null;
    const popover = el.closest('.ink-popover');
    const compactPanel = el.closest('.ink-topbar-compact-document-tools')?.querySelector(':scope > .ink-popover-panel') ?? null;
    directPanel?.classList.add('has-layer-controls');
    popover?.classList.add('has-layer-controls');
    compactPanel?.classList.add('has-layer-controls-descendant');
    return () => {
      directPanel?.classList.remove('has-layer-controls');
      popover?.classList.remove('has-layer-controls');
      compactPanel?.classList.remove('has-layer-controls-descendant');
    };
  }, []);

  return <LiquidSurface ref={panelRef} as="section" tier="modal" bucket="lg-refract-card" className="ink-layer-controls flex min-h-0 flex-col" data-wheel-zone="layer-panel" data-layer-mode={mode}
    aria-label="图层设置" onKeyDown={(event) => { if (event.key === 'Tab') event.stopPropagation(); }}>
    <style href="inkos-layer-panel" precedence="default">{layerPanelStyles}</style>
    <div className="mb-2.5 flex shrink-0 flex-wrap items-center justify-between gap-1.5">
      <h2 className="!m-0 text-[13px] font-semibold">图层</h2>
      <div role="group" aria-label="图层模式" className="flex items-center gap-0.5 rounded-full bg-[var(--lg-well-bg)] p-0.5">
        {([['auto', '自动'], ['manual', '手动']] satisfies [LayerMode, string][]).map(([id, label]) => <button key={id} type="button"
          aria-pressed={mode === id} onClick={() => actions.setLayerMode(id, ownerDocId)}
          className={`rounded-full px-3 py-1 text-[11px] font-medium ${mode === id
            ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'text-[var(--ink-text-secondary)] hover:bg-[var(--lg-well-hover)] hover:text-[var(--ink-text-primary)]'}`}>{label}</button>)}
      </div>
      <button type="button" aria-label="新建图层" onClick={() => actions.createLayer(ownerDocId)}
        className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]">
        <Plus className={icon} strokeWidth={1.5} aria-hidden="true" />新建
      </button>
      <button type="button" aria-label="新建私有草稿层" onClick={() => actions.createPrivateDraftLayer(ownerDocId)}
        className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-[var(--ink-text-secondary)] hover:bg-[var(--lg-well-hover)]">
        <LockKeyhole className={icon} strokeWidth={1.5} aria-hidden="true" />新建私有草稿层
      </button>
    </div>
    {authors.size > 0 && <div role="group" aria-label="作者筛选"
      className="ink-layer-authors mb-2 flex max-h-24 shrink-0 flex-wrap items-center gap-1 overflow-y-auto rounded-[13px] bg-[var(--lg-well-bg)] p-1 text-[11px]">
      <span className="px-1 text-[var(--ink-text-secondary)]">作者筛选</span>
      {[...authors].map(([key, author]) => {
        const label = author.name;
        const shown = !hiddenAuthorIds.includes(key);
        const Icon = shown ? Eye : EyeOff;
        const highlighted = highlightedAuthorId === key;
        return <span key={key} className="inline-flex items-center gap-0.5 rounded-full bg-[var(--lg-control-bg)] pl-2 pr-0.5">
          <button type="button" title={`高亮 ${label}`} aria-pressed={highlighted} onClick={() => actions.setHighlightedAuthorId(highlighted ? null : key)}
            className="inline-flex max-w-full items-center gap-1 rounded-full py-1 text-[var(--ink-text-primary)] hover:text-[var(--accent)]">
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: authorColor(key) }} aria-hidden="true" />
            <span className="max-w-24 truncate">{label}</span>
            <span className="rounded-full bg-[var(--lg-well-bg)] px-1.5 text-[10px] text-[var(--ink-text-secondary)]">{key === workspaceOwnerUserId ? '所有者' : '协作者'}</span>
            <span className="font-mono-tabular text-[10px] text-[var(--ink-text-muted)]">{author.count}</span>
          </button>
          <button type="button" title={`${shown ? '隐藏' : '显示'} ${label}`} aria-label={`${shown ? '隐藏' : '显示'} ${label}`}
            aria-pressed={shown} onClick={() => actions.toggleAuthorVisibility(key)} className="rounded-full p-1 text-[var(--ink-text-secondary)] hover:bg-[var(--lg-well-hover)]">
            <Icon className="h-3 w-3" aria-hidden="true" />
          </button>
        </span>;
      })}
      {highlightedAuthorId && <button type="button" className="rounded-full px-2 py-1 text-[var(--accent)] hover:bg-[var(--lg-well-hover)]"
        onClick={() => actions.setHighlightedAuthorId(null)}>显示全部作者</button>}
      {hiddenAuthorIds.length > 0 && <button type="button" className="rounded-full px-2 py-1 hover:bg-[var(--lg-well-hover)]"
        onClick={actions.resetAuthorFilter}>显示所有笔迹</button>}
    </div>}
    <ul id={listId} className="m-0 min-h-0 max-h-[min(56dvh,360px)] list-none space-y-0.5 overflow-y-auto overscroll-contain rounded-[13px] bg-[var(--lg-well-bg)] p-1">
      {shown.map((layer, index) => {
        const { id, name, locked, visible, opacity, system } = layer;
        const isCurrent = currentLayer === id;
        const editing = renaming === id;
        const showOpacity = opacityOpen === id || (isCurrent && opacityClosed !== id);
        const percentage = Math.round(opacity * 100);
        const deleteDisabled = locked || !layers.some((item) => item.id !== id && isWritableLayer(item));
        const privateLayer = layer.visibility === 'private';
        const ownerLayer = !privateLayer && isSharedWorkspace && protectOwnerLayer && Boolean(workspaceOwnerUserId) && layer.ownerUserId === workspaceOwnerUserId;
        const sharedLayer = isSharedWorkspace && !privateLayer && !ownerLayer && layer.ownerUserId !== workspaceOwnerUserId;
        return <li key={id} data-layer-id={id} draggable={!editing}
          className={`rounded-[10px] border px-1.5 py-0.5 ${dropTarget === id ? 'border-[var(--accent)]' : 'border-transparent'} ${isCurrent
            ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--lg-well-hover)]'}`}
          onClick={(event) => {
            if (!(event.target instanceof Element) || event.target.closest('button, input')) return;
            actions.selectLayer(id, ownerDocId);
          }}
          onDragStart={(event) => {
            dragged.current = id;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('application/x-inkos-layer', id);
          }} onDragOver={(event) => {
            if (!dragged.current) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setDropTarget(id === dragged.current ? undefined : id);
          }} onDrop={(event) => {
            if (!dragged.current) return;
            event.preventDefault();
            actions.reorderLayer(dragged.current, id, ownerDocId);
            stopDrag();
          }} onDragEnd={stopDrag}>
          <div className="flex flex-wrap items-center gap-0.5">
            <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-[var(--ink-text-muted)]" strokeWidth={1.5} aria-hidden="true" />
            <div className="min-w-[48px] flex-1">
              {editing ? <LayerNameInput layer={layer} ownerDocId={ownerDocId} close={() => setRenaming(undefined)} /> : <button type="button"
                title={name} aria-pressed={mode === 'manual' && isCurrent} onClick={() => actions.selectLayer(id, ownerDocId)}
                onDoubleClick={() => setRenaming(id)}
                className="flex h-7 w-full min-w-0 items-center gap-1 rounded-[4px] px-0.5 text-left text-[12px]">
                <span className={`min-w-0 truncate ${visible ? 'text-[var(--ink-text-primary)]' : 'text-[var(--ink-text-muted)]'}`}>{name}</span>
                {isCurrent && <span className="shrink-0 rounded-full bg-[var(--lg-well-bg)] px-1.5 text-[10px] text-[var(--accent)]">当前</span>}
              </button>}
            </div>
            {(ownerLayer || privateLayer || sharedLayer) && <div className="flex flex-wrap gap-1 px-0.5 pb-1">
              {ownerLayer && <span className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-control-bg)] px-2 py-0.5 text-[10px] text-[var(--ink-text-secondary)]"><ShieldCheck className="h-3 w-3" aria-hidden="true" />原稿层（受保护）</span>}
              {sharedLayer && <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] text-[var(--accent)]">公共协作层</span>}
              {privateLayer && <span className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-control-bg)] px-2 py-0.5 text-[10px] text-[var(--ink-text-muted)]"><EyeOff className="h-3 w-3" aria-hidden="true" />私有草稿（仅自己可见）</span>}
            </div>}
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <button type="button" aria-expanded={showOpacity} aria-label={`${name} 不透明度 ${percentage}%`} title="调整不透明度"
                className="font-mono-tabular min-w-9 rounded-full bg-[var(--lg-control-bg)] px-1 py-0.5 text-center text-[10px] text-[var(--ink-text-secondary)] hover:bg-[var(--lg-control-hover)]"
                onClick={() => {
                  setOpacityOpen(showOpacity ? undefined : id);
                  setOpacityClosed(showOpacity && isCurrent ? id : undefined);
                }}>{percentage}%</button>
              <LayerButton label={`${visible ? '隐藏' : '显示'} ${name}`} onClick={() => actions.toggleLayerVisibility(id, ownerDocId)}>
                {visible ? <Eye className={icon} strokeWidth={1.5} aria-hidden="true" /> : <EyeOff className={icon} strokeWidth={1.5} aria-hidden="true" />}
              </LayerButton>
              <LayerButton label={`${locked ? '解锁' : '锁定'} ${name}`} onClick={() => actions.setLayerLocked(id, !locked, ownerDocId)}>
                {locked ? <LockKeyhole className={icon} strokeWidth={1.5} aria-hidden="true" /> : <LockKeyholeOpen className={icon} strokeWidth={1.5} aria-hidden="true" />}
              </LayerButton>
              <LayerButton label={`重命名 ${name}`} aria-expanded={editing} onClick={() => setRenaming(id)}><Pencil className={icon} strokeWidth={1.5} aria-hidden="true" /></LayerButton>
            <LayerButton label="上移图层" disabled={index === 0} onClick={() => actions.reorderLayer(id, shown[index - 1].id, ownerDocId)}>
                <ArrowUp className={icon} strokeWidth={1.5} aria-hidden="true" />
              </LayerButton>
              <LayerButton label="下移图层" disabled={index === shown.length - 1} onClick={() => actions.reorderLayer(id, shown[index + 1].id, ownerDocId)}>
                <ArrowDown className={icon} strokeWidth={1.5} aria-hidden="true" />
              </LayerButton>
              {system ? <span className="w-6" /> : <LayerButton label={`删除 ${name}`} disabled={deleteDisabled}
                onClick={() => actions.deleteLayer(id, ownerDocId)}><Trash2 className={icon} strokeWidth={1.5} aria-hidden="true" /></LayerButton>}
            </div>
          </div>
          {showOpacity && <div className="px-2 pb-1">
            <LiquidSlider min={0} max={100} step={1} value={percentage} ariaLabel={`${name} 不透明度`}
              onChange={(value) => actions.setLayerOpacity(id, value / 100, ownerDocId)} />
          </div>}
        </li>;
      })}
    </ul>
    {mode === 'auto' && foldable.size > 0 && <button type="button" aria-expanded={showEmpty} aria-controls={listId}
      onClick={() => setShowEmpty(!showEmpty)}
      className="mt-1.5 w-full shrink-0 rounded-full px-2 py-1.5 text-left text-[11px] text-[var(--ink-text-secondary)] hover:bg-[var(--lg-well-bg)]">
      {showEmpty ? '收起空图层' : `显示空图层 (${foldable.size})`}
    </button>}
  </LiquidSurface>;
}
