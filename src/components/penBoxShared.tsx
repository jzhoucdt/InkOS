import type * as React from 'react';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpRight, ChevronLeft, ChevronRight, Copy, Feather, Highlighter, Palette, Pen, Pencil, Sparkles, Trash2, type LucideIcon,
} from 'lucide-react';
import { isDarkPaper } from '../canvas/paperRenderer';
import { applyPressureCurve } from '../engine/pressure';
import { resolveBoardPaper, resolveScratchpadPaper, useInkStore } from '../store/useInkStore';
import type { BrushKind, BrushPreset, EngineeringSubMode, EraserMode, InkTool, ShapeFillMode, ShapeToolKind } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { LiquidSlider } from '../ui/glass/LiquidSlider';
import { contrastTextColor, normalizeHex, sameHex } from './colorWheelPalette';
import './floatingPenBox.css';
import {
  attributeRange, clampAttribute, formatSize, type PenBoxController, type ScrubAttribute,
} from './usePenBoxController';

export type PenKind = Exclude<BrushKind, 'eraser'>;
export const brushIcons: Record<PenKind, LucideIcon> = { gel: Pen, fountain: Feather, ballpoint: Pen, pencil: Pencil, highlighter: Highlighter, engineering: ArrowUpRight, neon: Sparkles };
export const brushLabels: Record<PenKind, string> = { gel: '签字笔', fountain: '钢笔', ballpoint: '圆珠笔', pencil: '铅笔', highlighter: '荧光笔', engineering: '工程笔', neon: '霓虹发光笔' };
export const brushShort: Record<PenKind, string> = { gel: '签字', fountain: '钢笔', ballpoint: '圆珠', pencil: '铅笔', highlighter: '荧光', engineering: '工程', neon: '霓虹' };
export const penKinds: PenKind[] = ['gel', 'fountain', 'ballpoint', 'pencil', 'highlighter', 'engineering', 'neon'];
export const engineeringModes: [EngineeringSubMode, string][] = [['dashed', '虚线'], ['dotted', '点线'], ['arrow', '箭头']];
const pressurePresets = [['轻柔', 0.7], ['线性', 1], ['硬朗', 1.5]] as const;
const neonSwatches = ['#00A8FF', '#10E860', '#FF2A9D', '#FF6B00', '#A855F7', '#FFE600'];
export const isPen = (tool: InkTool): tool is PenKind => tool in brushIcons;

const legacyBrushNames: Record<string, string> = {
  'gel pen': '签字笔', 'fountain pen': '钢笔', pencil: '铅笔', highlighter: '荧光笔',
  'engineering pen': '工程笔', 'neon pen': '霓虹发光笔', eraser: '橡皮擦',
};

export function localizeBrushName(name: string, _kind?: BrushKind): string {
  return legacyBrushNames[name.toLowerCase()] ?? name;
}

export type WheelSlotItem =
  | { type: 'brush'; slotId: string; preset: BrushPreset }
  | { type: 'shape'; slotId: string; shapeConfig: { shapeKind?: ShapeToolKind } }
  | { type: 'tool'; slotId: string; tool: string; label?: string };

const wheelToolTitles: Record<string, string> = {
  eraser: '橡皮擦', 'select-lasso': '自由套索', 'select-rect': '矩形框选', clip: 'PDF 摘录',
  pan: '抓手平移', note: 'Markdown 笔记', laser: '激光笔',
};

export function WheelSlotHeader({ item, index, slotCount, darkSurface, brushDetail = false, activeSlot = false, icon, title,
  onRename, onMove, onDone }: {
  item: WheelSlotItem; index: number; slotCount: number; darkSurface: boolean; brushDetail?: boolean; activeSlot?: boolean;
  icon?: React.ReactNode; title?: string; onRename(name: string): void; onMove(from: number, to: number): void; onDone(): void;
}) {
  const activePen = item.type === 'brush' && brushDetail && item.preset.kind !== 'eraser';
  const activeEraser = item.type === 'brush' && activeSlot && item.preset.kind === 'eraser';
  const brushName = item.type === 'brush' ? localizeBrushName(item.preset.name, item.preset.kind) : '';
  const resolvedTitle = title ?? (item.type === 'brush' ? brushName : item.type === 'tool'
    ? wheelToolTitles[item.tool] ?? item.label ?? item.tool : '图形 / 遮挡胶带');

  return <div className="rpw-slot-header" data-dark-surface={darkSurface ? 'true' : undefined}>
    <div className="rpw-slot-header-identity">
      {item.type === 'brush' && !activeEraser ? <>
        <span className="rpw-ink-dot" style={{ backgroundColor: item.preset.color }} aria-hidden="true" />
        {activePen
          ? <input aria-label="画笔名称" value={brushName} onChange={(event) => onRename(event.currentTarget.value)}
            className="rpw-slot-title-input" />
          : <span className="rpw-slot-title">{brushName}</span>}
      </> : <>
        <span className="rpw-slot-icon">{icon}</span>
        <span className="rpw-slot-title">{resolvedTitle}</span>
      </>}
    </div>
    <div className="rpw-slot-header-actions">
      <span className="rpw-slot-index font-mono-tabular">#{index + 1}</span>
      <span className="rpw-slot-stepper" aria-label="移动槽位">
        <button type="button" aria-label="前移" disabled={index <= 0} onClick={() => { onMove(index, index - 1); onDone(); }}>
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <span aria-hidden="true" />
        <button type="button" aria-label="后移" disabled={index >= slotCount - 1} onClick={() => { onMove(index, index + 1); onDone(); }}>
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </span>
      <button type="button" className="rpw-done-pill" onClick={onDone}>完成</button>
    </div>
  </div>;
}

export function useDarkPenSurface(): boolean {
  return useInkStore((state) => {
    const activeDoc = state.documents.find((doc) => doc.id === state.activeTabId);
    const paper = activeDoc
      ? activeDoc.kind === 'board' ? resolveBoardPaper(state, activeDoc) : resolveScratchpadPaper(state, activeDoc)
      : state.boardPaper;
    return state.themeSettings.mode === 'dark' || isDarkPaper(paper)
      || (typeof document !== 'undefined' && document.documentElement.classList.contains('dark'));
  });
}

export const shapeLabels: Record<ShapeToolKind, string> = {
  rect: '矩形', 'rounded-rect': '圆角', ellipse: '椭圆', line: '直线', arrow: '箭头', triangle: '三角形',
};

export function ShapeGlyph({ kind, fillMode = 'stroke', color = 'currentColor', fillColor = color, maskReveal = false }: {
  kind: ShapeToolKind; fillMode?: ShapeFillMode; color?: string; fillColor?: string; maskReveal?: boolean;
}) {
  const fill = maskReveal || fillMode !== 'stroke' ? fillColor : 'none';
  const geometry = {
    rect: <rect x="-10" y="-7" width="20" height="14" rx="0.5" />,
    'rounded-rect': <rect x="-10" y="-7" width="20" height="14" rx="4.5" />,
    ellipse: <ellipse rx="10" ry="7" />,
    line: <path d="M -10 6 L 10 -6" fill="none" stroke={color} />,
    arrow: <path d="M -10 6 L 10 -6 M 3 -6 H 10 L 8 1" fill="none" stroke={color} />,
    triangle: <path d="M 0 -8 L 10 7 H -10 Z" />,
  };
  return <g fill={fill} stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {geometry[kind]}
    {maskReveal && <g transform="translate(8 6)" fill={normalizeHex(color) ? contrastTextColor(color) : 'var(--ink-surface)'} stroke={color} strokeWidth="1.05">
      <ellipse rx="6" ry="4.1" stroke="none" />
      <path d="M -4.8 0 Q 0 -5.5 4.8 0 Q 0 5.5 -4.8 0 Z" fill="none" />
      <circle r="1.15" fill={color} stroke="none" />
    </g>}
  </g>;
}

const shapeKinds = Object.keys(shapeLabels) as ShapeToolKind[];
const fillModes = [['stroke', '仅描边'], ['fill', '仅实心'], ['both', '描边+实心']] as const;

function ToolColor({ label, color, onChange }: { label: string; color: string; onChange(color: string): void }) {
  const hex = normalizeHex(color) ?? '#202124';
  return <label className="rpw-tool-color">
    <span>{label}</span>
    <span className="rpw-tool-readout font-mono-tabular">{hex}</span>
    <span className="rpw-tool-color-well" style={{ backgroundColor: hex }}>
      <input className="rpw-tool-color-input" type="color" aria-label={label} value={hex}
        onChange={(event) => onChange(event.currentTarget.value.toUpperCase())} />
    </span>
  </label>;
}

function ToolRange({ label, min, max, step, value, readout, onChange }: {
  label: string; min: number; max: number; step: number; value: number; readout: string; onChange(value: number): void;
}) {
  return <label className="rpw-tool-range">
    <span>{label}</span><span className="rpw-tool-readout font-mono-tabular">{readout}</span>
    <LiquidSlider className="rpw-tool-range-slider" ariaLabel={label} min={min} max={max} step={step} value={value}
      onChange={onChange} />
  </label>;
}

export function WheelToolParameters({ tool, onDone, hideHeader = false }: {
  tool: 'shape' | 'laser'; onDone(): void; hideHeader?: boolean;
}) {
  const shape = useInkStore((state) => state.shapeConfig);
  const laser = useInkStore((state) => state.laserConfig);
  const { setShapeConfig, setLaserConfig } = useInkStore.getState();
  const canMask = shape.shapeKind !== 'line' && shape.shapeKind !== 'arrow';
  const title = tool === 'shape' ? '图形 / 遮挡胶带' : '激光笔';
  return <div className="rpw-tool-params">
    {!hideHeader && <div className="rpw-tool-header">
      <span className="font-semibold text-[var(--ink-text-primary)]">{title}</span>
      <button type="button" onClick={onDone} className="rpw-done-pill">完成</button>
    </div>}
    <div className="rpw-param-card">
      {tool === 'shape' ? <>
        <div className="rpw-tool-section-label">图形类型</div>
        <div className="rpw-shape-options" role="group" aria-label="图形类型">
          {shapeKinds.map((kind) => <button key={kind} type="button" aria-pressed={shape.shapeKind === kind}
            className="rpw-shape-tile"
            onClick={() => setShapeConfig({ shapeKind: kind, maskReveal: kind !== 'line' && kind !== 'arrow' && shape.maskReveal })}>
            <svg viewBox="-14 -11 28 22" aria-hidden="true"><ShapeGlyph kind={kind} /></svg>
            {shapeLabels[kind]}
          </button>)}
        </div>
        <div className="rpw-tool-control-row">
          <span className="rpw-tool-section-label">图形样式</span>
          <LiquidSegmented<ShapeFillMode> options={fillModes.map(([value, label]) => ({ value, label }))}
            value={shape.fillMode} onChange={(fillMode) => setShapeConfig({ fillMode })}
            compact stretch ariaLabel="图形样式" className="rpw-liquid-segmented" />
        </div>
        {canMask && <button type="button" role="switch" aria-checked={Boolean(shape.maskReveal)} className="rpw-mask-switch"
          onClick={() => setShapeConfig({ maskReveal: !shape.maskReveal, fillMode: !shape.maskReveal && shape.fillMode === 'stroke' ? 'fill' : shape.fillMode })}>
          刷题遮挡（点击揭晓）<span aria-hidden="true" />
        </button>}
        <ToolRange label="线宽" min={0.5} max={20} step={0.1} value={shape.strokeWidth} readout={`${shape.strokeWidth.toFixed(1)} pt`}
          onChange={(strokeWidth) => setShapeConfig({ strokeWidth })} />
        <ToolRange label="不透明度" min={0} max={1} step={0.01} value={shape.opacity} readout={`${Math.round(shape.opacity * 100)}%`}
          onChange={(opacity) => setShapeConfig({ opacity })} />
        <ToolColor label="描边颜色" color={shape.color} onChange={(color) => setShapeConfig({ color })} />
        {(shape.fillMode !== 'stroke' || shape.maskReveal) && <ToolColor label="填充颜色" color={shape.fillColor ?? shape.color}
          onChange={(fillColor) => setShapeConfig({ fillColor })} />}
      </> : <>
        <ToolRange label="激光尺寸" min={0.5} max={20} step={0.1} value={laser.size} readout={`${laser.size.toFixed(1)} pt`}
          onChange={(size) => setLaserConfig({ size })} />
        <ToolColor label="激光颜色" color={laser.color} onChange={(color) => setLaserConfig({ color })} />
      </>}
    </div>
  </div>;
}

// ── Slot operations (shared by both pen box styles) ─────────────────────────
export function penSlotsOf(slots: readonly BrushPreset[]): BrushPreset[] {
  return slots.filter((slot) => slot.kind !== 'eraser');
}

export function reorderPenSlot(from: number, to: number): void {
  const state = useInkStore.getState();
  const pens = penSlotsOf(state.brushSlots);
  if (from === to || to < 0 || to >= pens.length || from < 0 || from >= pens.length) return;
  const [moved] = pens.splice(from, 1);
  pens.splice(to, 0, moved);
  state.setBrushSlots([...pens, ...state.brushSlots.filter((slot) => slot.kind === 'eraser')]);
}

export function addPenSlot(source?: BrushPreset): void {
  const state = useInkStore.getState();
  const pens = penSlotsOf(state.brushSlots);
  const base = source ?? (isPen(state.activeTool) && state.activeBrushPreset.kind !== 'eraser' ? state.activeBrushPreset : pens[0] ?? state.activeBrushPreset);
  const copy = { ...base, id: crypto.randomUUID(), name: `${brushLabels[base.kind as PenKind] ?? base.name} ${pens.length + 1}` };
  const at = state.brushSlots.findIndex((slot) => slot.id === base.id);
  const next = [...state.brushSlots];
  next.splice(at < 0 ? next.length : at + 1, 0, copy);
  state.setBrushSlots(next);
  state.setActiveBrushPreset(copy);
}

export function removePenSlot(slot: BrushPreset): void {
  const state = useInkStore.getState();
  const pens = penSlotsOf(state.brushSlots);
  if (pens.length <= 1) return;
  const index = pens.findIndex((item) => item.id === slot.id);
  state.setBrushSlots(state.brushSlots.filter((item) => item.id !== slot.id));
  const fallback = pens[index + 1] ?? pens[index - 1];
  if (fallback) state.setActiveBrushPreset(fallback.id);
}

export function switchPenKind(preset: BrushPreset, kind: PenKind): void {
  const patch: Partial<BrushPreset> = { kind };
  if (kind === 'highlighter' && preset.kind !== 'highlighter') Object.assign(patch, { size: 18, opacity: 0.35 });
  else if (kind !== 'highlighter' && preset.kind === 'highlighter') Object.assign(patch, { size: 3, opacity: kind === 'pencil' ? 0.8 : 1 });
  if (kind === 'engineering' && !preset.engineeringSubMode) patch.engineeringSubMode = 'dashed';
  useInkStore.getState().updateBrushSlot(preset.id, patch);
}

// ── Small building blocks ───────────────────────────────────────────────────
export function MiniButton({ label, onClick, disabled, danger, children }: {
  label: string; onClick(): void; disabled?: boolean; danger?: boolean; children: React.ReactNode;
}) {
  return <button type="button" disabled={disabled} onClick={onClick} title={label} aria-label={label}
    className={`flex h-6 w-6 items-center justify-center rounded-[6px] text-[var(--ink-text-secondary)] disabled:opacity-30 ${danger
      ? 'hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400' : 'hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]'}`}>
    {children}
  </button>;
}

export function Segmented<T extends string>({ items, current, pick, cols, label }: {
  items: readonly (readonly [T, string])[]; current: T | null; pick(value: T): void; cols: string; label: string;
}) {
  return <LiquidSegmented options={items.map(([value, text]) => ({ value, label: text }))}
    value={current ?? items[0][0]} onChange={pick} compact stretch ariaLabel={label}
    className={`rpw-liquid-segmented ${cols.replace('grid-cols-', 'cols-')}`} />;
}

const attributeLabels: Record<ScrubAttribute, string> = { size: '笔画粗细', opacity: '不透明度', smoothing: '平滑度' };
const mixedKeys = { size: 'mixedSize', opacity: 'mixedOpacity', smoothing: 'mixedSmoothing' } as const;

export function formatAttribute(attribute: ScrubAttribute, value: number, kind: BrushKind | null, unit = true): string {
  if (attribute === 'size') return `${formatSize(value, kind)}${unit ? (kind === 'eraser' ? ' px' : ' pt') : ''}`;
  return `${Math.round(value * 100)}%`;
}

/**
 * Range slider bound to one brush attribute. Dragging previews live (a draft on the selection, or the active
 * brush itself) and releasing commits once, so a selection edit is a single undo entry.
 */
export function AttributeSlider({ attribute, controller, label = attributeLabels[attribute], autoFocus = false }: {
  attribute: ScrubAttribute; controller: PenBoxController; label?: string; autoFocus?: boolean;
}) {
  const { display } = controller;
  const kind = display.mixedKind ? null : display.kind;
  const range = attributeRange(attribute, kind);
  const value = display[attribute];
  const mixed = display[mixedKeys[attribute]];
  return <label className="block">
    <div className="mb-1 flex justify-between text-[11px]">
      <span className="text-[var(--ink-text-secondary)]">{label}</span>
      <span className="font-mono-tabular text-[var(--ink-text-muted)]">{mixed ? '混合' : formatAttribute(attribute, value, kind)}</span>
    </div>
    <LiquidSlider ariaLabel={label} min={range.min} max={range.max} step={range.step} value={value} className="rpw-attribute-slider"
      forceDropletOpen={autoFocus}
      onChange={(next) => controller.scrub(attribute, clampAttribute(attribute, kind, next))}
      onCommit={(next) => controller.commitScrub(attribute, clampAttribute(attribute, kind, next))} />
  </label>;
}

export function InkColorRow({ controller }: { controller: PenBoxController }) {
  const recentColors = useInkStore((s) => s.recentColors);
  const { display } = controller;
  const hex = normalizeHex(display.color) ?? display.color;
  return <div className="ink-color-row" data-ink-color-row="">
    <div className="flex items-center gap-2">
      <span className={`ink-color-row-orb${display.mixedColor ? ' is-mixed' : ''}`} aria-hidden="true"
        style={display.mixedColor ? undefined : { background: hex }} />
      <span className="min-w-0 flex-1 leading-tight">
        <span className="block text-[11px] text-[var(--ink-text-secondary)]">墨水颜色</span>
        <span className="font-mono-tabular block truncate text-[10.5px] text-[var(--ink-text-muted)] uppercase">
          {display.mixedColor ? '混合颜色' : hex}
        </span>
      </span>
      <button type="button" className={`ink-color-row-trigger${controller.colorOpen ? ' is-open' : ''}`} aria-expanded={controller.colorOpen}
        aria-label="打开调色板" aria-haspopup="dialog" title="调色板" onClick={() => controller.openColor(!controller.colorOpen)}>
        <Palette className="h-3.5 w-3.5" />调色板
      </button>
    </div>
    <div className="mt-2 flex items-center gap-1.5" role="group" aria-label="最近使用颜色">
      {recentColors.slice(0, 6).map((color) => {
        const selected = !display.mixedColor && sameHex(color, hex);
        return <button key={color} type="button" aria-label={`墨水颜色 ${color}`} aria-pressed={selected} title={color}
          onClick={() => controller.applyColor(color)}
          className={`h-5 w-5 rounded-full border transition-transform ${selected
            ? 'scale-110 ring-2 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--ink-surface)]' : 'border-black/15 hover:scale-105 dark:border-white/20'}`}
          style={{ backgroundColor: color }} />;
      })}
    </div>
  </div>;
}

export function NeonSwatches({ controller }: { controller: PenBoxController }) {
  return <div className="rpw-neon-colors" role="group" aria-label="霓虹色">
    {neonSwatches.map((color) => <button key={color} type="button" aria-label={`霓虹色 ${color}`} title={color}
      aria-pressed={!controller.display.mixedColor && sameHex(color, controller.display.color)}
      onClick={() => controller.applyColor(color)} style={{ backgroundColor: color }}
      className="rpw-neon-swatch rounded-full border border-[var(--ink-border)] transition-transform hover:scale-110" />)}
  </div>;
}

function PressureCurve({ pressureGamma }: { pressureGamma?: number }) {
  const globalGamma = useInkStore((s) => s.stylusSettings.pressureGamma);
  const gamma = pressureGamma ?? globalGamma;
  const curve = useMemo(() => Array.from({ length: 21 }, (_, index) => {
    const input = index / 20;
    return `${index ? 'L' : 'M'} ${(8 + input * 248).toFixed(1)} ${(48 - applyPressureCurve(input, gamma) * 40).toFixed(1)}`;
  }).join(' '), [gamma]);
  const set = useInkStore.getState().setActivePressureGamma;
  const gradientId = `rpw-pressure-gradient-${useId().replace(/:/g, '')}`;
  const isPreset = pressurePresets.some(([, value]) => gamma === value);
  const options = pressurePresets.map(([label, value]) => ({ value, label }));
  return <div className="rpw-pressure-control">
    <div className="rpw-pressure-heading">
      <div className="rpw-pressure-heading-label">
        <span className="rpw-pressure-label">压感曲线</span>
        <span className="rpw-pressure-gamma font-mono-tabular">γ {gamma.toFixed(2)}</span>
      </div>
      <LiquidSegmented options={options} value={gamma} onChange={set} compact
        ariaLabel="压感预设" className={`rpw-pressure-segmented${isPreset ? '' : ' is-custom-value'}`} />
    </div>
    <svg viewBox="0 0 264 56" className="rpw-pressure-svg" aria-hidden="true">
      <defs><linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
        <stop offset="0%" stopColor="var(--rpw-accent-ink, var(--accent))" stopOpacity="0.22" />
        <stop offset="100%" stopColor="var(--rpw-accent-ink, var(--accent))" stopOpacity="0" />
      </linearGradient></defs>
      <path d="M8 48 H256 M8 8 V48" stroke="var(--ink-hairline-strong)" strokeWidth="0.85" fill="none" />
      <path d="M8 28 H256 M132 8 V48" stroke="var(--ink-hairline)" strokeWidth="0.7" fill="none" />
      <path d="M8 48 L256 8" stroke="var(--ink-text-muted)" strokeWidth="0.85" strokeDasharray="3 3" fill="none" opacity="0.45" />
      <path d={`${curve} L256 48 L8 48 Z`} fill={`url(#${gradientId})`} />
      <path d={curve} stroke="var(--rpw-accent-ink, var(--accent))" strokeWidth="2" fill="none" strokeLinecap="round" />
      <circle cx="8" cy="48" r="2.2" fill="var(--rpw-accent-ink, var(--accent))" />
      <circle cx="256" cy="8" r="2.2" fill="var(--rpw-accent-ink, var(--accent))" />
      <circle cx="132" cy={48 - applyPressureCurve(0.5, gamma) * 40} r="1.7" fill="var(--rpw-accent-ink, var(--accent))" opacity="0.78" />
    </svg>
    <LiquidSlider ariaLabel="压感曲线" min={0.3} max={2.2} step={0.05} value={gamma} ticks={[0.7, 1, 1.5]}
      onChange={set} className="rpw-pressure-slider" />
  </div>;
}

export function SelectionBadge({ count, className = '', style, concise = false }: {
  count: number; className?: string; style?: React.CSSProperties; concise?: boolean;
}) {
  return <div className={`ink-selection-badge ${className}`} style={style} role="status" data-ink-pen-ui="selection-badge">
    <span className="ink-selection-badge-dot" aria-hidden="true" />
    {concise ? <span>已选 <span className="font-mono-tabular">{count}</span> 笔</span>
      : <>正在编辑选区{count > 0 && <span className="font-mono-tabular"> · {count}</span>}</>}
  </div>;
}

/**
 * Body of the brush / eraser / selection settings card. `showAttributes` adds the size / opacity / smoothing
 * sliders and ink color row (the capsule needs them; the radial wheel edits them from its hub).
 */
export function BrushDetailPanel({ controller, showAttributes, hideBrushKind = false, hideHeader = false, insetCard = false, onDone }: {
  controller: PenBoxController; showAttributes: boolean; hideBrushKind?: boolean; hideHeader?: boolean; insetCard?: boolean; onDone(): void;
}) {
  const preset = useInkStore((s) => s.activeBrushPreset);
  const slots = useInkStore((s) => s.brushSlots);
  const wheelIndex = useInkStore((s) => s.activeWheelSlotIndex);
  const state = useInkStore.getState();
  const penSlots = penSlotsOf(slots);
  const activeIndex = wheelIndex >= 0 ? wheelIndex : penSlots.findIndex((slot) => slot.id === preset.id);
  const slotCount = wheelIndex >= 0 ? state.wheelSlots?.length ?? 0 : penSlots.length;
  const move = (from: number, to: number) => {
    if (wheelIndex >= 0) {
      state.moveWheelSlot(from, to);
      onDone();
    } else reorderPenSlot(from, to);
  };
  const done = <button type="button" onClick={onDone} className="rpw-done-pill">完成</button>;
  const withCard = (content: React.ReactNode) => insetCard ? <div className="rpw-param-card">{content}</div> : content;

  if (controller.isEditingSelection) {
    const { display } = controller;
    return withCard(<>
      <div className="mb-3 flex items-center justify-between gap-2">
        <SelectionBadge count={controller.selectionCount} className="is-inline" />
        {done}
      </div>
      <div className="space-y-3">
        {!display.mixedKind && display.kind !== 'eraser' && <p className="m-0 text-[10.5px] text-[var(--ink-text-muted)]">
          笔型：{brushLabels[display.kind as PenKind]} · 点击笔槽可整套替换</p>}
        <AttributeSlider attribute="size" controller={controller} />
        <div className="grid grid-cols-2 gap-3">
          <AttributeSlider attribute="opacity" controller={controller} />
          <AttributeSlider attribute="smoothing" controller={controller} />
        </div>
        <InkColorRow controller={controller} />
        <p className="m-0 text-[10.5px] leading-snug text-[var(--ink-text-muted)]">单项调整只改变该属性；每次松手记录一步撤销 (Ctrl+Z)。</p>
      </div>
    </>);
  }

  if (preset.kind === 'eraser') {
    return withCard(<>
      {!hideHeader && <div className="rpw-slot-header rpw-standalone-header">
        <div className="rpw-slot-header-identity"><span className="rpw-slot-title">橡皮擦</span></div>
        <div className="rpw-slot-header-actions">
          <span className="rpw-slot-stepper" aria-label="移动槽位">
            <button type="button" aria-label="前移" disabled={activeIndex <= 0} onClick={() => move(activeIndex, activeIndex - 1)}><ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" /></button>
            <span aria-hidden="true" />
            <button type="button" aria-label="后移" disabled={activeIndex < 0 || activeIndex >= slotCount - 1} onClick={() => move(activeIndex, activeIndex + 1)}><ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></button>
          </span>
          {done}
        </div>
      </div>}
      <div className="space-y-3">
        <div>
          <div className="mb-1 text-[11px] text-[var(--ink-text-secondary)]">擦除模式</div>
          <Segmented<EraserMode> label="擦除模式" items={[['stroke', '整笔擦除'], ['partial', '局部擦除']]} current={preset.eraserMode ?? 'partial'}
            pick={(mode) => state.setEraserMode(mode)} cols="grid-cols-2" />
        </div>
        <AttributeSlider attribute="size" controller={controller} label="擦除半径" />
        {!insetCard && <p className="m-0 text-[10.5px] leading-snug text-[var(--ink-text-muted)]">再次点击当前笔位可打开 / 关闭此面板。</p>}
      </div>
    </>);
  }

  return withCard(<>
    {!hideHeader && <div className="rpw-slot-header rpw-standalone-header">
      <div className="rpw-slot-header-identity">
        <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15 dark:border-white/20" style={{ backgroundColor: preset.color }} />
        <input aria-label="画笔名称" value={localizeBrushName(preset.name, preset.kind)} onChange={(e) => state.updateBrushSlot(preset.id, { name: e.target.value })}
          className="rpw-slot-title-input" />
        <span className="font-mono-tabular shrink-0 text-[10.5px] text-[var(--ink-text-muted)]">#{activeIndex + 1}</span>
      </div>
      <div className="rpw-slot-header-actions">
        <span className="rpw-slot-stepper" aria-label="移动槽位">
          <button type="button" aria-label="前移" disabled={activeIndex <= 0} onClick={() => move(activeIndex, activeIndex - 1)}><ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" /></button>
          <span aria-hidden="true" />
          <button type="button" aria-label="后移" disabled={activeIndex < 0 || activeIndex >= slotCount - 1} onClick={() => move(activeIndex, activeIndex + 1)}><ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></button>
        </span>
        {wheelIndex < 0 && <>
          <MiniButton label="复制画笔槽" onClick={() => addPenSlot(preset)}><Copy className="h-3.5 w-3.5" /></MiniButton>
          <MiniButton label="删除画笔槽" danger disabled={penSlots.length <= 1} onClick={() => removePenSlot(preset)}><Trash2 className="h-3.5 w-3.5" /></MiniButton>
        </>}
        {done}
      </div>
    </div>}
    <div className="space-y-3">
      {!hideBrushKind && <div>
        <div className="mb-1 text-[11px] text-[var(--ink-text-secondary)]">笔型</div>
        <Segmented<PenKind> label="笔型" items={penKinds.map((kind) => [kind, brushShort[kind]] as const)} current={preset.kind as PenKind}
          pick={(kind) => switchPenKind(preset, kind)} cols="grid-cols-6" />
      </div>}
      {preset.kind === 'engineering' && <div>
        <div className="mb-1 text-[11px] text-[var(--ink-text-secondary)]">线型</div>
        <Segmented<EngineeringSubMode> label="线型" items={engineeringModes} current={preset.engineeringSubMode ?? 'dashed'}
          pick={(mode) => state.setEngineeringSubMode(mode)} cols="grid-cols-3" />
      </div>}
      {showAttributes && <>
        <AttributeSlider attribute="size" controller={controller} />
        <div className="grid grid-cols-2 gap-3">
          <AttributeSlider attribute="opacity" controller={controller} />
          <AttributeSlider attribute="smoothing" controller={controller} />
        </div>
        <InkColorRow controller={controller} />
      </>}
      {preset.kind === 'neon' && <div>
        <div className="mb-1 text-[11px] text-[var(--ink-text-secondary)]">霓虹色</div>
        <NeonSwatches controller={controller} />
      </div>}
      {(preset.kind === 'engineering' || preset.kind === 'neon') && <div className="rpw-param-divider" aria-hidden="true" />}
      <PressureCurve pressureGamma={preset.pressureGamma} />
      {!insetCard && <p className="m-0 text-[10.5px] leading-snug text-[var(--ink-text-muted)]">再次点击当前笔位可打开 / 关闭此面板。</p>}
    </div>
  </>);
}

/** Top edge (px) below which floating pen panels may be placed. */
export function topSafeEdge(): number {
  return (document.querySelector('.ink-top-bar')?.getBoundingClientRect().bottom ?? 0) + 8;
}

export const PANEL_GAP = 12;

/** Places a `w`×`h` panel beside `rect` on whichever side has room (right preferred), clamped to the viewport. */
export function placeBeside(rect: DOMRect, w: number, h: number): { left: number; top: number } {
  const spaceRight = window.innerWidth - rect.right;
  const spaceLeft = rect.left;
  let left = spaceRight >= w + PANEL_GAP * 2 || spaceRight >= spaceLeft ? rect.right + PANEL_GAP : rect.left - w - PANEL_GAP;
  let top = rect.top + rect.height / 2 - h / 2;
  left = Math.max(PANEL_GAP, Math.min(window.innerWidth - w - PANEL_GAP, left));
  top = Math.max(topSafeEdge(), Math.min(window.innerHeight - h - PANEL_GAP, top));
  return { left, top };
}

/**
 * A `position: fixed` pen panel portaled to `<body>` (so transformed docks never offset it). `place` receives the
 * panel's rendered size and returns viewport coordinates; it re-runs on resize, on content resize and whenever
 * `placeKey` changes.
 */
export function FloatingPanel({ place, placeKey, className = '', children, ...rest }: {
  place(width: number, height: number): { left: number; top: number };
  placeKey: string;
  className?: string;
  children: React.ReactNode;
} & Omit<React.HTMLAttributes<HTMLElement>, 'children' | 'className'> & Record<`data-${string}`, string | undefined>) {
  const darkTone = useDarkPenSurface();
  const ref = useRef<HTMLElement>(null);
  const placeRef = useRef(place);
  placeRef.current = place;
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const next = placeRef.current(element.offsetWidth, element.offsetHeight);
      setPos((current) => current && Math.abs(current.left - next.left) < 0.5 && Math.abs(current.top - next.top) < 0.5 ? current : next);
    };
    update();
    window.addEventListener('resize', update);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(element);
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [placeKey]);
  return createPortal(<LiquidSurface as="section" ref={ref} {...rest} tier="surface" bucket="lg-refract-card" darkTone={darkTone}
    className={`ink-pen-panel fixed z-[55] overflow-y-auto rounded-[20px] text-[var(--ink-text-primary)] ${className}`}
    style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? undefined : 'hidden', boxShadow: 'var(--ink-shadow-lg)' }}>
    {children}
  </LiquidSurface>, document.body);
}
