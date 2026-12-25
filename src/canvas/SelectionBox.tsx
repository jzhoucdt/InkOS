import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Copy, Crop, FileOutput, FileText, Files, Link2, LockKeyhole, LockKeyholeOpen, Palette, Pencil, Plus, RotateCw, Scissors, SlidersHorizontal, Trash2, X } from 'lucide-react';
import type { PointerEvent } from 'react';
import { brushLabels, penKinds } from '../components/penBoxShared';
import { useInkStore } from '../store/useInkStore';
import { DOC_REF_SIZES, docRefPreviewHeight } from '../store/docRefCards';
import type { TargetSpatialLink } from '../store/spatialLinks';
import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, BrushPreset, CanvasTargetId, DocRefCard, InkDocument, InkSelection } from '../types/ink';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { applyMatrix, boxCorners, center, screen } from './geometry';
import type { Camera, Matrix, Point } from './geometry';
import { isMixedSelection, spatialAnchorSelectionId } from './selection';
import { placeSelectionPanel, placeSelectionToolbar } from './selectionToolbarPlacement';

const brushKinds = penKinds.map((value) => ({ value, label: brushLabels[value] }));
export const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
export type Handle = typeof handles[number] | 'move' | 'rotate';

export function handlePoint(box: BBox, handle: Handle): Point {
  const mid = center(box);
  return {
    x: handle.includes('w') ? box.minX : handle.includes('e') && handle !== 'rotate' && handle !== 'move' ? box.maxX : mid.x,
    y: handle.includes('n') ? box.minY : handle.includes('s') ? box.maxY : mid.y,
  };
}

interface Props {
  box: BBox;
  targetId: CanvasTargetId;
  camera: Camera;
  preview: Matrix;
  selection: InkSelection;
  anchors?: readonly TargetSpatialLink[];
  rotationDegrees: number | null;
  scalePercent: number | null;
  isTransforming: boolean;
  lockStrokeWidth: boolean;
  onToggleLockStrokeWidth: () => void;
  onFlipHorizontal: () => void;
  onFlipVertical: () => void;
  viewport: { width: number; height: number };
  toolbarTop?: number;
  onStart: (event: PointerEvent, handle: Handle) => void;
  brushDraft: Partial<BrushPreset> | null;
  onBrushPreview: (patch: Partial<BrushPreset> | null) => void;
  onBrushChange: (patch: Partial<BrushPreset>) => void;
  onCrop: () => void;
  onEditNote?: (id: string) => void;
  onDocRefUpdate?: (id: string, patch: Partial<DocRefCard>) => void;
  onKeepForeground: () => void;
  onDuplicate: () => void;
  onCopy: () => void;
  onCut?: () => void;
  onDelete: () => void;
  onTransfer: (document: InkDocument, mode: 'move' | 'copy') => boolean;
  /** Starts a 2-step spatial link from this selection; absent outside a study workspace. */
  onEmbedBlock?: () => void;
  onLink?: () => void;
  lifted?: boolean;
}

interface RangeProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  preview: (value: number | null) => void;
  commit: (value: number) => void;
}

function BrushRange({ label, value, min, max, step, display, preview, commit }: RangeProps) {
  const pointer = useRef<number | null>(null);
  const draft = useRef<number | null>(null);
  useEffect(() => {
    const finish = (e: globalThis.PointerEvent) => {
      if (pointer.current !== e.pointerId) return;
      pointer.current = null;
      const next = draft.current;
      draft.current = null;
      if (e.type === 'pointerup' && next !== null) commit(next);
      else preview(null);
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    };
  }, [commit, preview]);
  return <label className="ink-selection-range">
    {label} <span>{display}</span>
    <input type="range" min={min} max={max} step={step} value={value} aria-valuetext={display}
      onPointerDown={(e) => {
        if (e.button !== 0 || pointer.current !== null) return;
        pointer.current = e.pointerId;
      }}
      onChange={(e) => {
        const next = e.currentTarget.valueAsNumber;
        if (pointer.current === null) commit(next);
        else {
          draft.current = next;
          preview(next);
        }
      }} />
  </label>;
}

function Swatches({ colors, selected, onChange, onRemove }: {
  colors: string[]; selected?: string; onChange: (color: string) => void; onRemove?: (color: string) => void;
}) {
  return <div className="ink-selection-colors" role="group" aria-label="笔迹颜色">
    {colors.map((color) => <span key={color}>
      <button type="button" title={color} aria-label={`批量改色 ${color}`}
        aria-pressed={selected?.toLowerCase() === color.toLowerCase()} onClick={() => onChange(color)}
        style={{ '--ink-swatch': color } as React.CSSProperties} />
      {onRemove && <button type="button" title="移除常用色" aria-label={`移除常用色 ${color}`} onClick={() => onRemove(color)}>
        <X size={13} />
      </button>}
    </span>)}
  </div>;
}

function TransferDocuments({ targetId, onTransfer }: {
  targetId: CanvasTargetId;
  onTransfer: (document: InkDocument, mode: 'move' | 'copy') => void;
}) {
  const documents = useInkStore((s) => s.documents);
  const activeTabId = useInkStore((s) => s.activeTabId);
  const [mode, setMode] = useState<'move' | 'copy'>('move');
  const ownerId = documentIdForTarget(targetId);
  const sourceId = documents.some((doc) => doc.id === ownerId) ? ownerId : activeTabId;
  const destinations = documents.filter((doc) => !doc.trashedAt && doc.id !== sourceId);
  return <>
    <div className="ink-selection-transfer-modes" role="group" aria-label="转移方式">
      <button type="button" aria-pressed={mode === 'move'} onClick={() => setMode('move')}>移动 (剪切)</button>
      <button type="button" aria-pressed={mode === 'copy'} onClick={() => setMode('copy')}>复制</button>
    </div>
    {destinations.length ? <ul className="ink-selection-transfer-list" aria-label="目标文档">
      {destinations.map((doc) => <li key={doc.id}>
        <button type="button" title={doc.title} onClick={() => onTransfer(doc, mode)}>
          <span>{doc.title}</span>
          <small>{doc.kind === 'board' ? '画布' : doc.kind.toUpperCase()}</small>
        </button>
      </li>)}
    </ul> : <div className="ink-selection-transfer-empty">没有其他可用文档</div>}
  </>;
}

export function SelectionBox({ box, targetId, camera, preview, selection, anchors, rotationDegrees, scalePercent, isTransforming, lockStrokeWidth, onToggleLockStrokeWidth, onFlipHorizontal, onFlipVertical, viewport, toolbarTop = 38, onStart,
  brushDraft, onBrushPreview, onBrushChange, onCrop, onEditNote, onDocRefUpdate, onKeepForeground, onDuplicate, onCopy, onCut, onDelete, onTransfer, onEmbedBlock, onLink, lifted = false }: Props) {
  const [open, setOpen] = useState<'brush' | 'colors' | 'transfer' | 'doc-ref' | null>(null);
  const colors = useInkStore((state) => state.selectionColors);
  const setColors = useInkStore((state) => state.setSelectionColors);
  const paletteToggle = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const toolbar = useRef<HTMLElement>(null);
  const [toolbarSize, setToolbarSize] = useState({ width: 360, height: 42 });
  const brushToggle = useRef<HTMLButtonElement>(null);
  const transferToggle = useRef<HTMLButtonElement>(null);
  const docRefToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open !== 'transfer' && open !== 'doc-ref' && open !== 'colors') return;
    const closeOutside = (event: globalThis.PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || toolbar.current?.contains(target)) return;
      const select = toolbar.current?.querySelector('[role="combobox"][aria-controls]');
      const menuId = select?.getAttribute('aria-controls');
      if (menuId && document.getElementById(menuId)?.contains(target)) return;
      setOpen(null);
    };
    window.addEventListener('pointerdown', closeOutside, true);
    return () => window.removeEventListener('pointerdown', closeOutside, true);
  }, [open]);
  const position = (p: Point) => screen(applyMatrix(p, preview), camera);
  const corners = boxCorners(box).map(position);
  const top = position(handlePoint(box, 'n'));
  const middle = position(center(box));
  const length = Math.hypot(top.x - middle.x, top.y - middle.y) || 1;
  const rotate = { x: top.x + (top.x - middle.x) * 24 / length, y: top.y + (top.y - middle.y) * 24 / length };

  // Small-selection visual expansion: when screen bbox is < 36px, symmetrically expand visual handles outward
  const screenWidth = Math.max(...corners.map((c) => c.x)) - Math.min(...corners.map((c) => c.x));
  const screenHeight = Math.max(...corners.map((c) => c.y)) - Math.min(...corners.map((c) => c.y));
  const minVisualSpread = 36;
  const visualExpandX = Math.max(0, (minVisualSpread - screenWidth) / 2);
  const visualExpandY = Math.max(0, (minVisualSpread - screenHeight) / 2);

  const minX = Math.min(...corners.map((c) => c.x)) - visualExpandX;
  const maxX = Math.max(...corners.map((c) => c.x)) + visualExpandX;
  const minY = Math.min(...corners.map((c) => c.y)) - visualExpandY;
  const maxY = Math.max(...corners.map((c) => c.y)) + visualExpandY;

  // Rotation handle sits cleanly above expanded visual top edge
  const rotateY = Math.min(rotate.y, minY - 24);

  const docRefCount = selection.docRefs?.length ?? 0;
  const count = selection.strokes.length + selection.images.length + selection.notes.length + selection.clips.length +
    docRefCount + selection.pageFrames.length;
  const imageOnly = count === 1 && selection.images.length === 1;
  const singleNote = count === 1 ? selection.notes[0] : undefined;
  const singleDocRef = count === 1 ? selection.docRefs?.[0] : undefined;
  const editNote = singleNote && onEditNote ? () => onEditNote(singleNote.id) : undefined;
  const brushStrokes = selection.strokes.filter(({ shape }) => !shape);
  const firstBrush = brushStrokes[0]?.brush;
  const mixed = (key: keyof BrushPreset) =>
    brushDraft?.[key] === undefined && brushStrokes.some(({ brush }) => brush[key] !== firstBrush?.[key]);
  const preset = firstBrush && { ...firstBrush, ...brushDraft };
  const showForegroundFilter = isMixedSelection(selection);
  const filterWidth = showForegroundFilter ? 52 : 0;
  const extraWidth = filterWidth + (onEmbedBlock ? 32 : 0) + (onLink ? 56 : 0) + (onCut ? 32 : 0);
  const textTransfer = viewport.width >= 360 + extraWidth;
  const baseWidth = 220 + extraWidth + (selection.strokes.length ? 40 : 0) + (preset ? 64 : imageOnly || editNote || singleDocRef ? 32 : 0) + (textTransfer ? 30 : 0);
  const quickColors = colors.slice(0, Math.max(0, Math.floor((viewport.width - baseWidth - 12) / 24)));
  const toolbarPlacement = placeSelectionToolbar({ x: middle.x, aboveBottom: rotateY - 16, belowBottom: maxY + 52 }, toolbarSize, viewport, toolbarTop);
  const left = toolbarPlacement.left;
  useLayoutEffect(() => {
    const element = toolbar.current;
    if (!element) return;
    const measure = () => {
      const bounds = element.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) setToolbarSize({ width: bounds.width, height: bounds.height });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const panelPlacement = placeSelectionPanel(toolbarPlacement, 246, viewport);
  const panelStyle = { left: `calc(50% + ${panelPlacement.offset}px)`, width: panelPlacement.width,
    ...(panelPlacement.above ? { bottom: 'calc(100% + 6px)' } : { top: 'calc(100% + 6px)' }),
    maxHeight: panelPlacement.maxHeight };
  const color = mixed('color') ? undefined : preset?.color;
  const customColor = color && /^#[\da-f]{6}$/i.test(color) ? color : '#202124';
  const changeColor = (value: string) => onBrushChange({ color: value });
  function range(key: 'size' | 'opacity' | 'smoothing', label: string) {
    const value = preset![key];
    const isSize = key === 'size';
    const shown = isSize ? Math.round(value * 100) / 100 : Math.round(value * 100);
    return <BrushRange label={label} value={shown} min={isSize ? Math.min(.5, shown) : 0}
      max={isSize ? Math.max(48, Math.ceil(firstBrush!.size)) : 100} step={isSize ? .5 : 1}
      display={mixed(key) ? '混合' : `${shown}${isSize ? ' px' : '%'}`}
      preview={(next) => onBrushPreview(next === null ? null : { [key]: isSize ? next : next / 100 })}
      commit={(next) => onBrushChange({ [key]: isSize ? next : next / 100 })} />;
  }

  const liftHintLeft = Math.min(Math.max(middle.x, 110), Math.max(110, viewport.width - 110));
  const liftHintTop = minY > toolbarTop + 52 ? minY - 44 : Math.min(Math.max(toolbarTop, viewport.height - 44), maxY + 14);

  return <div className={`ink-selection${lifted ? ' is-lifted' : ''}`} data-lifted={lifted ? 'true' : 'false'}>
    {lifted && <div className="ink-selection-lift-hint" role="status" style={{ left: liftHintLeft, top: liftHintTop }}>已抬起 · 拖出分享为图片</div>}
    <svg className="ink-selection-outline" aria-hidden="true">
      {/* Full-viewport architectural alignment guide lines */}
      <line className="ink-guide-line" x1={0} y1={minY} x2={viewport.width} y2={minY} />
      <line className="ink-guide-line" x1={maxX} y1={0} x2={maxX} y2={viewport.height} />
      <line className="ink-guide-line" x1={0} y1={maxY} x2={viewport.width} y2={maxY} />
      <line className="ink-guide-line" x1={minX} y1={0} x2={minX} y2={viewport.height} />

      {/* Interactive interior */}
      <polygon className="ink-selection-interior" points={corners.map(({ x, y }) => `${x},${y}`).join(' ')}
        onPointerDown={(e) => onStart(e, 'move')} onDoubleClick={editNote && ((e) => {
          e.stopPropagation();
          editNote();
        })} />
      {anchors?.map((anchor) => <polygon key={spatialAnchorSelectionId(anchor)} className="ink-selection-anchor-outline"
        data-selection-anchor={anchor.link.id}
        points={boxCorners(anchor.localAnchor.bbox).map(position).map(({ x, y }) => `${x},${y}`).join(' ')} />)}

      {/* Center crosshair */}
      <line className="ink-center-hair" x1={middle.x - 6.5} y1={middle.y} x2={middle.x - 2.5} y2={middle.y} />
      <line className="ink-center-hair" x1={middle.x + 2.5} y1={middle.y} x2={middle.x + 6.5} y2={middle.y} />
      <line className="ink-center-hair" x1={middle.x} y1={middle.y - 6.5} x2={middle.x} y2={middle.y - 2.5} />
      <line className="ink-center-hair" x1={middle.x} y1={middle.y + 2.5} x2={middle.x} y2={middle.y + 6.5} />

      {/* Rotation handle stem */}
      <line className="ink-rotate-stem" x1={top.x} y1={top.y} x2={rotate.x} y2={rotateY} />
    </svg>

    {/* 4 hollow white circular corner handles */}
    {(['nw', 'ne', 'se', 'sw'] as const).map((handle) => {
      const p = position(handlePoint(box, handle));
      const visualX = handle.includes('w') ? p.x - visualExpandX : handle.includes('e') ? p.x + visualExpandX : p.x;
      const visualY = handle.includes('n') ? p.y - visualExpandY : handle.includes('s') ? p.y + visualExpandY : p.y;
      return <button type="button" key={handle} className={`ink-corner-handle ink-corner-${handle}`}
        aria-label={`缩放 ${handle}`} style={{ left: visualX, top: visualY }} onPointerDown={(e) => onStart(e, handle)} />;
    })}

    {/* Invisible edge resize handles */}
    {(['n', 'e', 's', 'w'] as const).map((handle) => {
      const p = position(handlePoint(box, handle));
      return <button type="button" key={handle} className={`ink-edge-handle ink-edge-${handle}`}
        aria-label={`缩放 ${handle}`} style={{ left: p.x, top: p.y }} onPointerDown={(e) => onStart(e, handle)} />;
    })}

    <button type="button" className="ink-rotate-handle lg-control" aria-label="旋转"
      style={{ left: rotate.x, top: rotateY }} onPointerDown={(e) => onStart(e, 'rotate')}>
      <RotateCw size={11} strokeWidth={1.5} />
    </button>

    {(rotationDegrees !== null || scalePercent !== null) && <output className="ink-transform-pill lg-control font-mono-tabular" style={{ left: rotate.x + 32, top: rotateY + 10 }}>
      {rotationDegrees !== null ? `${rotationDegrees}°` : `${scalePercent}%`}
    </output>}

    {!lifted && !isTransforming && <LiquidSurface ref={toolbar} tier="control" bucket="lg-refract-pill-sm"
      className="ink-selection-actions" role="toolbar" aria-label="选区操作"
      style={{ left, top: toolbarPlacement.bottom, maxWidth: toolbarPlacement.maxWidth, maxHeight: toolbarPlacement.maxHeight }} onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        e.stopPropagation();
        setOpen(null);
        if (open === 'brush') {
          onBrushPreview(null);
          brushToggle.current?.focus();
        } else if (open === 'colors') paletteToggle.current?.focus();
        else if (open === 'transfer') transferToggle.current?.focus();
        else docRefToggle.current?.focus();
      }}>
      {preset && quickColors.length > 0 && <Swatches colors={quickColors} selected={color} onChange={changeColor} />}
      {preset && <button ref={paletteToggle} type="button" title="管理常用色" aria-label="管理常用色"
        aria-expanded={open === 'colors'} aria-controls={open === 'colors' ? popoverId : undefined}
        onClick={() => { onBrushPreview(null); setOpen(open === 'colors' ? null : 'colors'); }}><Palette size={16} /></button>}
      {selection.strokes.length > 0 && <>
        <button type="button" title={lockStrokeWidth ? '已锁定线宽（缩放不改粗细）· 点击切换等比缩放' : '等比缩放线宽 · 点击锁定线宽'}
          aria-label="锁定线宽" aria-pressed={lockStrokeWidth} onClick={onToggleLockStrokeWidth}
          className={lockStrokeWidth ? 'is-active' : undefined}>
          {lockStrokeWidth ? <LockKeyhole size={16} strokeWidth={1.5} /> : <LockKeyholeOpen size={16} strokeWidth={1.5} />}
        </button>
        <div className="ink-toolbar-divider" />
      </>}
      {preset && <button ref={brushToggle} type="button" title="编辑笔迹" aria-label="编辑笔迹"
        aria-expanded={open === 'brush'} aria-controls={open === 'brush' ? popoverId : undefined}
        onClick={() => setOpen(open === 'brush' ? null : 'brush')}>
        <SlidersHorizontal size={16} strokeWidth={1.5} />
      </button>}
      {imageOnly && <button type="button" title="裁剪图片" aria-label="裁剪图片" onClick={onCrop}><Crop size={16} strokeWidth={1.5} /></button>}
      {singleDocRef && onDocRefUpdate && <button ref={docRefToggle} type="button" title="文档引用卡设置" aria-label="文档引用卡设置"
        aria-expanded={open === 'doc-ref'} aria-controls={open === 'doc-ref' ? popoverId : undefined}
        onClick={() => setOpen(open === 'doc-ref' ? null : 'doc-ref')}><SlidersHorizontal size={16} strokeWidth={1.5} /></button>}
      {singleDocRef && onDocRefUpdate && open === 'doc-ref' && <LiquidSurface tier="modal" bucket="lg-refract-card"
        id={popoverId} className="ink-doc-ref-settings" style={panelStyle}>
        <div className="ink-doc-ref-field">
          <span>尺寸</span>
          <LiquidSelect size="sm" fullWidth ariaLabel="尺寸" placeholder="自定义" value={singleDocRef.preset ?? ''}
            options={(Object.keys(DOC_REF_SIZES) as (keyof typeof DOC_REF_SIZES)[]).map((value) => ({ value, label: value }))}
            onChange={(preset) => { if (preset) onDocRefUpdate(singleDocRef.id, { preset }); }} />
        </div>
        <div className="ink-doc-ref-field">
          <span>预览</span>
          <LiquidSelect<NonNullable<DocRefCard['previewMode']>> size="sm" fullWidth ariaLabel="预览" value={singleDocRef.previewMode ?? 'crop'}
            options={[{ value: 'crop', label: '裁切填满' }, { value: 'fit', label: '完整显示' }]}
            onChange={(previewMode) => onDocRefUpdate(singleDocRef.id, { previewMode })} />
        </div>
        <label className="ink-doc-ref-field">预览高度<input type="number" min={8} max={docRefPreviewHeight({ height: singleDocRef.height })}
          key={`${singleDocRef.id}:${docRefPreviewHeight(singleDocRef)}`} defaultValue={docRefPreviewHeight(singleDocRef)}
          onBlur={(event) => {
            const value = event.currentTarget.valueAsNumber;
            if (Number.isFinite(value) && value !== docRefPreviewHeight(singleDocRef)) {
              onDocRefUpdate(singleDocRef.id, { previewHeight: value });
            }
          }} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} /></label>
      </LiquidSurface>}
      {editNote && <button type="button" title="编辑文字" aria-label="编辑文字" onClick={editNote}><Pencil size={16} strokeWidth={1.5} /></button>}
      {showForegroundFilter && <button type="button" className="ink-selection-foreground-filter" title="保留笔迹和文字"
        aria-label="仅笔迹" onPointerDown={(e) => e.stopPropagation()} onClick={onKeepForeground}>仅笔迹</button>}
      <button type="button" title="复制 (Ctrl+D)" aria-label="复制" onClick={onDuplicate}><Files size={16} strokeWidth={1.5} /></button>
      <button type="button" title="拷贝 (Ctrl+C)" aria-label="拷贝" onClick={onCopy}><Copy size={16} strokeWidth={1.5} /></button>
      {onCut && <button type="button" title="剪切 (Ctrl+X)" aria-label="剪切" onClick={onCut}><Scissors size={16} strokeWidth={1.5} /></button>}
      {onEmbedBlock && <button type="button" title="嵌入块文档" aria-label="嵌入块文档"
        onClick={onEmbedBlock}><FileText size={16} strokeWidth={1.5} /></button>}
      {onLink && <button type="button" className="ink-selection-link" title="关联到任意 PDF 页或画布" aria-label="建立空间关联"
        onClick={onLink}><Link2 size={15} strokeWidth={1.5} /><span>关联</span></button>}
      <div className="ink-toolbar-divider" />
      <button type="button" title="水平翻转" aria-label="水平翻转" onClick={onFlipHorizontal}>
        <svg viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
          <line x1="8" y1="2" x2="8" y2="14" strokeDasharray="1.5 1.5" />
          <path d="M 3 5 L 7 8 L 3 11 Z" fill="currentColor" stroke="none" />
          <path d="M 13 5 L 9 8 L 13 11 Z" fill="none" />
        </svg>
      </button>
      <button type="button" title="垂直翻转" aria-label="垂直翻转" onClick={onFlipVertical}>
        <svg viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
          <line x1="2" y1="8" x2="14" y2="8" strokeDasharray="1.5 1.5" />
          <path d="M 5 3 L 8 7 L 11 3 Z" fill="currentColor" stroke="none" />
          <path d="M 5 13 L 8 9 L 11 13 Z" fill="none" />
        </svg>
      </button>
      <button ref={transferToggle} type="button" className={textTransfer ? 'ink-selection-transfer-trigger' : undefined}
        title="移至文档" aria-label="移至文档" aria-expanded={open === 'transfer'}
        aria-controls={open === 'transfer' ? popoverId : undefined} onClick={() => {
          onBrushPreview(null);
          setOpen(open === 'transfer' ? null : 'transfer');
        }}>
        {textTransfer ? '移至文档' : <FileOutput size={16} strokeWidth={1.5} />}
      </button>
      {open === 'transfer' && <LiquidSurface as="section" tier="modal" bucket="lg-refract-card"
        className="ink-selection-panel ink-selection-transfer" id={popoverId} aria-label="移至文档" style={panelStyle}>
        <TransferDocuments targetId={targetId} onTransfer={(document, mode) => {
          if (!onTransfer(document, mode)) return;
          setOpen(null);
          if (mode === 'copy') transferToggle.current?.focus();
        }} />
      </LiquidSurface>}
      {preset && (open === 'brush' || open === 'colors') && <LiquidSurface as="section" tier="modal" bucket="lg-refract-card"
        className="ink-selection-panel ink-selection-brush" id={popoverId} aria-label={open === 'colors' ? '常用色' : '笔迹设置'} style={panelStyle}>
        <div className="ink-selection-brush-colors">
          <label className="ink-selection-color">自定义颜色
            <input type="color" value={customColor}
              onChange={(e) => changeColor(e.currentTarget.value)} />
          </label>
          {open === 'colors' && <button type="button" title="添加常用色" aria-label="添加常用色"
            disabled={colors.some((entry) => entry.toLowerCase() === customColor.toLowerCase())}
            onClick={() => setColors([...colors, customColor])}><Plus size={16} /></button>}
        </div>
        {open === 'colors' ? <Swatches colors={colors} selected={color} onChange={changeColor}
          onRemove={(removed) => setColors(colors.filter((entry) => entry !== removed))} /> : <>
        <div className="ink-selection-brush-kind">
          <span>笔型</span>
          <LiquidSelect size="sm" fullWidth ariaLabel="笔型" placeholder="选择笔型"
            menuClassName="ink-selection-brush-kind-menu"
            value={mixed('kind') ? '' : brushKinds.find(({ value }) => value === preset.kind)?.value ?? ''}
            options={brushKinds}
            onChange={(kind) => { if (kind) onBrushChange({ kind }); }} />
        </div>
        {range('size', '粗细')}
        {range('opacity', '不透明度')}
        {range('smoothing', '平滑度')}
        </>}
      </LiquidSurface>}
      <div className="ink-toolbar-divider ink-delete-divider" role="separator" aria-orientation="vertical" />
      <button type="button" className="ink-selection-delete" title="删除 (Delete)" aria-label="删除" onClick={onDelete}>
        <Trash2 size={16} strokeWidth={1.5} />
      </button>
    </LiquidSurface>}
  </div>;
}
