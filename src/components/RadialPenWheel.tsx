import type * as React from 'react';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Feather, LayoutGrid, PanelBottom, Pencil, Plus, RotateCcw, Trash2, Undo2, type LucideIcon } from 'lucide-react';
import { useCanvasInteraction } from '../canvas/canvasInteraction';
import { normalizeWheelDelta } from '../canvas/wheelRouter';
import { normalizeUiScale, selectCanRedo, selectCanUndo, useInkStore } from '../store/useInkStore';
import { DEFAULT_LASER_CONFIG, DEFAULT_SHAPE_CONFIG, DEFAULT_WHEEL_SLOTS, defaultBrushes, type WheelSlotInput } from '../store/toolSets';
import { resolveMathAutoMode } from '../store/libraryState';
import type { BrushPreset, CanvasTargetId, LaserToolConfig, ShapeToolConfig, ToolSet, WheelSlotConfig, WheelToolKind, MathAutoMode } from '../types/ink';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { enterWritingLock, exitWritingLock } from '../ui/glass/glassEngine';
import { CanvasEyedropper } from './CanvasEyedropper';
import { OrbitalToolGlyph } from './OrbitalToolGlyph';
import {
  PRISM_ANGLE_MAX, PRISM_ANGLE_MIN, PRISM_STOPS, buildInkLensGradient, normalizeHex, prismAngleForColor,
  prismColorAtAngle, relativeLuminance, resolveQuickInks, rgbToHex, sameHex, visibleInkOnDark,
} from './colorWheelPalette';
import {
  BrushDetailPanel, FloatingPanel, SelectionBadge, ShapeGlyph, WheelSlotHeader, WheelToolParameters,
  brushLabels, localizeBrushName, penKinds, placeBeside, shapeLabels, useDarkPenSurface, type PenKind,
} from './penBoxShared';
import { progressToValue, valueToProgress } from './penSliderScale';
import {
  attributeRange, clampAttribute, formatSize, useOutsideDismiss, usePenBoxController, useRadialWheelInput,
  type PenBoxController, type ScrubAttribute,
} from './usePenBoxController';
import './radialWheel.css';

export type WheelItem =
  | { type: 'brush'; slotId: string; preset: BrushPreset }
  | { type: 'shape'; slotId: string; shapeConfig: ShapeToolConfig }
  | { type: 'tool'; slotId: string; tool: WheelToolKind; label: string; laserConfig?: LaserToolConfig };

export const toolLabels: Record<WheelToolKind, string> = {
  'eraser': '橡皮擦',
  'select-lasso': '自由套索',
  'select-rect': '矩形框选',
  'clip': 'PDF 摘录',
  'pan': '抓手平移',
  'note': 'Markdown 笔记',
  'laser': '激光笔',
};

/** Resolve wheel items from universal wheel slots and brush presets. */
export function composeWheelItems(slots: readonly WheelSlotConfig[], brushSlots: readonly BrushPreset[]): WheelItem[] {
  const config = slots.length > 0 && slots.length <= 8 ? slots : DEFAULT_WHEEL_SLOTS;
  return config.map((slot) => {
    if (slot.kind === 'brush') {
      const preset = slot.preset ?? brushSlots.find((b) => b.id === slot.brushId) ?? brushSlots[0] ?? defaultBrushes[0];
      return { type: 'brush', slotId: slot.slotId, preset };
    }
    if (slot.kind === 'shape') return { type: 'shape', slotId: slot.slotId, shapeConfig: slot.shapeConfig };
    return { type: 'tool', slotId: slot.slotId, tool: slot.tool, label: toolLabels[slot.tool], laserConfig: slot.laserConfig };
  });
}

function itemKey(item: WheelItem, index: number): string {
  if (item.type === 'brush') return `brush-${item.preset.id}`;
  return item.type === 'shape' ? `shape-${index}` : `tool-${item.tool}-${index}`;
}

export const toolTips: Partial<Record<WheelToolKind, string>> = {
  'select-lasso': '自由圈选笔画，选中后可整体移动、缩放或统一改色',
  'select-rect': '拖出矩形框选笔画，选中后可整体移动、缩放或统一改色',
  'clip': '在 PDF 页面框选区域摘录到伴生笔记区',
  'pan': '拖动平移画布，双指捏合缩放',
  'note': '在画布上点击放置 Markdown 笔记卡片',
};

type SlotCategory = 'brushes' | 'tools';
const slotBrushKinds = penKinds as readonly PenKind[];
const slotToolKinds: Array<WheelToolKind | 'shape'> = ['eraser', 'select-lasso', 'select-rect', 'clip', 'pan', 'note', 'laser', 'shape'];

function previewBrush(item: WheelItem, kind: PenKind): WheelItem {
  const slotPreset = item.type === 'brush' ? item.preset : undefined;
  const storedPreset = useInkStore.getState().brushSlots.find((preset) => preset.kind === kind)
    ?? defaultBrushes.find((preset) => preset.kind === kind);
  const preset = slotPreset?.kind === kind ? slotPreset : storedPreset;
  if (!preset) return item;
  const color = slotPreset && kind !== 'highlighter' && kind !== 'neon' ? slotPreset.color : preset.color;
  return { type: 'brush', slotId: `preview-${kind}`, preset: { ...preset, color } };
}

function previewTool(tool: WheelToolKind | 'shape'): WheelItem {
  if (tool === 'shape') return { type: 'shape', slotId: 'preview-shape', shapeConfig: { ...DEFAULT_SHAPE_CONFIG } };
  return { type: 'tool', slotId: `preview-${tool}`, tool, label: toolLabels[tool] };
}

function headerIcon(item: WheelItem, darkSurface: boolean): React.ReactNode {
  return <svg viewBox="-16 -14 32 28" width="22" height="22" aria-hidden="true">
    <BrushStrokeGlyph item={item} darkSurface={darkSurface} />
  </svg>;
}

export function WheelSlotPicker({ item, index, clipAvailable }: { item: WheelItem; index: number; clipAvailable: boolean }) {
  const [category, setCategory] = useState<SlotCategory>(item.type === 'brush' ? 'brushes' : 'tools');
  const darkSurface = useDarkPenSurface();
  useEffect(() => {
    setCategory(item.type === 'brush' ? 'brushes' : 'tools');
  }, [index, item.type]);

  const choose = (slot: WheelSlotInput) => {
    const state = useInkStore.getState();
    state.setWheelSlot(index, slot);
    if (useInkStore.getState().activeWheelSlotIndex !== index && (slot.kind !== 'tool' || slot.tool !== 'clip' || clipAvailable)) {
      state.activateWheelSlot(index);
    }
  };
  const brushTile = (kind: PenKind) => {
    const selected = item.type === 'brush' && item.preset.kind === kind;
    const preview = previewBrush(item, kind);
    const ink = preview.type === 'brush' ? preview.preset.color : undefined;
    return <button key={kind} type="button" aria-pressed={selected} className="rpw-slot-tile rpw-slot-tile-brush"
      onClick={() => {
        const state = useInkStore.getState();
        const preset = (item.type === 'brush' && item.preset.kind === kind ? item.preset : undefined)
          ?? state.brushSlots.find((brush) => brush.kind === kind) ?? defaultBrushes.find((brush) => brush.kind === kind);
        if (preset) choose({ kind: 'brush', brushId: preset.id, preset });
      }}>
      <svg viewBox="-17 -12 34 24" width="34" height="22" aria-hidden="true">
        {kind === 'neon' && ink && <path d="M -12 7 Q -1 -4 11 -6" fill="none" stroke={ink} strokeWidth="4" strokeLinecap="round" opacity=".25" filter="blur(1px)" />}
        <BrushStrokeGlyph item={preview} darkSurface={darkSurface} />
      </svg>
      <span>{brushLabels[kind]}</span>
    </button>;
  };
  const toolTile = (tool: WheelToolKind | 'shape') => {
    const selected = tool === 'shape' ? item.type === 'shape'
      : item.type === 'tool' ? item.tool === tool : item.type === 'brush' && tool === 'eraser' && item.preset.kind === 'eraser';
    const preview = previewTool(tool);
    const label = tool === 'shape' ? '图形/胶带' : tool === 'eraser' ? '橡皮擦'
      : tool === 'select-lasso' ? '套索' : tool === 'select-rect' ? '框选'
        : tool === 'clip' ? 'PDF 摘录' : tool === 'pan' ? '平移' : tool === 'note' ? '笔记' : '激光笔';
    const accessibleLabel = tool === 'shape' ? '图形 / 遮挡胶带' : label;
    return <button key={tool} type="button" aria-label={accessibleLabel} title={tool === 'shape' ? accessibleLabel : undefined}
      aria-pressed={selected} className="rpw-slot-tile rpw-slot-tile-tool"
      onClick={() => tool === 'shape'
        ? choose({ kind: 'shape', shapeConfig: { ...DEFAULT_SHAPE_CONFIG } })
        : choose({ kind: 'tool', tool })}>
      <svg viewBox="-16 -13 32 26" width="26" height="22" aria-hidden="true">
        <BrushStrokeGlyph item={preview} displayColor={selected ? 'var(--rpw-accent-ink, var(--accent))' : undefined} darkSurface={darkSurface} />
      </svg>
      <span>{label}</span>
    </button>;
  };
  return <section className="rpw-slot-config" aria-label="更换槽位功能">
    <LiquidSegmented<SlotCategory> ariaLabel="功能分类" compact stretch className="rpw-category-tabs"
      options={[{ value: 'brushes', label: '画笔' }, { value: 'tools', label: '工具' }]}
      value={category} onChange={setCategory} />
    {category === 'brushes'
      ? <div className="rpw-tile-grid rpw-tile-grid-brushes" role="group" aria-label="画笔">{slotBrushKinds.map(brushTile)}</div>
      : <div className="rpw-tile-grid rpw-tile-grid-tools" role="group" aria-label="工具">{slotToolKinds.map(toolTile)}</div>}
  </section>;
}

function itemColor(item: WheelItem): string | undefined {
  if (item.type === 'brush') return item.preset.kind === 'eraser' ? undefined : item.preset.color;
  if (item.type === 'shape') {
    const { color, fillColor, fillMode, maskReveal } = item.shapeConfig;
    return fillMode === 'fill' || maskReveal ? fillColor ?? color : color;
  }
  return item.tool === 'laser' ? (item.laserConfig ?? DEFAULT_LASER_CONFIG).color : undefined;
}

/** Deepens pale inks to slate-range tones for display on light glass. */
export function legibleInkOnLight(color: string): string {
  const hex = normalizeHex(color);
  if (!hex || relativeLuminance(hex) <= 0.62) return color;
  const channel = (offset: number, ceiling: number) => (parseInt(hex.slice(offset, offset + 2), 16) / 255) * ceiling;
  return rgbToHex(channel(1, 112), channel(3, 117), channel(5, 130));
}

// ── Stroke glyphs ────────────────────────────────────────────────────────────
const fmt = (value: number) => Math.round(value * 100) / 100;
const pencilGrain = Array.from({ length: 16 }, (_, i) => {
  const t = i / 15;
  const x = -12 + t * 24;
  const y = 4 - t * 8 + Math.sin(t * Math.PI * 2) * 2.4;
  const jitter = ((i * 7) % 5) / 5 - 0.4;
  return { x: fmt(x + jitter * 0.8), y: fmt(y + (i % 2 ? 1.5 : -1.4) + jitter), r: i % 3 ? 0.42 : 0.55 };
});

/**
 * Miniature vector preview of a brush or tool, drawn in a ~28×18 box around the origin.
 * `displayColor` overrides the pen ink for display only (e.g. a lifted tone on dark wedges).
 */
export function BrushStrokeGlyph({ item, displayColor, darkSurface = false }: {
  item: WheelItem; displayColor?: string; darkSurface?: boolean;
}) {
  const displayInk = darkSurface ? visibleInkOnDark : legibleInkOnLight;
  if (item.type === 'brush') {
    const { kind, engineeringSubMode } = item.preset;
    const color = displayColor ?? displayInk(item.preset.color);
    switch (kind) {
      case 'fountain':
        return <path d="M -13 5 C -6 -9 1 9 13 -6 C 4 7 -6 -3 -13 5 Z" fill={color} />;
      case 'pencil':
        return <g>
          <path d="M -12 4 C -6 -7 4 9 12 -4" stroke={color} strokeWidth="7.2" fill="none" strokeLinecap="round" opacity="0.26" />
          <path d="M -12 4 C -6 -7 4 9 12 -4" stroke={color} strokeWidth="3.6" fill="none" strokeLinecap="round" opacity="0.72" />
          {pencilGrain.map((dot, i) => <circle key={i} cx={dot.x} cy={dot.y} r={dot.r * 1.3} fill={color} opacity="0.55" />)}
        </g>;
      case 'highlighter':
        return <path d="M -14 6 L -9 -5 L 14 -5 L 9 6 Z" fill={color} opacity="0.72" transform="rotate(-10)" />;
      case 'neon':
        return <g stroke={color} fill="none" strokeLinecap="round" strokeLinejoin="round">
          <path d="M -10 4 L 3 -7 L 7 -3 L -6 8 L -12 10 Z" strokeWidth="1.8" />
          <path d="M -9 2 L -4 7 M 8 -7 L 11 -10 M 10 -3 H 14 M 3 -10 V -12" strokeWidth="1.35" />
          <path d="M -3 2 L 2 -2" strokeWidth="2.2" />
        </g>;
      case 'engineering': {
        if (engineeringSubMode === 'arrow') {
          return <g stroke={color} strokeWidth="2.8" fill="none" strokeLinecap="round" strokeLinejoin="round">
            <path d="M -13 6 L 11 -5" />
            <path d="M 4 -6.4 L 11 -5 L 6.6 0.6" />
          </g>;
        }
        const dash = engineeringSubMode === 'dotted' ? '0.01 3.4' : '4 2.6';
        return <path d="M -13 6 L 13 -6" stroke={color} strokeWidth={engineeringSubMode === 'dotted' ? 2.8 : 2.8}
          strokeDasharray={dash} strokeLinecap={engineeringSubMode === 'dotted' ? 'round' : 'butt'} fill="none" />;
      }
      case 'eraser':
        return <g stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
          <g transform="rotate(-35)">
            <rect x="-11" y="-5" width="22" height="10" rx="2.6" />
            <path d="M -3 -5 V 5" />
          </g>
          <path d="M -6 9 H 12" opacity="0.55" />
        </g>;
      default:
        return <path d="M -13 4 C -7 -8 0 10 6 -1 S 11 -6 13 -5" stroke={color} strokeWidth="3.4" fill="none" strokeLinecap="round" />;
    }
  }
  if (item.type === 'shape') {
    const { shapeKind, fillMode, color, fillColor, maskReveal } = item.shapeConfig;
    return <ShapeGlyph kind={shapeKind} fillMode={fillMode} color={displayColor ?? displayInk(color)}
      fillColor={displayColor ?? displayInk(fillColor ?? color)} maskReveal={maskReveal} />;
  }
  const stroke = { stroke: 'currentColor', strokeWidth: 2, fill: 'none', strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  switch (item.tool) {
    case 'laser': {
      const color = displayColor ?? displayInk((item.laserConfig ?? DEFAULT_LASER_CONFIG).color);
      return <g stroke={color} fill="none" strokeLinecap="round">
        <path d="M -13 8 L 6 -4" strokeWidth="6" opacity="0.2" />
        <path d="M -13 8 L 6 -4" strokeWidth="2.4" />
        <path d="M 7 -8 V -5 M 9 -3 H 12 M 10 -6 L 12 -8" strokeWidth="1.4" />
        <circle cx="6" cy="-4" r="2.1" fill={color} stroke="none" />
      </g>;
    }
    case 'eraser':
      return <g {...stroke}>
        <g transform="rotate(-35)">
          <rect x="-11" y="-5" width="22" height="10" rx="2.6" />
          <path d="M -3 -5 V 5" />
        </g>
        <path d="M -6 9 H 12" opacity="0.55" />
      </g>;
    case 'select-lasso':
      return <g {...stroke}>
        <ellipse cx="-2" cy="-2" rx="10" ry="6.2" strokeDasharray="2.6 2" />
        <path d="M 6 2 L 6 10.5 L 8.4 8.2 L 10.4 11.6 L 11.9 10.8 L 10 7.5 L 13.2 7.2 Z" fill="currentColor" strokeWidth={0.8} />
      </g>;
    case 'note':
      return <g {...stroke}>
        <rect x="-10" y="-9" width="20" height="18" rx="3.5" opacity="0.5" />
        <path d="M -5.5 -4.5 H 5.5 M 0 -4.5 V 5.5" strokeWidth={2.2} />
      </g>;
    case 'select-rect':
      return <rect x="-11" y="-7" width="22" height="14" rx="1.5" {...stroke} strokeDasharray="2.6 2" />;
    case 'clip':
      return <g {...stroke}>
        <rect x="-10" y="-8" width="20" height="16" rx="2" strokeDasharray="2.2 1.8" />
        <path d="M -6 -8 V -10 M 0 -8 V -10 M 6 -8 V -10" strokeWidth={1.6} />
      </g>;
    case 'pan':
      return <g {...stroke}>
        <path d="M 0 -9 V 9 M -9 0 H 9" />
        <path d="M -2.5 -6.5 L 0 -9 L 2.5 -6.5 M -2.5 6.5 L 0 9 L 2.5 6.5 M -6.5 -2.5 L -9 0 L -6.5 2.5 M 6.5 -2.5 L 9 0 L 6.5 2.5" />
      </g>;
  }
}

export function itemLabel(item: WheelItem): string {
  if (item.type === 'brush') {
    const kind = item.preset.kind;
    const displayName = localizeBrushName(item.preset.name, kind);
    if (kind === 'eraser') return `${displayName} ${formatSize(item.preset.size, 'eraser')}px`;
    const kindLabel = brushLabels[kind as PenKind] ?? displayName;
    return displayName === kindLabel
      ? `${kindLabel} ${formatSize(item.preset.size, kind)}pt`
      : `${displayName} · ${kindLabel} ${formatSize(item.preset.size, kind)}pt`;
  }
  if (item.type === 'shape') return `${shapeLabels[item.shapeConfig.shapeKind]}${item.shapeConfig.maskReveal ? ' · 遮挡胶带' : ''}`;
  return item.label;
}

export interface RadialPenWheelProps {
  historyTarget?: CanvasTargetId;
  clipAvailable?: boolean;
}

export const ORBITAL_GEOMETRY = {
  primary: 0, history: 76, quick: 156, size: 184, opacity: 159, smoothing: 134,
  tools: 235, lenses: 297, prism: 344, originOffset: 48, dailyStage: 316, expandedStage: 416,
} as const;

const orbit = ORBITAL_GEOMETRY;
const origin = orbit.expandedStage - orbit.originOffset;

export function orbitalPoint(radius: number, angle: number, mirrored = false) {
  const radians = angle * Math.PI / 180;
  return { x: (mirrored ? radius : -radius) * Math.cos(radians), y: -radius * Math.sin(radians) };
}

function position(radius: number, angle: number, mirrored: boolean) {
  const { x, y } = orbitalPoint(radius, angle, mirrored);
  return { left: (mirrored ? orbit.originOffset : origin) + x, top: origin + y };
}

function coordinates(radius: number, angle: number, mirrored: boolean) {
  const { left, top } = position(radius, angle, mirrored);
  return `${left.toFixed(4)} ${top.toFixed(4)}`;
}

export function orbitalArc(radius: number, start: number, end: number, mirrored = false) {
  const sweep = Number((start < end) !== mirrored);
  return `M${coordinates(radius, start, mirrored)} A${radius} ${radius} 0 0 ${sweep} ${coordinates(radius, end, mirrored)}`;
}

export function orbitalRibbon(radius: number, width: number, start: number, end: number, mirrored = false) {
  const cap = width / 2;
  const outer = radius + cap;
  const inner = radius - cap;
  const sweep = mirrored ? 0 : 1;
  return [orbitalArc(outer, start, end, mirrored),
    `A${cap} ${cap} 0 0 ${sweep} ${coordinates(inner, end, mirrored)}`,
    `A${inner} ${inner} 0 0 ${1 - sweep} ${coordinates(inner, start, mirrored)}`,
    `A${cap} ${cap} 0 0 ${sweep} ${coordinates(outer, start, mirrored)} Z`].join(' ');
}

function GlassRibbon({ radius, width, start = 5, end = 85, mirrored }: {
  radius: number; width: number; start?: number; end?: number; mirrored: boolean;
}) {
  const shine = useId();
  const path = orbitalRibbon(radius, width, start, end, mirrored);
  const rim = width < 12 ? 0.8 : 1;
  const shadowCutout = `path(evenodd, "M0 0H${orbit.expandedStage}V${orbit.expandedStage}H0Z ${path}")`;
  return <>
    <div className="orb-layer" style={{ clipPath: shadowCutout }}>
      <svg className="orb-layer orb-shadow" aria-hidden="true">
        <path d={path} fill="var(--orb-shadow)" />
      </svg>
    </div>
    <div className="orb-layer orb-ribbon" style={{ clipPath: `path("${path}")` }} />
    <svg className="orb-layer" aria-hidden="true">
      <defs><linearGradient id={shine} x1={mirrored ? 1 : 0} y1="0" x2={mirrored ? 0 : 1} y2="1">
        <stop stopColor="var(--orb-shine)" /><stop offset=".54" stopColor="var(--orb-side)" />
        <stop offset="1" stopColor="var(--orb-shine)" stopOpacity=".16" />
      </linearGradient></defs>
      <path d={path} stroke="var(--orb-edge)" strokeWidth=".5" />
      <path d={orbitalRibbon(radius, width - rim - .5, start, end, mirrored)} stroke={`url(#${shine})`} strokeWidth={rim} />
    </svg>
  </>;
}

export function orbitalSpectrum(mirrored: boolean) {
  const stops = mirrored ? [...PRISM_STOPS].reverse() : PRISM_STOPS;
  const colors = stops.map(({ hex, angle }) => `${hex} ${mirrored ? 90 - angle : 270 + angle}deg`);
  return `conic-gradient(at ${mirrored ? orbit.originOffset : origin}px ${origin}px in srgb, ${colors.join(', ')})`;
}

function Prism({ mirrored, angle }: { mirrored: boolean; angle: number }) {
  const filament = {
    backgroundImage: orbitalSpectrum(mirrored),
    clipPath: `path("${orbitalRibbon(orbit.prism, 4.5, PRISM_ANGLE_MIN, PRISM_ANGLE_MAX, mirrored)}")`,
  };
  const focus = position(orbit.prism, angle, mirrored);
  const center = `${focus.left}px ${focus.top}px`;
  return <>
    <GlassRibbon radius={orbit.prism} width={10.5} mirrored={mirrored} />
    <div className="orb-layer orb-filament" style={filament} />
    <div className="orb-layer" style={{ clipPath: `circle(6.1px at ${center})` }}>
      <div className="orb-layer" style={{ ...filament, transformOrigin: center, transform: 'scale(2.8)' }} />
    </div>
    <i className="orb-at orb-loupe" style={focus} />
  </>;
}

const labels = { size: '粗细', opacity: '不透明', smoothing: '平滑', hue: '棱镜色相滑轨' };
const attributes = ['size', 'opacity', 'smoothing'] as const;
const mixedKeys = { size: 'mixedSize', opacity: 'mixedOpacity', smoothing: 'mixedSmoothing' } as const;

function sizeText({ display }: PenBoxController) {
  return display.mixedSize ? '—' : `${formatSize(display.size, display.kind)} ${display.kind === 'eraser' ? 'px' : 'pt'}`;
}

function OrbitalRail({ attribute, mirrored, controller, hue, changeHue, scale }: {
  attribute: ScrubAttribute | 'hue'; mirrored: boolean; controller: PenBoxController;
  hue: number; changeHue(angle: number | null, commit: boolean): void; scale: number;
}) {
  const pointer = useRef<number | null>(null);
  const { display } = controller;
  const isHue = attribute === 'hue';
  const kind = display.mixedKind ? null : display.kind;
  const radius = isHue ? orbit.prism : orbit[attribute];
  const start = isHue ? PRISM_ANGLE_MIN : 14;
  const end = isHue ? PRISM_ANGLE_MAX : 68;
  const disabled = isHue ? !controller.colorAvailable : !controller.attributeAvailable[attribute];
  const range = isHue ? { min: start, max: end, step: .5 } : attributeRange(attribute, kind);
  const value = isHue ? hue : display[attribute];
  const angle = isHue ? hue : end - (end - start) * Math.max(0, Math.min(1, valueToProgress(attribute, kind, value)));
  const text = isHue ? prismColorAtAngle(hue) : display[mixedKeys[attribute]] ? '—'
    : attribute === 'size' ? sizeText(controller) : `${Math.round(value * 100)}%`;
  const setValue = (next: number, commit: boolean) => {
    if (isHue) changeHue(Math.min(end, Math.max(start, next)), commit);
    else {
      const clamped = clampAttribute(attribute, kind, next);
      if (commit) controller.commitScrub(attribute, clamped);
      else controller.scrub(attribute, clamped);
    }
  };
  const update = (event: React.PointerEvent<SVGPathElement>, commit: boolean) => {
    const stage = event.currentTarget.closest('.rpw-stage')!.getBoundingClientRect();
    const offset = orbit.originOffset * scale;
    const horizontal = (mirrored ? event.clientX - stage.left : stage.right - event.clientX) - offset;
    const vertical = stage.bottom - offset - event.clientY;
    const degrees = Math.atan2(vertical, horizontal) * 180 / Math.PI;
    setValue(isHue ? degrees : progressToValue(attribute, kind, (end - degrees) / (end - start)), commit);
  };
  const cancel = () => {
    if (pointer.current === null) return;
    pointer.current = null;
    if (isHue) changeHue(null, false);
    else controller.commitScrub(attribute, null);
  };
  const path = orbitalArc(radius, start, end, mirrored);
  const label = position(radius, end, mirrored);
  return <div className={`orb-track${disabled ? ' is-disabled' : ''}`}>
    <svg className="orb-layer" strokeLinecap="round">
      {!isHue && <>
        <path d={path} stroke="var(--orb-rail)" strokeWidth="3" />
        <path d={orbitalArc(radius, angle, end, mirrored)} stroke="var(--orb-fill)" strokeWidth="3" />
      </>}
      <path className="orb-rail-hit" d={path} data-orbital-slider={attribute} data-radius={radius}
        role="slider" tabIndex={disabled ? -1 : 0} aria-label={labels[attribute]} aria-disabled={disabled}
        aria-valuenow={value} aria-valuemin={range.min} aria-valuemax={range.max} aria-valuetext={text}
        onPointerDown={(event) => {
          if (disabled || pointer.current !== null || event.button > 0) return;
          event.preventDefault();
          pointer.current = event.pointerId;
          event.currentTarget.setPointerCapture?.(event.pointerId);
          update(event, false);
        }}
        onPointerMove={(event) => { if (!disabled && pointer.current === event.pointerId) update(event, false); }}
        onPointerUp={(event) => {
          if (pointer.current !== event.pointerId) return;
          if (disabled) return cancel();
          pointer.current = null;
          update(event, true);
          event.currentTarget.releasePointerCapture?.(event.pointerId);
        }}
        onPointerCancel={cancel} onLostPointerCapture={cancel}
        onKeyDown={(event) => {
          if (disabled) return;
          const delta = event.key === 'ArrowUp' || event.key === 'ArrowRight' ? 1
            : event.key === 'ArrowDown' || event.key === 'ArrowLeft' ? -1 : 0;
          if (!delta && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          event.stopPropagation();
          setValue(delta ? value + delta * range.step : event.key === 'Home' ? range.min : range.max, true);
        }} />
    </svg>
    {!isHue && <>
      <i className="orb-at orb-knob" style={position(radius, angle, mirrored)} />
      <span className="orb-value" style={{ top: label.top - 7,
        ...(mirrored ? { right: orbit.expandedStage - label.left + 10 } : { left: label.left + 10 }) }}>
        {labels[attribute]}<output>{text}</output>
      </span>
    </>}
  </div>;
}

function pigment(color: string): React.CSSProperties {
  return { ['--pigment' as string]: color };
}

function ExpandedOrbits({ mirrored, controller, scale, onPick }: {
  mirrored: boolean; controller: PenBoxController; scale: number; onPick(): void;
}) {
  const { display, colorAvailable, applyColor, previewColor, isEditingSelection } = controller;
  const [source, setSource] = useState<{ base: string; angle: number; selection: string } | null>(null);
  const current = source && sameHex(source.selection, display.color) ? source : null;
  const base = current?.base ?? display.color;
  const hue = current?.angle ?? prismAngleForColor(base);
  const changeHue = (angle: number | null, commit: boolean) => {
    if (angle === null) return previewColor(null);
    const hex = prismColorAtAngle(angle);
    setSource({ angle, base: hex, selection: hex });
    if (commit || !isEditingSelection) applyColor(hex);
    else previewColor(hex);
  };
  const railProps = { mirrored, controller, scale, hue, changeHue };
  return <div className="orb-expanded">
    {attributes.map((attribute) => <OrbitalRail key={attribute} attribute={attribute} {...railProps} />)}
    <div className={colorAvailable ? undefined : 'is-disabled'}>
      <Prism mirrored={mirrored} angle={hue} />
      <OrbitalRail attribute="hue" {...railProps} />
      {buildInkLensGradient(base).map((hex, index) => {
        const chosen = !display.mixedColor && sameHex(display.color, hex);
        return <button key={index} type="button" className={`orb-at orb-lens${chosen ? ' is-chosen' : ''}`}
          data-orbital-lens={hex} aria-label={hex} title={hex} aria-pressed={chosen} disabled={!colorAvailable}
          style={{ ...position(orbit.lenses, 84 - index * 9.75, mirrored), ...pigment(hex) }}
          onClick={() => { setSource({ base, angle: hue, selection: hex }); applyColor(hex); }}><i /></button>;
      })}
      <button type="button" className="orb-at orb-glass orb-eyedropper" style={position(orbit.lenses, 6, mirrored)}
        aria-label="画布吸管取色" data-orbital-eyedropper="true" disabled={!colorAvailable} onClick={onPick}>
        <OrbitalToolGlyph kind="eyedropper" />
      </button>
    </div>
  </div>;
}

function useOrbitalLayout(root: React.RefObject<HTMLDivElement | null>) {
  const baseScale = normalizeUiScale(useInkStore((state) => state.themeSettings.uiScale)) / 100;
  const [layout, setLayout] = useState({ left: 0, right: 0, scale: baseScale, narrow: false });
  useLayoutEffect(() => {
    const workspace = root.current?.offsetParent ?? root.current?.closest('.ink-workspace');
    if (!(workspace instanceof HTMLElement)) return;
    const selector = '#workspace-explorer, .video-workspace, .video-controls';
    let panes: Element[] = [];
    const measure = () => {
      const bounds = workspace.getBoundingClientRect();
      const width = workspace.clientWidth || bounds.width;
      const height = workspace.clientHeight || bounds.height;
      if (!width || !height) return;
      let left = 0;
      let right = 0;
      for (const pane of panes) {
        const rect = pane.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.right <= bounds.left || rect.left >= bounds.left + width) continue;
        if (rect.bottom < bounds.top + height - orbit.expandedStage * baseScale || rect.top >= bounds.top + height) continue;
        if (rect.left + rect.width / 2 < bounds.left + width / 2) left = Math.max(left, rect.right - bounds.left);
        else right = Math.max(right, bounds.left + width - rect.left);
      }
      const scale = Math.max(.01, Math.min(baseScale, (width - left - right - 40) / 420, (height - 64) / 420));
      const narrow = width - left - right < 400 * scale + 152;
      setLayout((current) => current.left === left && current.right === right && current.scale === scale && current.narrow === narrow
        ? current : { left, right, scale, narrow });
    };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    const mutations = new MutationObserver((entries) => {
      if (entries.some((entry) => entry.type === 'childList' && !root.current?.contains(entry.target))) observePanes();
      else if (entries.some((entry) => panes.includes(entry.target as Element))) measure();
    });
    function observePanes() {
      const next = Array.from(workspace!.querySelectorAll(selector));
      if (next.length === panes.length && next.every((pane, index) => pane === panes[index])) return;
      panes.forEach((pane) => resize?.unobserve(pane));
      panes = next;
      panes.forEach((pane) => resize?.observe(pane));
      measure();
    }
    observePanes();
    measure();
    resize?.observe(workspace);
    mutations.observe(workspace, { childList: true, subtree: true, attributeFilter: ['style', 'class'] });
    workspace.addEventListener('transitionend', measure);
    window.addEventListener('resize', measure);
    return () => {
      resize?.disconnect();
      mutations.disconnect();
      workspace.removeEventListener('transitionend', measure);
      window.removeEventListener('resize', measure);
    };
  }, [baseScale, root]);
  return layout;
}

function ToolSlot({ item, index, count, active, mirrored, onSelect, onConfigure }: {
  item: WheelItem; index: number; count: number; active: boolean; mirrored: boolean;
  onSelect(): void; onConfigure(): void;
}) {
  const timer = useRef<number | undefined>(undefined);
  const held = useRef(false);
  const stop = () => window.clearTimeout(timer.current);
  useEffect(() => stop, []);
  const kind = item.type === 'brush' ? item.preset.kind : item.type === 'tool' ? item.tool : 'shape';
  const angle = count === 1 ? 45 : 84 - 78 * index / (count - 1);
  const diameter = (count >= 8 ? 40 : 42) + (active ? 4 : 0);
  const color = itemColor(item);
  return <button type="button" className="orb-at orb-slot" data-wheel-item={itemKey(item, index)}
    data-wheel-slot={index} data-slot-id={item.slotId} aria-pressed={active} aria-label={itemLabel(item)} title={itemLabel(item)}
    style={{ ...position(orbit.tools, angle, mirrored), width: diameter, height: diameter }}
    onPointerDown={(event) => {
      held.current = false;
      if (event.button > 0) return;
      stop();
      timer.current = window.setTimeout(() => { held.current = true; onConfigure(); }, 420);
    }}
    onPointerLeave={stop} onPointerCancel={stop} onPointerUp={stop}
    onContextMenu={(event) => { event.preventDefault(); stop(); onConfigure(); }}
    onClick={() => {
      if (held.current) { held.current = false; return; }
      onSelect();
    }}>
    <OrbitalToolGlyph kind={kind} color={kind === 'highlighter' || kind === 'neon' ? color : undefined} />
    {item.type === 'brush' && kind !== 'eraser' && <b style={{ ['--sample' as string]: color }}>
      {formatSize(item.preset.size, item.preset.kind)}
    </b>}
  </button>;
}

function QuickIsland({ controller, mirrored, onExpand }: {
  controller: PenBoxController; mirrored: boolean; onExpand(): void;
}) {
  const recent = useInkStore((state) => state.recentColors);
  const { display, colorAvailable } = controller;
  return <div className="orb-island">
    <GlassRibbon radius={orbit.quick} width={64} start={12} end={78} mirrored={mirrored} />
    {resolveQuickInks(recent).map((hex, index) => {
      const chosen = !display.mixedColor && sameHex(display.color, hex);
      return <button key={hex} type="button" className={`orb-at orb-lens orb-quick${chosen ? ' is-chosen' : ''}`}
        aria-label={hex} title={hex} aria-pressed={chosen} data-orbital-quick-ink={hex} disabled={!colorAvailable}
        style={{ ...position(orbit.quick, 14 + index * 16, mirrored), ...pigment(hex) }}
        onClick={() => controller.applyColor(hex)}><i /></button>;
    })}
    <i className="orb-at orb-divider" style={position(orbit.quick, 56, mirrored)} />
    <button type="button" className="orb-at orb-thickness" data-orbital-thickness-trigger="true"
      style={position(orbit.quick, 69.5, mirrored)} disabled={!controller.attributeAvailable.size} onClick={onExpand}>
      <i /><output>{sizeText(controller)}</output>
    </button>
  </div>;
}

export const RadialPenWheel = memo(function RadialPenWheel({ historyTarget, clipAvailable = false }: RadialPenWheelProps) {
  const controller = usePenBoxController();
  const { isWriting, subscribeWriting } = useCanvasInteraction();
  const tool = useInkStore((s) => s.activeTool);
  const slots = useInkStore((s) => s.brushSlots);
  const wheelSlots = useInkStore((s) => s.wheelSlots);
  const activeWheelSlotIndex = useInkStore((s) => s.activeWheelSlotIndex);
  const darkSurface = useDarkPenSurface();
  const canUndo = useInkStore((s) => selectCanUndo(s, historyTarget));
  const canRedo = useInkStore((s) => selectCanRedo(s, historyTarget));
  const mirrored = useInkStore((state) => state.workspaceSettings.handedness === 'left');
  const items = useMemo(() => composeWheelItems(wheelSlots, slots), [wheelSlots, slots]);
  const { popover, setPopover, closeAllPopovers, isEditingSelection, display } = controller;
  const [editingSlotIndex, setEditingSlotIndex] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [compact, setCompact] = useState(false);
  const [picking, setPicking] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const { left, right, scale, narrow } = useOrbitalLayout(root);
  const enabled = controller.colorAvailable || controller.attributeAvailable.size;
  const stageSize = Math.round((compact ? 96 : expanded ? orbit.expandedStage : orbit.dailyStage) * scale);
  const close = useCallback(() => {
    setPicking(false);
    setExpanded(false);
    closeAllPopovers();
  }, [closeAllPopovers]);
  useOutsideDismiss(expanded, close);
  useLayoutEffect(() => {
    const sync = () => {
      const active = isWriting();
      root.current?.classList.toggle('is-writing', active);
      if (active) enterWritingLock();
      else exitWritingLock();
    };
    if (isWriting()) sync();
    const unsubscribe = subscribeWriting(sync);
    return () => {
      unsubscribe();
      if (isWriting()) exitWritingLock();
    };
  }, [isWriting, subscribeWriting]);
  useLayoutEffect(() => {
    if (!expanded && !popover) return;
    return subscribeWriting(() => { if (isWriting()) close(); });
  }, [expanded, popover, close, subscribeWriting, isWriting]);
  useLayoutEffect(() => {
    if (expanded && !enabled) close();
    if (controller.colorOpen) {
      closeAllPopovers();
      setExpanded(true);
    }
  }, [controller.colorOpen, close, closeAllPopovers, enabled, expanded]);

  function configure(index: number) {
    setExpanded(false);
    setEditingSlotIndex(index);
    setPopover('detail');
  }

  function activate(item: WheelItem, index: number, allowDetails = true) {
    const state = useInkStore.getState();
    const unavailable = item.type === 'tool' && item.tool === 'clip' && !clipAvailable;
    if (allowDetails && (index === state.activeWheelSlotIndex || unavailable)) {
      if (popover === 'detail' && editingSlotIndex === index) close();
      else configure(index);
      return;
    }
    if (unavailable) return;
    closeAllPopovers();
    if (item.type === 'brush' && controller.applySlotPreset(item.preset)) return;
    state.activateWheelSlot(index);
  }

  const slotWheel = useRef<{ delta: number; index: number; active: number; time: number } | null>(null);
  const attributeWheel = useRef<{ attribute: ScrubAttribute; value: number; precise: number; time: number } | null>(null);
  useRadialWheelInput(root, (input, target) => {
    const dy = normalizeWheelDelta(input.deltaY, input.deltaMode);
    if (!dy || !target) return;
    const now = Date.now();
    const steps = input.deltaMode === 0 ? -dy / 100 : -Math.sign(dy) * Math.max(1, Math.abs(dy) / 100);

    if (target.closest('[data-wheel-slot]')) {
      const activeKey = () => useInkStore.getState().activeWheelSlotIndex;
      const previous = slotWheel.current;
      const active = activeKey();
      const index = previous?.active === active ? previous.index : active;
      const delta = dy + (previous?.active === active && now - previous.time <= 350 ? previous.delta : 0);
      if (Math.abs(delta) < 36) {
        slotWheel.current = { delta, index, active, time: now };
        return;
      }
      const direction = Math.sign(delta);
      const nextIndex = ((index < 0 && direction < 0 ? 0 : index) + direction + items.length) % items.length;
      controller.flushWheelPatch();
      activate(items[nextIndex], nextIndex, false);
      slotWheel.current = { delta: 0, index: nextIndex, active: activeKey(), time: now };
      return;
    }

    if (slotWheel.current) slotWheel.current.delta = 0;

    const attribute = target.closest('[data-orbital-slider]')?.getAttribute('data-orbital-slider');
    if (attribute === 'size' || attribute === 'opacity' || attribute === 'smoothing') {
      if (!controller.attributeAvailable[attribute]) return;
      const kind = display.mixedKind ? null : display.kind;
      const { min, max, step } = attributeRange(attribute, kind);
      const current = controller.readWheelBrush()[attribute];
      const previous = attributeWheel.current;
      const preciseStart = previous?.attribute === attribute && current === previous.value && now - previous.time <= 350
        ? previous.precise : current;
      const increment = attribute === 'size' ? Math.max(0.5, step) : 0.05;
      const precise = Math.max(min, Math.min(max, preciseStart + steps * increment));
      const value = clampAttribute(attribute, kind, precise);
      attributeWheel.current = { attribute, value, precise, time: now };
      controller.queueWheelPatch(value === current ? {} : { [attribute]: value });
      return;
    }
    if (!controller.colorAvailable) return;
    if (attribute === 'hue') {
      const angle = prismAngleForColor(controller.readWheelBrush().color);
      controller.queueWheelPatch({ color: prismColorAtAngle(angle + steps * 2) });
    } else if (target.closest('[data-orbital-primary]')) {
      closeAllPopovers();
      setExpanded(true);
    }
  });

  const panelKey = `${left}|${right}|${mirrored}|${stageSize}|${popover}`;
  const panelPlace = (width: number, height: number) => {
    const rect = (popover === 'utility' ? controls : stage).current!.getBoundingClientRect();
    if (popover !== 'utility') return placeBeside(rect, width, height);
    return {
      left: Math.max(12, Math.min(window.innerWidth - width - 12, mirrored ? rect.right - width : rect.left)),
      top: Math.max(12, rect.top - height - 12),
    };
  };
  const editingItem = popover === 'detail' && editingSlotIndex !== null ? items[editingSlotIndex] ?? null : null;
  const editingActiveSlot = editingSlotIndex === activeWheelSlotIndex;
  const brushDetail = isEditingSelection || (editingActiveSlot && (editingItem?.type === 'brush' || (editingItem?.type === 'tool' && editingItem.tool === 'eraser')));
  const toolParameters = !isEditingSelection && editingActiveSlot && (editingItem?.type === 'shape' ? 'shape'
    : editingItem?.type === 'tool' && editingItem.tool === 'laser' ? 'laser' : null);
  const toolTip = editingItem?.type === 'tool'
    ? editingItem.tool === 'clip' && !clipAvailable ? `${toolTips.clip}（仅在资料页中可用）` : toolTips[editingItem.tool]
    : null;
  const detailLabel = isEditingSelection ? '选区笔画设置' : editingItem ? `笔轮槽位 ${(editingSlotIndex ?? 0) + 1} 设置`
    : tool === 'eraser' ? '橡皮擦设置' : '画笔设置';
  return <div ref={root} className={`rpw-root${isWriting() ? ' is-writing' : ''}`}
    data-ink-pen-ui="wheel" data-wheel-zone="pen-wheel" data-glass-tone={darkSurface ? 'dark' : undefined}
    data-editing-selection={isEditingSelection || undefined} data-mirrored={mirrored}>
    <div ref={stage} className="rpw-stage" style={{ width: stageSize, height: stageSize, bottom: 0,
      ...(mirrored ? { left } : { right }) }}>
      <div className="orb-plane" style={{ ...pigment(display.color), transform: `scale(${scale})`,
        width: orbit.expandedStage, height: orbit.expandedStage }}>
        {compact ? <button type="button" className="orb-at orb-glass rpw-compact-orb" aria-label="展开环形笔轮"
          style={position(0, 0, mirrored)} onClick={() => setCompact(false)}>
          <i /><OrbitalToolGlyph kind={tool} />
        </button> : <>
          <GlassRibbon radius={orbit.tools} width={58} mirrored={mirrored} />
          {items.map((item, index) => <ToolSlot key={item.slotId} item={item} index={index} count={items.length}
            mirrored={mirrored} active={index === activeWheelSlotIndex} onSelect={() => activate(item, index)}
            onConfigure={() => configure(index)} />)}
          {expanded ? <ExpandedOrbits controller={controller} mirrored={mirrored} scale={scale} onPick={() => setPicking(true)} />
            : <QuickIsland controller={controller} mirrored={mirrored} onExpand={() => { closeAllPopovers(); setExpanded(true); }} />}
          {(['undo', 'redo'] as const).map((action) => <button key={action} type="button" className="orb-at orb-glass orb-history"
            aria-label={action === 'undo' ? '撤销' : '重做'} data-wheel-history={action}
            style={position(orbit.history, action === 'undo' ? 71 : 17, mirrored)} disabled={action === 'undo' ? !canUndo : !canRedo}
            onClick={() => useInkStore.getState()[action](historyTarget)}><OrbitalToolGlyph kind={action} /></button>)}
          <button type="button" className={`orb-at orb-lens orb-primary${display.mixedColor ? ' is-mixed' : ''}`}
            aria-label="墨水与笔画参数" aria-expanded={expanded} data-orbital-primary="true" disabled={!enabled}
            style={position(orbit.primary, 0, mirrored)} onClick={() => { closeAllPopovers(); setExpanded(!expanded); }}><i /></button>
        </>}
      </div>
      {isEditingSelection && <SelectionBadge count={controller.selectionCount} className="rpw-badge" />}
    </div>
    {!compact && <div className="rpw-controls" data-narrow={narrow} ref={controls} style={mirrored ? { right: right + 24 } : { left: left + 24 }}>
      <button type="button" className="orb-glass orb-mirror" aria-label="切换左手 / 右手镜像" data-orbital-mirror="true"
        onClick={() => useInkStore.getState().setWorkspaceSettings({ handedness: mirrored ? 'right' : 'left' })}>
        <OrbitalToolGlyph kind="mirror" size={18} />
      </button>
      <button type="button" className="orb-glass" aria-label="更多工具与笔盒设置" aria-expanded={popover === 'utility'}
        onClick={() => { setExpanded(false); controller.togglePopover('utility'); }}><OrbitalToolGlyph kind="more" size={16} /></button>
      <button type="button" className="orb-glass rpw-collapse" aria-label="折叠环形笔轮" title="折叠星轨角轮"
        onClick={() => { close(); setCompact(true); }}><OrbitalToolGlyph kind="collapse" size={16} /></button>
    </div>}
    <CanvasEyedropper active={picking} onPick={(hex) => { controller.applyColor(hex); setPicking(false); }} onCancel={() => setPicking(false)} />
    {popover === 'detail' && <FloatingPanel place={panelPlace} placeKey={`${panelKey}|${editingSlotIndex ?? 'detail'}`}
      className="rpw-detail-panel max-h-[min(640px,calc(100dvh-96px))]" data-ink-pen-ui="wheel-detail"
      data-slot-index={editingItem ? String(editingSlotIndex) : undefined} role="dialog" aria-label={detailLabel}>
      {editingItem && !isEditingSelection && <WheelSlotHeader item={editingItem} index={editingSlotIndex}
        slotCount={items.length} darkSurface={darkSurface}
        brushDetail={Boolean(editingActiveSlot && editingItem.type === 'brush' && editingItem.preset.kind !== 'eraser')}
        activeSlot={editingActiveSlot}
        icon={editingItem.type === 'brush' && editingItem.preset.kind !== 'eraser' ? undefined : headerIcon(editingItem, darkSurface)}
        title={editingItem.type === 'tool' ? toolLabels[editingItem.tool] : editingItem.type === 'brush' && editingItem.preset.kind === 'eraser' ? '橡皮擦' : undefined}
        onRename={(name) => { if (editingItem.type === 'brush') useInkStore.getState().updateBrushSlot(editingItem.preset.id, { name }); }}
        onMove={(from, to) => useInkStore.getState().moveWheelSlot(from, to)} onDone={() => setPopover(null)} />}
      {editingItem && !isEditingSelection && <WheelSlotPicker item={editingItem} index={editingSlotIndex} clipAvailable={clipAvailable} />}
      {brushDetail
        ? <BrushDetailPanel controller={controller} showAttributes={isEditingSelection} hideBrushKind={Boolean(editingItem && !isEditingSelection)}
          hideHeader={Boolean(editingItem && !isEditingSelection)} insetCard={Boolean(editingItem && !isEditingSelection)} onDone={() => setPopover(null)} />
        : toolParameters ? <WheelToolParameters tool={toolParameters} hideHeader={Boolean(editingItem && !isEditingSelection)} onDone={() => setPopover(null)} />
          : toolTip && <div className="rpw-param-card rpw-tool-tip-card"><p className="rpw-tool-tip m-0 text-[length:var(--ink-fs-xs)] leading-snug text-[var(--ink-text-secondary)]">{toolTip}</p></div>}
      {editingItem && !isEditingSelection && <p className="mt-2.5 m-0 text-[10.5px] leading-snug text-[var(--ink-text-muted)]">再次点击当前笔位可打开 / 关闭此面板。</p>}
    </FloatingPanel>}
    {popover === 'utility' && <FloatingPanel place={panelPlace} placeKey={panelKey} className="w-[256px] max-h-[calc(100dvh-90px)] max-w-[calc(100vw-24px)] p-2"
      data-ink-pen-ui="wheel-utility" role="menu" aria-label="更多工具与笔盒设置">
      <ToolSetsSection />
      <div className="my-1 h-px bg-[var(--ink-border)]" />
      <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium text-[var(--ink-text-muted)]">手写求值</div>
      <MathModeSwitch />
      <div className="my-1 h-px bg-[var(--ink-border)]" />
      <UtilityRow icon={PanelBottom} label="切换胶囊笔条" onClick={() => { closeAllPopovers(); useInkStore.getState().setPenBoxStyle('capsule'); }} />
      <UtilityRow icon={RotateCcw} label="重置笔轮槽位" onClick={() => { useInkStore.getState().resetWheelSlots(); closeAllPopovers(); }} />
    </FloatingPanel>}
  </div>;
});

const toolSetIcons: Record<ToolSet['icon'], LucideIcon> = { math: LayoutGrid, paper: PanelBottom, chalkboard: Pencil, custom: Feather };

/** Pen-pouch presets: swap the whole 8-slot wheel in one tap, with a one-click undo. */
export function ToolSetsSection() {
  const toolSets = useInkStore((state) => state.toolSets);
  const activeToolSetId = useInkStore((state) => state.activeToolSetId);
  const canUndo = useInkStore((state) => Boolean(state.lastToolWheelBeforePreset));
  const [saving, setSaving] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const commitSave = () => {
    if (draftName.trim()) useInkStore.getState().saveCurrentAsToolSet(draftName);
    setSaving(false);
    setDraftName('');
  };
  const commitRename = (id: string) => {
    useInkStore.getState().renameToolSet(id, renameValue);
    setRenamingId(null);
  };
  const inputClass = 'h-6 min-w-0 flex-1 rounded-[6px] border border-[var(--ink-border)] bg-[var(--ink-surface)] px-1.5 text-[12px] text-[var(--ink-text-primary)] outline-none focus:border-[var(--accent)]';
  return <div data-ink-pen-ui="tool-sets-section" className="grid gap-0.5">
    <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium text-[var(--ink-text-muted)]">笔袋预设</div>
    {toolSets.map((set) => {
      const active = activeToolSetId === set.id;
      const swatches = set.brushSlots.filter(({ kind }) => kind !== 'eraser').slice(0, 4);
      const Icon = toolSetIcons[set.icon];
      if (renamingId === set.id) {
        return <div key={set.id} className="flex items-center gap-1.5 px-2 py-1">
          <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <input autoFocus aria-label="笔袋名称" value={renameValue} className={inputClass}
            onChange={(event) => setRenameValue(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') commitRename(set.id); if (event.key === 'Escape') setRenamingId(null); }}
            onBlur={() => commitRename(set.id)} />
        </div>;
      }
      return <div key={set.id} className={`group flex items-center rounded-[8px] transition-colors ${active
        ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--ink-subtle)]'}`}>
        <button type="button" role="menuitemradio" aria-checked={active} data-tool-set={set.id}
          onClick={() => useInkStore.getState().applyToolSet(set.id, { applySuggestedPaper: Boolean(set.suggestedPaper) })}
          className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left">
          <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span className={`min-w-0 flex-1 truncate text-[12px] ${active ? 'font-medium text-[var(--accent)]' : 'text-[var(--ink-text-primary)]'}`}>{set.name}</span>
          <span className="flex shrink-0 items-center gap-0.5" aria-hidden="true">
            {swatches.map((brush) => <span key={brush.id} className="h-2.5 w-2.5 rounded-full ring-1 ring-[var(--ink-border)]"
              style={{ background: brush.color }} />)}
          </span>
          {active && <Check className="h-3 w-3 shrink-0 text-[var(--accent)]" aria-hidden="true" />}
        </button>
        {!set.builtIn && <span className="mr-1 hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
          <button type="button" aria-label={`重命名 ${set.name}`} title="重命名"
            onClick={() => { setRenamingId(set.id); setRenameValue(set.name); }}
            className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-muted)] hover:bg-[var(--ink-surface)] hover:text-[var(--ink-text-primary)]">
            <Pencil className="h-3 w-3" /></button>
          <button type="button" aria-label={`删除 ${set.name}`} title="删除"
            onClick={() => useInkStore.getState().deleteToolSet(set.id)}
            className="flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--ink-text-muted)] hover:bg-[rgba(220,38,38,0.1)] hover:text-[#DC2626]">
            <Trash2 className="h-3 w-3" /></button>
        </span>}
      </div>;
    })}
    {canUndo && <button type="button" onClick={() => useInkStore.getState().undoLastToolSet()}
      className="mx-2 my-0.5 flex items-center gap-1 justify-self-start rounded-full border border-[var(--ink-border)] bg-[var(--ink-surface)] px-2.5 py-0.5 text-[11px] text-[var(--ink-text-secondary)] transition-colors hover:text-[var(--accent)]">
      <Undo2 className="h-3 w-3" />撤销换装</button>}
    {saving ? <div className="flex items-center gap-1 px-2 py-1">
      <input autoFocus aria-label="新笔袋名称" placeholder="笔袋名称…" value={draftName} className={inputClass}
        onChange={(event) => setDraftName(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') commitSave(); if (event.key === 'Escape') { setSaving(false); setDraftName(''); } }} />
      <button type="button" aria-label="确认保存笔袋" disabled={!draftName.trim()} onClick={commitSave}
        className="flex h-6 w-6 items-center justify-center rounded-[6px] bg-[var(--accent)] text-white disabled:opacity-40">
        <Check className="h-3 w-3" /></button>
    </div> : <button type="button" onClick={() => setSaving(true)}
      className="flex items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-left text-[11.5px] text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--ink-subtle)] hover:text-[var(--accent)]">
      <Plus className="h-3 w-3" />将当前轮盘存为新笔袋</button>}
  </div>;
}

function UtilityRow({ icon: Icon, label, active = false, disabled = false, onClick }: {
  icon: LucideIcon; label: string; active?: boolean; disabled?: boolean; onClick(): void;
}) {
  return <button type="button" role="menuitem" aria-pressed={active} disabled={disabled} onClick={onClick}
    className={`flex w-full items-center gap-2.5 rounded-[8px] px-2 py-1.5 text-left text-[12px] transition-colors disabled:opacity-40 ${active
      ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]'}`}>
    <Icon className="h-3.5 w-3.5 shrink-0" />{label}
  </button>;
}

function MathModeSwitch() {
  const workspaceSettings = useInkStore((state) => state.workspaceSettings);
  const setWorkspaceSettings = useInkStore((state) => state.setWorkspaceSettings);
  const mode = resolveMathAutoMode(workspaceSettings);
  const mathModes: { value: MathAutoMode; label: string }[] = [
    { value: 'silent-suggest', label: '静默' },
    { value: 'off', label: '纯笔记' },
    { value: 'always', label: '总是' },
  ];
  return <div className="mx-2 my-1 flex gap-0.5 rounded-[6px] bg-[var(--ink-subtle)] p-0.5">
    {mathModes.map(({ value, label }) => <button key={value} type="button" role="menuitemradio" aria-checked={mode === value}
      onClick={() => setWorkspaceSettings({ mathAutoMode: value, mathAutoEval: value !== 'off' })}
      className={`flex-1 rounded-[5px] py-1 text-[11px] font-medium transition-colors ${mode === value
        ? 'bg-[var(--ink-surface)] text-[var(--accent)] shadow-xs' : 'text-[var(--ink-text-secondary)] hover:text-[var(--ink-text-primary)]'}`}>
      {label}
    </button>)}
  </div>;
}
