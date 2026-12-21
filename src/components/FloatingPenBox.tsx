import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  BoxSelect, Briefcase, CircleDot, Eraser, GripHorizontal, GripVertical, Hand, Lasso, Pen, Plus, Redo2, SlidersHorizontal, Type, Undo2,
  type LucideIcon,
} from 'lucide-react';
import { useCanvasInteraction } from '../canvas/canvasInteraction';
import { selectCanRedo, selectCanUndo, useInkStore } from '../store/useInkStore';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import type { BrushKind, BrushPreset, CanvasTargetId, InkTool, PenBoxDock } from '../types/ink';
import { OpticalColorPopover } from './OpticalColorPopover';
import { visibleInkOnDark } from './colorWheelPalette';
import { BrushStrokeGlyph, RadialPenWheel, ToolSetsSection, WheelSlotPicker, composeWheelItems, itemLabel, toolTips, type WheelItem } from './RadialPenWheel';
import {
  BrushDetailPanel, FloatingPanel, PANEL_GAP, SelectionBadge, WheelSlotHeader, WheelToolParameters,
  addPenSlot, brushIcons, brushLabels, isPen, penSlotsOf, topSafeEdge, useDarkPenSurface, type PenKind,
} from './penBoxShared';
import { usePenBoxController } from './usePenBoxController';
import './floatingPenBox.css';

const utilities: { tool: InkTool; icon: LucideIcon; label: string }[] = [
  { tool: 'pan', icon: Hand, label: '平移 (按住空格)' },
  { tool: 'eraser', icon: Eraser, label: '橡皮擦' },
  { tool: 'select-lasso', icon: Lasso, label: '套索选择' },
  { tool: 'select-rect', icon: BoxSelect, label: '框选' },
  { tool: 'note', icon: Type, label: 'Markdown 笔记 (T)' },
];

/** Unified host: the radial pen wheel or the classic capsule dock, per `penBoxStyle`. */
export function FloatingPenBox({ historyTarget, clipAvailable = false }: { historyTarget?: CanvasTargetId; clipAvailable?: boolean }) {
  const style = useInkStore((s) => s.penBoxStyle);
  return style === 'capsule'
    ? <CapsulePenDock historyTarget={historyTarget} clipAvailable={clipAvailable} />
    : <RadialPenWheel historyTarget={historyTarget} clipAvailable={clipAvailable} />;
}

/**
 * Places a `w`×`h` capsule panel flush against its anchor button: right of it for a left dock, left of it for a
 * right dock, above it for a bottom dock — centered on the button and clamped to the viewport.
 */
export function placeCapsulePanel(rect: DOMRect, dock: PenBoxDock, w: number, h: number,
  viewport = { width: window.innerWidth, height: window.innerHeight }, topSafe = topSafeEdge()): { left: number; top: number } {
  let left: number;
  let top: number;
  if (dock === 'left') {
    left = rect.right + PANEL_GAP;
    top = rect.top + rect.height / 2 - h / 2;
  } else if (dock === 'right') {
    left = rect.left - w - PANEL_GAP;
    top = rect.top + rect.height / 2 - h / 2;
  } else {
    left = rect.left + rect.width / 2 - w / 2;
    top = rect.top - h - PANEL_GAP;
  }
  left = Math.max(PANEL_GAP, Math.min(viewport.width - w - PANEL_GAP, left));
  top = Math.max(topSafe, Math.min(viewport.height - h - PANEL_GAP, top));
  return { left, top };
}

function CapsulePenDock({ historyTarget, clipAvailable }: { historyTarget?: CanvasTargetId; clipAvailable: boolean }) {
  const controller = usePenBoxController();
  const { isWriting, subscribeWriting } = useCanvasInteraction();
  const dock = useInkStore((s) => s.penBoxDock);
  const tool = useInkStore((s) => s.activeTool);
  const preset = useInkStore((s) => s.activeBrushPreset);
  const slots = useInkStore((s) => s.brushSlots);
  const wheelSlots = useInkStore((s) => s.wheelSlots);
  const activeWheelSlotIndex = useInkStore((s) => s.activeWheelSlotIndex);
  const recentColors = useInkStore((s) => s.recentColors);
  const darkSurface = useDarkPenSurface();
  const canUndo = useInkStore((s) => selectCanUndo(s, historyTarget));
  const canRedo = useInkStore((s) => selectCanRedo(s, historyTarget));
  const [moving, setMoving] = useState<{ x: number; y: number } | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [anchorKey, setAnchorKey] = useState('settings');
  const [colorAnchor, setColorAnchor] = useState<DOMRect | null>(null);
  const [toolSetsOpen, setToolSetsOpen] = useState(false);
  const toolSetsButton = useRef<HTMLButtonElement>(null);
  const toolSetsPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!toolSetsOpen) return;
    const outside = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (!toolSetsPanel.current?.contains(target) && !toolSetsButton.current?.contains(target)) setToolSetsOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setToolSetsOpen(false); };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('keydown', escape); };
  }, [toolSetsOpen]);
  const box = useRef<HTMLDivElement>(null);
  const anchors = useRef(new Map<string, HTMLButtonElement>());
  const drag = useRef<{ clientX: number; clientY: number; x: number; y: number; maxX: number; maxY: number; moved: boolean } | null>(null);
  const state = useInkStore.getState();
  const { popover, setPopover, closeAllPopovers, colorOpen, openColor, isEditingSelection, display } = controller;
  const open = popover === 'detail';
  useLayoutEffect(() => {
    const sync = () => box.current?.classList.toggle('pointer-events-none', isWriting() && !colorOpen && !open);
    sync();
    return subscribeWriting(sync);
  }, [isWriting, subscribeWriting, colorOpen, open, dock]);
  const vertical = dock !== 'bottom';
  const items = useMemo(() => composeWheelItems(wheelSlots ?? [], slots), [wheelSlots, slots]);
  const wheelBrushIds = new Set(items.flatMap((item) => item.type === 'brush' ? [item.preset.id] : []));
  const additionalPens = penSlotsOf(slots).filter((brush) => !wheelBrushIds.has(brush.id));
  const wheelTools = new Set(items.flatMap((item) => item.type === 'tool' ? [item.tool] : item.type === 'brush' && item.preset.kind === 'eraser' ? ['eraser'] : []));
  const brushMode = isPen(tool);
  const eraserSlot = slots.find((slot) => slot.kind === 'eraser');
  const kindCounts = items.reduce<Partial<Record<BrushKind, number>>>((counts, item) => {
    if (item.type === 'brush') counts[item.preset.kind] = (counts[item.preset.kind] ?? 0) + 1;
    return counts;
  }, {});

  const anchorRef = useCallback((key: string) => (element: HTMLButtonElement | null) => {
    if (element) anchors.current.set(key, element);
    else anchors.current.delete(key);
  }, []);

  function openAnchored(key: string): void {
    if (open && anchorKey === key) {
      setPopover(null);
      openColor(false);
      return;
    }
    setAnchorKey(key);
    openColor(false);
    setPopover('detail');
  }

  useLayoutEffect(() => {
    if (!colorOpen) return;
    const measure = () => setColorAnchor((document.querySelector('[data-ink-pen-ui="capsule-popover"]') ?? box.current)?.getBoundingClientRect() ?? null);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [colorOpen, open, dock, anchorKey]);

  function startDock(e: PointerEvent<HTMLButtonElement>): void {
    const bounds = box.current?.getBoundingClientRect();
    const workspace = box.current?.offsetParent?.getBoundingClientRect();
    if (!bounds || !workspace) return;
    closeAllPopovers();
    drag.current = {
      clientX: e.clientX, clientY: e.clientY, moved: false,
      x: bounds.left - workspace.left, y: bounds.top - workspace.top,
      maxX: workspace.width - bounds.width, maxY: workspace.height - bounds.height,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function moveDock(e: PointerEvent<HTMLButtonElement>): void {
    const start = drag.current;
    if (!start) return;
    const dx = e.clientX - start.clientX, dy = e.clientY - start.clientY;
    if (!start.moved && Math.hypot(dx, dy) < 5) return;
    start.moved = true;
    setMoving({ x: Math.max(0, Math.min(start.maxX, start.x + dx)), y: Math.max(0, Math.min(start.maxY, start.y + dy)) });
  }

  function endDock(e: PointerEvent<HTMLButtonElement>): void {
    const start = drag.current;
    if (!start) return;
    const workspace = box.current?.offsetParent?.getBoundingClientRect();
    if (start.moved && workspace) {
      const x = e.clientX - workspace.left, y = e.clientY - workspace.top;
      const edges: [PenBoxDock, number][] = [['left', x], ['right', workspace.width - x], ['bottom', workspace.height - y]];
      edges.sort((a, b) => a[1] - b[1]);
      state.setPenBoxDock(edges[0][0]);
    } else if (!start.moved) {
      const order: PenBoxDock[] = ['bottom', 'left', 'right'];
      state.setPenBoxDock(order[(order.indexOf(dock) + 1) % order.length]);
    }
    drag.current = null;
    setMoving(null);
  }

  function selectSlot(item: WheelItem, index: number): void {
    if (item.type === 'brush' && controller.applySlotPreset(item.preset)) return;
    if (index === activeWheelSlotIndex || (item.type === 'tool' && item.tool === 'clip' && !clipAvailable)) {
      openAnchored(item.slotId);
      return;
    }
    state.activateWheelSlot(index);
    closeAllPopovers();
  }

  function selectAdditionalPen(brush: BrushPreset): void {
    if (controller.applySlotPreset(brush)) return;
    if (activeWheelSlotIndex < 0 && brushMode && preset.id === brush.id) openAnchored(brush.id);
    else { state.setActiveBrushPreset(brush.id); closeAllPopovers(); }
  }

  function selectUtility(next: InkTool): void {
    if (tool === next || (next === 'select-lasso' && tool === 'lasso')) {
      if (next === 'eraser') openAnchored('eraser');
      return;
    }
    if (next === 'eraser' && eraserSlot) state.setActiveBrushPreset(eraserSlot.id);
    else state.setActiveTool(next);
    closeAllPopovers();
  }

  const sep = <div className={vertical ? 'my-0.5 h-px w-5 shrink-0 bg-[var(--ink-border)]' : 'mx-0.5 h-5 w-px shrink-0 bg-[var(--ink-border)]'} />;
  const toolClass = (active: boolean) => `relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-all duration-150 ${active
    ? 'bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-[var(--accent-ring)]'
    : 'text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]'}`;
  const smallClass = (active = false) => `flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-35 ${active
    ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'text-[var(--ink-text-muted)] hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]'}`;
  const panelIndex = anchorKey === 'settings' ? activeWheelSlotIndex : items.findIndex((item) => item.slotId === anchorKey);
  const panelItem = items[panelIndex];
  const editingActiveSlot = panelIndex >= 0 && panelIndex === activeWheelSlotIndex;
  const toolParameters = editingActiveSlot && (panelItem?.type === 'shape' ? 'shape'
    : panelItem?.type === 'tool' && panelItem.tool === 'laser' ? 'laser' : null);
  const toolTip = panelItem?.type === 'tool' ? toolTips[panelItem.tool] : null;
  const brushDetail = isEditingSelection || (panelItem ? editingActiveSlot && (panelItem.type === 'brush' || (panelItem.type === 'tool' && panelItem.tool === 'eraser')) : brushMode || tool === 'eraser');
  const showPopover = open && (panelItem || brushDetail);
  const dockLabel = { bottom: '底部', left: '左侧', right: '右侧' }[dock];
  const panelLabel = isEditingSelection ? '选区笔画设置' : panelItem ? `笔轮槽位 ${panelIndex + 1} 设置`
    : tool === 'eraser' ? '橡皮擦设置' : '画笔设置';
  const settingsAvailable = activeWheelSlotIndex >= 0 || brushMode || tool === 'eraser' || isEditingSelection;

  const placePanel = (w: number, h: number) => {
    const anchor = anchors.current.get(anchorKey) ?? anchors.current.get('settings') ?? box.current;
    const rect = anchor?.getBoundingClientRect();
    return rect ? placeCapsulePanel(rect, dock, w, h) : { left: PANEL_GAP, top: PANEL_GAP };
  };

  useLayoutEffect(() => {
    const parent = box.current?.parentElement;
    if (!parent) return;
    const workspaces = [...parent.children].filter((node) => node.classList.contains('study-workspace'));
    for (const workspace of workspaces) workspace.classList.toggle('has-bottom-pen-dock', dock === 'bottom');
    return () => {
      for (const workspace of workspaces) workspace.classList.remove('has-bottom-pen-dock');
    };
  }, [dock]);

  return <div ref={box} className={`ink-pen-box ink-pen-${dock} absolute z-40 select-none transition-opacity duration-200`}
    data-dock-position={dock} data-ink-pen-ui="capsule" data-editing-selection={isEditingSelection ? 'true' : undefined}
    style={moving ? { left: moving.x, top: moving.y, right: 'auto', bottom: 'auto', transform: 'none' } : undefined}>
    {isEditingSelection && <SelectionBadge count={controller.selectionCount} className={`ink-capsule-badge ink-capsule-badge-${dock}`} />}
    {showPopover && <FloatingPanel place={placePanel} placeKey={`${dock}|${anchorKey}|${panelIndex}|${isEditingSelection}`}
      className="rpw-detail-panel max-h-[min(640px,calc(100dvh-96px))]" data-ink-pen-ui="capsule-popover" data-anchor-slot={anchorKey}
      role="dialog" aria-label={panelLabel}>
      {panelItem && !isEditingSelection && panelIndex >= 0 && <WheelSlotHeader item={panelItem} index={panelIndex} slotCount={items.length}
        darkSurface={darkSurface}
        brushDetail={Boolean(editingActiveSlot && panelItem.type === 'brush' && panelItem.preset.kind !== 'eraser')}
        activeSlot={editingActiveSlot}
        icon={panelItem.type === 'brush' && panelItem.preset.kind !== 'eraser' ? undefined : <svg viewBox="-16 -14 32 28" width="22" height="22" aria-hidden="true"><BrushStrokeGlyph item={panelItem} darkSurface={darkSurface} /></svg>}
        title={panelItem.type === 'tool' ? panelItem.label : panelItem.type === 'brush' && panelItem.preset.kind === 'eraser' ? '橡皮擦' : undefined}
        onRename={(name) => { if (panelItem.type === 'brush') useInkStore.getState().updateBrushSlot(panelItem.preset.id, { name }); }}
        onMove={(from, to) => useInkStore.getState().moveWheelSlot(from, to)} onDone={closeAllPopovers} />}
      {panelItem && !isEditingSelection && <WheelSlotPicker item={panelItem} index={panelIndex} clipAvailable={clipAvailable} />}
      {brushDetail && <BrushDetailPanel controller={controller} showAttributes hideBrushKind={Boolean(panelItem)}
        hideHeader={Boolean(panelItem && !isEditingSelection)} insetCard={Boolean(panelItem && !isEditingSelection)} onDone={closeAllPopovers} />}
      {!isEditingSelection && toolParameters && <WheelToolParameters tool={toolParameters} hideHeader={Boolean(panelItem)} onDone={closeAllPopovers} />}
      {!isEditingSelection && toolTip && <div className="rpw-param-card rpw-tool-tip-card"><p className="rpw-tool-tip m-0 text-[length:var(--ink-fs-xs)] leading-snug text-[var(--ink-text-secondary)]">{toolTip}</p></div>}
      {panelItem && !isEditingSelection && <p className="mt-2.5 m-0 text-[10.5px] leading-snug text-[var(--ink-text-muted)]">再次点击当前笔位可打开 / 关闭此面板。</p>}
    </FloatingPanel>}
    {toolSetsOpen && <FloatingPanel placeKey={`tool-sets|${dock}`} className="w-[256px] p-2" data-ink-pen-ui="capsule-tool-sets"
      role="menu" aria-label="笔袋预设" place={(w, h) => {
        const rect = toolSetsButton.current?.getBoundingClientRect();
        return rect ? placeCapsulePanel(rect, dock, w, h) : { left: PANEL_GAP, top: PANEL_GAP };
      }}>
      <div ref={toolSetsPanel}><ToolSetsSection /></div>
    </FloatingPanel>}
    {colorOpen && createPortal(<OpticalColorPopover color={display.mixedColor ? preset.color : display.color} recentColors={recentColors}
      isEditingSelection={isEditingSelection} anchorRect={colorAnchor} preferredSide={dock === 'right' ? 'left' : 'right'}
      onSelectColor={controller.applyColor} onPreviewColor={controller.previewColor} onClose={() => openColor(false)} />, document.body)}
    <LiquidSurface as="div" tier="lens" bucket="lg-refract-pill-lg" darkTone={darkSurface}
      className={`ink-pen-tools ink-capsule-lens flex items-center gap-1 rounded-full ${vertical ? 'max-h-[calc(100dvh-140px)] flex-col overflow-y-auto px-1.5 py-2' : 'max-w-[calc(100vw-24px)] flex-row overflow-x-auto px-2 py-1.5'}`}
      style={{ boxShadow: isEditingSelection ? 'var(--ink-shadow-md), 0 0 0 3px var(--accent-soft)' : 'var(--ink-shadow-md)' }}
      role="toolbar" aria-label="笔盒" aria-orientation={vertical ? 'vertical' : 'horizontal'}>
      <button type="button" className={`ink-pen-grip ${smallClass()} cursor-grab touch-none active:cursor-grabbing`} aria-label={`笔盒停靠：${dockLabel}，点击切换或拖到边缘`}
        title={`停靠在${dockLabel} · 点击切换 / 拖动到边缘`}
        onPointerDown={startDock} onPointerMove={moveDock} onPointerUp={endDock} onPointerCancel={() => { drag.current = null; setMoving(null); }}
        onKeyDown={(e) => {
          const next = { ArrowLeft: 'left', ArrowRight: 'right', ArrowDown: 'bottom' }[e.key] as PenBoxDock | undefined;
          if (next) { e.preventDefault(); state.setPenBoxDock(next); }
        }}>
        {vertical ? <GripHorizontal className="h-3.5 w-3.5" /> : <GripVertical className="h-3.5 w-3.5" />}
      </button>
      {sep}
      <div className={`flex items-center gap-0.5 ${vertical ? 'flex-col' : 'flex-row'}`} role="group" aria-label="笔轮槽位">
        {items.map((item, index) => {
          const brush = item.type === 'brush' ? item.preset : undefined;
          const active = index === activeWheelSlotIndex;
          const label = itemLabel(item);
          const name = isEditingSelection && brush?.kind !== 'eraser' && brush ? `将「${label}」应用到选区` : label;
          const expanded = open && anchorKey === item.slotId;
          return <button key={item.slotId} ref={anchorRef(item.slotId)} type="button" draggable aria-label={name}
            aria-pressed={active} aria-expanded={active || expanded ? expanded : undefined} data-slot-id={item.slotId} data-wheel-slot={index}
            title={name} onClick={() => selectSlot(item, index)}
            onDragStart={(e) => { setDragFrom(index); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(index)); }}
            onDragOver={(e) => { if (dragFrom === null) return; e.preventDefault(); if (dragOver !== index) setDragOver(index); }}
            onDragLeave={() => { if (dragOver === index) setDragOver(null); }}
            onDrop={(e) => { e.preventDefault(); if (dragFrom !== null) state.moveWheelSlot(dragFrom, index); setDragFrom(null); setDragOver(null); }}
            onDragEnd={() => { setDragFrom(null); setDragOver(null); }}
            className={`${toolClass(active)} ${dragOver === index && dragFrom !== index ? 'ring-2 ring-[var(--accent)]' : ''} ${dragFrom === index ? 'opacity-45' : ''}`}>
            <svg className="h-5 w-6" viewBox="-15 -13 30 26" aria-hidden="true">
              <BrushStrokeGlyph item={item} darkSurface={darkSurface} />
            </svg>
            {brush && (kindCounts[brush.kind] ?? 0) > 1 && <span aria-hidden="true"
              className="font-mono-tabular pointer-events-none absolute -top-0.5 right-0 rounded-[4px] bg-[var(--lg-control-bg)] px-0.5 text-[8.5px] leading-tight font-semibold text-[var(--ink-text-primary)] ring-1 ring-[var(--lg-outer-border)]">
              {brush.kind === 'highlighter' ? Math.round(brush.size) : brush.size.toFixed(1)}</span>}
          </button>;
        })}
        {additionalPens.map((brush) => {
          const Icon = brushIcons[brush.kind as PenKind] ?? Pen;
          const label = `${brush.name} · ${brush.size.toFixed(1)}pt`;
          return <button key={brush.id} ref={anchorRef(brush.id)} type="button" className={toolClass(false)}
            aria-label={label} title={label} onClick={() => selectAdditionalPen(brush)}>
            <Icon className="h-4 w-4" style={{ color: darkSurface ? visibleInkOnDark(brush.color) : brush.color }} />
          </button>;
        })}
        {settingsAvailable && <button ref={anchorRef('settings')} type="button" onClick={() => openAnchored('settings')} aria-label={panelLabel} title={panelLabel}
          aria-expanded={open && anchorKey === 'settings'} className={`ink-pen-settings ${smallClass(open && anchorKey === 'settings')}`}>
          <SlidersHorizontal className="h-3.5 w-3.5" /></button>}
        <button type="button" onClick={() => { addPenSlot(); closeAllPopovers(); }} aria-label="新建画笔槽" title="新建画笔槽" className={`${smallClass()} hover:!text-[var(--accent)]`}>
          <Plus className="h-3.5 w-3.5" /></button>
      </div>
      {sep}
      {utilities.filter(({ tool }) => !wheelTools.has(tool)).map(({ tool: id, icon: Icon, label }) => {
        return <button key={id} ref={id === 'eraser' ? anchorRef('eraser') : undefined} type="button" aria-label={label} title={label}
          aria-expanded={id === 'eraser' ? open && anchorKey === 'eraser' : undefined} onClick={() => selectUtility(id)} className={`ink-pen-tool ${toolClass(false)}`}>
          <Icon className="h-[16.5px] w-[16.5px]" /></button>;
      })}
      {(historyTarget || canUndo || canRedo) && <>
        {sep}
        <button type="button" onClick={() => state.undo(historyTarget)} disabled={!canUndo} aria-label="撤销" title="撤销 (Ctrl+Z)"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)] disabled:opacity-35">
          <Undo2 className="h-4 w-4" /></button>
        <button type="button" onClick={() => state.redo(historyTarget)} disabled={!canRedo} aria-label="重做" title="重做 (Ctrl+Y)"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)] disabled:opacity-35">
          <Redo2 className="h-4 w-4" /></button>
      </>}
      {sep}
      <button ref={toolSetsButton} type="button" onClick={() => { closeAllPopovers(); setToolSetsOpen((value) => !value); }}
        aria-label="笔袋预设" title="笔袋预设 · 一键切换整套画笔" aria-expanded={toolSetsOpen} className={smallClass(toolSetsOpen)}>
        <Briefcase className="h-3.5 w-3.5" /></button>
      <button type="button" onClick={() => { closeAllPopovers(); setToolSetsOpen(false); state.setPenBoxStyle('wheel'); }} aria-label="切换为悬浮环形笔轮" title="切换为星轨角轮"
        className={smallClass()}><CircleDot className="h-3.5 w-3.5" /></button>
    </LiquidSurface>
  </div>;
}
