import type * as React from 'react';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check, ChevronDown, Feather, LayoutGrid, LocateFixed, PanelBottom, Pencil, Plus, Redo2, RotateCcw, Trash2, Undo2,
  type LucideIcon,
} from 'lucide-react';
import { useCanvasInteraction } from '../canvas/canvasInteraction';
import { normalizeWheelDelta, type WheelInput } from '../canvas/wheelRouter';
import { normalizeUiScale, selectCanRedo, selectCanUndo, useInkStore } from '../store/useInkStore';
import { DEFAULT_LASER_CONFIG, DEFAULT_SHAPE_CONFIG, DEFAULT_WHEEL_SLOTS, defaultBrushes, type WheelSlotInput } from '../store/toolSets';
import { resolveMathAutoMode } from '../store/libraryState';
import type { BrushPreset, CanvasTargetId, LaserToolConfig, ShapeToolConfig, ToolSet, WheelPosition, WheelSlotConfig, WheelToolKind, MathAutoMode } from '../types/ink';
import { RadialColorWheel } from './RadialColorWheel';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { contrastTextColor, normalizeHex, relativeLuminance, rgbToHex, visibleInkOnDark } from './colorWheelPalette';
import { ConceptsParamDrawer, WheelToolParameters } from './ConceptsParamDrawer';
import {
  BrushDetailPanel, FloatingPanel, PANEL_GAP, SelectionBadge, ShapeGlyph, WheelSlotHeader, brushLabels, formatAttribute,
  localizeBrushName, penKinds, placeBeside, shapeLabels, useDarkPenSurface, type PenKind,
} from './penBoxShared';
import {
  attributeRange, clampAttribute, formatSize, usePenBoxController, useRadialWheelInput, type PenBoxController, type ScrubAttribute,
} from './usePenBoxController';
import './radialWheel.css';
import { enterWritingLock, exitWritingLock, updateProximity } from '../ui/glass/glassEngine';

// ── Geometry (264×264 viewBox, angles in degrees: 0° = 3 o'clock, clockwise positive) ─────
export const WHEEL_VIEW = 264;
const C = WHEEL_VIEW / 2;
const R_INNER = 66;
const R_OUTER = 122;
const R_ACTIVE = 127;
const R_HUB = 62;
export const R_HISTORY = (R_HUB + R_OUTER) / 2;
const HUB_C = 62;
const R_ORB = 21;
const COLOR_ARC_R = 70;
const COMPACT_SIZE = 58;
export const SATELLITE_SIZE = 30;
export const SATELLITE_R = 154;
const ARC_START = -138;
const ARC_SPAN = 276;
const WEDGE_COUNT = 8;
const GLYPH_R = 89;
const LABEL_R = 112;
export const WHEEL_WIDTH = WHEEL_VIEW;
export const WHEEL_HEIGHT = WHEEL_VIEW;
const EDGE = 12;
const DEFAULT_INSET = 28;
const SIDEBAR_DOCK_OFFSET = 32;
const SCRUB_THRESHOLD = 4;
const SCRUB_PIXELS = 160;
const SLOT_WHEEL_THRESHOLD = 36;
const WHEEL_BURST_MS = 350;
const LIFT_DELAY_MS = 260;
const LIFT_MOVE_CANCEL_PX = 6;
const SUMMON_FLICK_DISTANCE = 38;
const SUMMON_FLICK_SPEED = 650;

const fmt = (n: number) => Math.round(n * 100) / 100;
function polar(r: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [fmt(C + r * Math.cos(rad)), fmt(C + r * Math.sin(rad))];
}
const pt = (r: number, deg: number) => polar(r, deg).join(' ');

/** Annular sector from `a0` to `a1` (clockwise). */
export function annularSector(r0: number, r1: number, a0: number, a1: number): string {
  const large = a1 - a0 > 180 ? 1 : 0;
  return `M ${pt(r0, a0)} L ${pt(r1, a0)} A ${r1} ${r1} 0 ${large} 1 ${pt(r1, a1)} L ${pt(r0, a1)} A ${r0} ${r0} 0 ${large} 0 ${pt(r0, a0)} Z`;
}

function hubPolar(r: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [fmt(HUB_C + r * Math.cos(rad)), fmt(HUB_C + r * Math.sin(rad))];
}

/** Annular sector in the hub's 124×124 viewBox. */
function hubSector(r0: number, r1: number, a0: number, a1: number): string {
  const large = a1 - a0 > 180 ? 1 : 0;
  const ptHub = (r: number, deg: number) => hubPolar(r, deg).join(' ');
  return `M ${ptHub(r0, a0)} L ${ptHub(r1, a0)} A ${r1} ${r1} 0 ${large} 1 ${ptHub(r1, a1)} L ${ptHub(r0, a1)} A ${r0} ${r0} 0 ${large} 0 ${ptHub(r0, a0)} Z`;
}

function arc(r: number, a0: number, a1: number): string {
  return `M ${pt(r, a0)} A ${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${pt(r, a1)}`;
}

// ── Slot composition ─────────────────────────────────────────────────────────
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

/** Resolve 8 wheel items from universal wheel slots and brush presets. */
export function composeWheelItems(slots: readonly WheelSlotConfig[], brushSlots: readonly BrushPreset[]): WheelItem[] {
  const config = slots.length === 8 ? slots : DEFAULT_WHEEL_SLOTS;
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

/** Light-mode stand-in for near-white inks so a full-bleed active wedge still reads crisply. */
const PALE_INK_FILL = '#DCD9C8';
const PALE_INK_STROKE = '#AAA590';

/** Full-bleed fill and high-contrast foreground for an active wedge. */
export function activeWedgeFill(item: WheelItem, darkMode: boolean): { fill: string; fg: string; stroke?: string } {
  const color = itemColor(item);
  if (color) {
    const ink = normalizeHex(color) ?? '#202124';
    const fill = darkMode ? normalizeHex(visibleInkOnDark(ink)) ?? ink : ink;
    if (!darkMode && relativeLuminance(fill) > 0.92) return { fill: PALE_INK_FILL, fg: contrastTextColor(PALE_INK_FILL), stroke: PALE_INK_STROKE };
    return { fill, fg: contrastTextColor(fill) };
  }
  return { fill: 'var(--accent)', fg: '#FFFFFF' };
}

/** Deepens pale inks to slate-range tones for display on light glass. */
export function legibleInkOnLight(color: string): string {
  const hex = normalizeHex(color);
  if (!hex || relativeLuminance(hex) <= 0.62) return color;
  const channel = (offset: number, ceiling: number) => (parseInt(hex.slice(offset, offset + 2), 16) / 255) * ceiling;
  return rgbToHex(channel(1, 112), channel(3, 117), channel(5, 130));
}

// ── Stroke glyphs ────────────────────────────────────────────────────────────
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

export function clampWheelPosition(
  position: WheelPosition,
  workspace: { width: number; height: number },
  size: { width: number; height: number } = { width: WHEEL_WIDTH, height: WHEEL_HEIGHT },
): WheelPosition {
  const maxX = Math.max(EDGE, workspace.width - size.width - EDGE);
  const maxY = Math.max(EDGE, workspace.height - size.height - EDGE);
  return { x: Math.round(Math.max(EDGE, Math.min(maxX, position.x))), y: Math.round(Math.max(EDGE, Math.min(maxY, position.y))) };
}

function topSafeEdge(): number {
  const configured = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--top-safe-edge'));
  return Math.max(EDGE, Number.isFinite(configured) ? configured : EDGE);
}

function svgButtonKeys(activate: () => void) {
  return (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    activate();
  };
}

// ── Hub scrub zone ───────────────────────────────────────────────────────────
const zoneIcons: Record<ScrubAttribute, React.ReactNode> = {
  size: <svg viewBox="0 0 16 12" aria-hidden="true"><rect x="1" y="2" width="14" height="1.6" rx="0.8" /><rect x="1" y="7" width="14" height="3.2" rx="1.6" /></svg>,
  smoothing: <svg viewBox="0 0 16 12" aria-hidden="true"><path d="M1 8 C 4 1, 6 1, 8 6 S 12 11, 15 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>,
  opacity: <svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.9" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M6 1.1 A 4.9 4.9 0 0 1 6 10.9 Z" /></svg>,
};
const zoneLabels: Record<ScrubAttribute, string> = { size: '笔画粗细', smoothing: '平滑度', opacity: '不透明度' };
const mixedKey = { size: 'mixedSize', opacity: 'mixedOpacity', smoothing: 'mixedSmoothing' } as const;

function HubZone({ attribute, controller, disabled, open, onTap, onScrub, onHoverChange }: {
  attribute: ScrubAttribute; controller: PenBoxController; disabled: boolean; open: boolean;
  onTap(): void; onScrub(value: number | null): void; onHoverChange?(hovered: boolean): void;
}) {
  const { display } = controller;
  const kind = display.mixedKind ? null : display.kind;
  const scrub = useRef<{ id: number; y: number; start: number; value: number; active: boolean } | null>(null);
  const suppressClick = useRef(false);
  const mixed = display[mixedKey[attribute]];
  const readout = mixed ? '混合' : formatAttribute(attribute, display[attribute], kind);
  const label = `${zoneLabels[attribute]} ${readout}：点击微调，上下拖动快速调整`;

  const cancelScrub = (pointerId: number) => {
    const state = scrub.current;
    if (!state || state.id !== pointerId) return;
    scrub.current = null;
    if (state.active) {
      suppressClick.current = true;
      controller.commitScrub(attribute, null);
      onScrub(null);
    }
  };

  return <button type="button" className={`rpw-zone rpw-zone-${attribute}${open ? ' is-open' : ''}`} data-hub-zone={attribute}
    aria-label={label} title={label} aria-expanded={open} disabled={disabled}
    onPointerEnter={() => onHoverChange?.(true)}
    onPointerLeave={() => onHoverChange?.(false)}
    onPointerDown={(e) => {
      e.stopPropagation();
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      suppressClick.current = false;
      scrub.current = { id: e.pointerId, y: e.clientY, start: display[attribute], value: display[attribute], active: false };
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }}
    onPointerMove={(e) => {
      const state = scrub.current;
      if (!state || state.id !== e.pointerId) return;
      if (e.currentTarget.closest('.rpw-root')?.classList.contains('is-lifted')) {
        cancelScrub(e.pointerId);
        return;
      }
      const dy = state.y - e.clientY;
      if (!state.active && Math.abs(dy) < SCRUB_THRESHOLD) return;
      state.active = true;
      const range = attributeRange(attribute, kind);
      state.value = clampAttribute(attribute, kind, state.start + (dy / SCRUB_PIXELS) * (range.max - range.min));
      controller.scrub(attribute, state.value);
      onScrub(state.value);
    }}
    onPointerUp={(e) => {
      const state = scrub.current;
      if (!state || state.id !== e.pointerId) return;
      scrub.current = null;
      if (!state.active) return;
      suppressClick.current = true;
      controller.commitScrub(attribute, state.value);
      onScrub(null);
    }}
    onPointerCancel={(e) => cancelScrub(e.pointerId)}
    onLostPointerCapture={(e) => cancelScrub(e.pointerId)}
    onClick={() => {
      if (suppressClick.current) {
        suppressClick.current = false;
        return;
      }
      onTap();
    }}>
    <span className="rpw-zone-icon">{zoneIcons[attribute]}</span>
    <span className="rpw-zone-value font-mono-tabular">{readout}</span>
  </button>;
}

// ── Wheel ────────────────────────────────────────────────────────────────────
export interface RadialPenWheelProps {
  historyTarget?: CanvasTargetId;
  clipAvailable?: boolean;
}

export const RadialPenWheel = memo(function RadialPenWheel({ historyTarget, clipAvailable = false }: RadialPenWheelProps) {
  const controller = usePenBoxController();
  const { writing, getCanvasCamera, activeTarget } = useCanvasInteraction();
  const tool = useInkStore((s) => s.activeTool);
  const preset = useInkStore((s) => s.activeBrushPreset);
  const slots = useInkStore((s) => s.brushSlots);
  const wheelSlots = useInkStore((s) => s.wheelSlots);
  const activeWheelSlotIndex = useInkStore((s) => s.activeWheelSlotIndex);
  const recentColors = useInkStore((s) => s.recentColors);
  const handedness = useInkStore((s) => s.workspaceSettings.handedness);
  const workspaceSidebarOpen = useInkStore((s) => s.workspaceSidebarOpen);
  const workspaceSidebarWidth = useInkStore((s) => s.workspaceSidebarWidth);
  const zenMode = useInkStore((s) => s.zenMode);
  const darkSurface = useDarkPenSurface();
  const stored = useInkStore((s) => s.wheelPosition);
  const canUndo = useInkStore((s) => selectCanUndo(s, historyTarget));
  const canRedo = useInkStore((s) => selectCanRedo(s, historyTarget));

  // UI Scale support (reactive)
  const uiScalePct = normalizeUiScale(useInkStore((s) => s.themeSettings.uiScale));
  const uiScale = uiScalePct / 100;
  const wheelDiameter = Math.round(WHEEL_VIEW * uiScale);
  const wheelHeight = Math.round(WHEEL_HEIGHT * uiScale);
  const compactDiameter = Math.round(COMPACT_SIZE * uiScale);
  const hubDiameter = Math.round(R_HUB * 2 * uiScale);
  const hubRadius = Math.round(R_HUB * uiScale);
  const orbDiameter = Math.round(R_ORB * 2 * uiScale);
  const satelliteSize = Math.round(SATELLITE_SIZE * uiScale);
  const satelliteOffset = SATELLITE_R * Math.SQRT1_2;
  const satelliteSide = Math.round((C - satelliteOffset) * uiScale - satelliteSize / 2);
  const satelliteTop = Math.round((C + satelliteOffset) * uiScale - satelliteSize / 2);

  const root = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [workspace, setWorkspace] = useState<{ width: number; height: number } | null>(null);
  const [visibleSidebarWidth, setVisibleSidebarWidth] = useState(0);
  const [mediaAvoidLeft, setMediaAvoidLeft] = useState(0);
  const [dragPos, setDragPos] = useState<WheelPosition | null>(null);
  const [scrubTip, setScrubTip] = useState<{ attribute: ScrubAttribute; value: number } | null>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [center, setCenter] = useState<{ x: number; y: number } | null>(null);
  const [wheelRingAttr, setWheelRingAttr] = useState<ScrubAttribute | null>(null);
  const [wheelRingTimeout, setWheelRingTimeout] = useState<number | null>(null);
  const [hoveredZone, setHoveredZone] = useState<ScrubAttribute | null>(null);
  const [lifted, setLifted] = useState(false);
  const [compact, setCompact] = useState(false);
  const [summoned, setSummoned] = useState(false);
  /** Wedge whose slot configurator is open; `null` = pure brush / selection detail. */
  const [editingSlotIndex, setEditingSlotIndex] = useState<number | null>(null);
  const compactAnchor = useRef<{ compactPos: WheelPosition; expandedPos: WheelPosition } | null>(null);
  const liftGesture = useRef<{
    id: number;
    startX: number;
    startY: number;
    startTime: number;
    x: number;
    y: number;
    size: { width: number; height: number };
    current: WheelPosition;
    hubScrub: boolean;
    parent: HTMLElement;
    timer: number;
    active: boolean;
    cancelled: boolean;
  } | null>(null);
  const suppressClick = useRef(false);
  const suppressClickTimer = useRef<number | null>(null);
  const summonedGesture = useRef<{ x: number; y: number; time: number; lastX: number; lastY: number; lastTime: number; speed: number } | null>(null);
  const summonKeyHeld = useRef(false);
  const latestPointer = useRef<{ x: number; y: number } | null>(null);
  const slotWheel = useRef<{ delta: number; index: number; active: number; time: number } | null>(null);
  const attributeWheel = useRef<{ attribute: ScrubAttribute; value: number; precise: number; time: number } | null>(null);
  const colorOrbWheel = useRef<((input: WheelInput) => void) | null>(null);
  const registerColorOrbWheel = useCallback((handle: ((input: WheelInput) => void) | null) => {
    colorOrbWheel.current = handle;
  }, []);
  const { popover, setPopover, togglePopover, colorOpen, openColor, closeAllPopovers, isEditingSelection, display } = controller;
  const anyOpen = Boolean(popover) || colorOpen;
  const selectionKey = controller.selection ? `${controller.selection.targetId}|${controller.selection.strokeIds.join(',')}` : '';

  const items = composeWheelItems(wheelSlots ?? [], slots);
  const span = ARC_SPAN / items.length;

  useEffect(() => {
    if (!writing) return;
    const pointer = latestPointer.current;
    enterWritingLock(pointer?.x, pointer?.y);
    return () => exitWritingLock();
  }, [writing]);

  const resetWheelInput = useCallback(() => {
    slotWheel.current = null;
    attributeWheel.current = null;
  }, []);
  useLayoutEffect(resetWheelInput, [resetWheelInput, selectionKey]);

  // Track the workspace (offset parent) size so the wheel is clamped on every resize.
  useLayoutEffect(() => {
    const element = root.current;
    const parent = element?.offsetParent ?? element?.closest('.ink-workspace');
    if (!(parent instanceof HTMLElement)) return;
    const measure = () => {
      const bounds = parent.getBoundingClientRect();
      const width = parent.clientWidth || bounds.width;
      const height = parent.clientHeight || bounds.height;
      if (width || height) setWorkspace((current) => current?.width === width && current.height === height ? current : { width, height });
    };
    measure();
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(parent);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, []);

  const visualDiameter = compact ? compactDiameter : wheelDiameter;
  const visualHeight = compact ? compactDiameter : wheelHeight;
  const visualSize = { width: visualDiameter, height: visualHeight };
  const position = dragPos ?? (stored && workspace ? clampWheelPosition(stored, workspace, visualSize) : stored);
  const defaultSidebarDock = position === null && handedness !== 'left';
  const trackSidebar = defaultSidebarDock && workspaceSidebarOpen && !zenMode;

  useLayoutEffect(() => {
    if (!trackSidebar) return;
    const scope = root.current?.closest('.ink-workspace') ?? document;
    let sidebar: HTMLElement | null = null;
    const measure = () => setVisibleSidebarWidth(sidebar?.getBoundingClientRect().width ?? 0);
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    const findSidebar = () => {
      const next = scope.querySelector<HTMLElement>('#workspace-explorer');
      if (next === sidebar) return;
      resizeObserver?.disconnect();
      sidebar = next;
      if (sidebar) resizeObserver?.observe(sidebar);
      measure();
    };
    findSidebar();
    if (!sidebar) measure();
    const mountObserver = new MutationObserver(findSidebar);
    mountObserver.observe(scope, { childList: true, subtree: true });
    return () => {
      mountObserver.disconnect();
      resizeObserver?.disconnect();
    };
  }, [trackSidebar, workspaceSidebarWidth]);

  useLayoutEffect(() => {
    if (!defaultSidebarDock) { setMediaAvoidLeft(0); return; }
    const element = root.current;
    const parent = element?.offsetParent ?? element?.closest('.ink-workspace');
    if (!(parent instanceof HTMLElement)) return;
    let mediaPanes: HTMLElement[] = [];
    let measureFrame: number | null = null;
    const scheduleMeasure = () => {
      if (measureFrame !== null) return;
      const callback = () => {
        measureFrame = null;
        measureMedia();
      };
      measureFrame = typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(callback)
        : window.setTimeout(callback, 0);
    };
    const measureMedia = () => {
      const parentRect = parent.getBoundingClientRect();
      if (!parentRect.width) return;
      if (!mediaPanes.length) { setMediaAvoidLeft(0); return; }
      const baseLeft = (trackSidebar && visibleSidebarWidth > 0
        ? Math.max(workspaceSidebarWidth, visibleSidebarWidth) + SIDEBAR_DOCK_OFFSET
        : DEFAULT_INSET);
      let nextLeft = 0;
      for (const pane of mediaPanes) {
        const rect = pane.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        const relLeft = rect.left - parentRect.left;
        const relRight = rect.right - parentRect.left;
        const relBottom = rect.bottom - parentRect.top;
        // If this video pane/controls occupies the bottom-left region where the default wheel sits, shift past it.
        if (relBottom > parentRect.height - visualHeight - DEFAULT_INSET - 24
          && relLeft < baseLeft + visualDiameter + 12
          && relRight > baseLeft - 12) {
          nextLeft = Math.max(nextLeft, Math.ceil(relRight + DEFAULT_INSET));
        }
      }
      setMediaAvoidLeft((cur) => cur === nextLeft ? cur : nextLeft);
    };
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleMeasure);
    const refreshMediaPanes = () => {
      mediaPanes = Array.from(parent.querySelectorAll<HTMLElement>('.video-workspace, .video-controls'));
      resizeObserver?.disconnect();
      resizeObserver?.observe(parent);
      mediaPanes.forEach((pane) => resizeObserver?.observe(pane));
      scheduleMeasure();
    };
    refreshMediaPanes();
    const mountObserver = new MutationObserver(refreshMediaPanes);
    mountObserver.observe(parent, { childList: true, subtree: true });
    window.addEventListener('resize', scheduleMeasure);
    return () => {
      mountObserver.disconnect();
      resizeObserver?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
      if (measureFrame !== null) {
        if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(measureFrame);
        else window.clearTimeout(measureFrame);
      }
    };
  }, [defaultSidebarDock, trackSidebar, visibleSidebarWidth, workspaceSidebarWidth, visualDiameter, visualHeight]);

  const avoidSidebar = trackSidebar && visibleSidebarWidth > 0;
  const sidebarInset = avoidSidebar ? Math.max(workspaceSidebarWidth, visibleSidebarWidth) + SIDEBAR_DOCK_OFFSET : DEFAULT_INSET;
  const effectiveLeftInset = Math.max(sidebarInset, mediaAvoidLeft);
  const rightFallback = (avoidSidebar || mediaAvoidLeft > 0) && workspace && workspace.width < effectiveLeftInset + visualDiameter + DEFAULT_INSET;
  // Keep the fallback's left inset numeric so both default docks interpolate.
  const defaultLeft = rightFallback ? Math.max(DEFAULT_INSET, workspace.width - visualDiameter - DEFAULT_INSET) : effectiveLeftInset;
  const positionKey = position ? `${position.x},${position.y}` : `default-${handedness}-${defaultLeft}`;

  // Panels anchor to the wheel's live rect; the color fan locks onto the ring's exact geometric center.
  // Re-measure wheelCenter whenever uiScale, position, dragPos, popover, or colorOpen changes!
  const measureAnchor = useCallback(() => {
    setAnchor(root.current?.getBoundingClientRect() ?? null);
    const ring = svgRef.current?.getBoundingClientRect();
    setCenter((current) => {
      if (!ring) return null;
      const next = { x: ring.left + ring.width / 2, y: ring.top + ring.height / 2 };
      return current && Math.abs(current.x - next.x) < 0.01 && Math.abs(current.y - next.y) < 0.01 ? current : next;
    });
  }, []);
  useLayoutEffect(() => {
    const element = root.current;
    const onDockSettled = (event: TransitionEvent) => {
      if (event.target === element && event.propertyName === 'left') measureAnchor();
    };
    measureAnchor();
    window.addEventListener('resize', measureAnchor);
    element?.addEventListener('transitionend', onDockSettled);
    return () => {
      window.removeEventListener('resize', measureAnchor);
      element?.removeEventListener('transitionend', onDockSettled);
    };
  }, [anyOpen, positionKey, workspace, measureAnchor, uiScale, popover]);

  /** Opens (or closes, when already open for this wedge) the unified slot configurator. */
  function toggleSlotConfigurator(index: number): void {
    openColor(false);
    const closing = popover === 'detail' && editingSlotIndex === index;
    setEditingSlotIndex(closing ? null : index);
    setPopover(closing ? null : 'detail');
  }

  function activate(item: WheelItem, index: number, configure = true): void {
    const state = useInkStore.getState();
    if (item.type === 'brush' && controller.applySlotPreset(item.preset)) return;
    const unavailableClip = item.type === 'tool' && item.tool === 'clip' && !clipAvailable;
    if (configure && (index === state.activeWheelSlotIndex || unavailableClip)) return toggleSlotConfigurator(index);
    if (unavailableClip) return;
    state.activateWheelSlot(index);
    closeAllPopovers();
  }

  useEffect(() => () => {
    if (liftGesture.current) window.clearTimeout(liftGesture.current.timer);
    if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
  }, []);

  function beginLift(e: React.PointerEvent<HTMLElement>): void {
    suppressClick.current = false;
    if (suppressClickTimer.current !== null) {
      window.clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
    }
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const target = e.target;
    if (!(target instanceof Element) || target.closest('[data-ink-pen-ui="wheel-utility"]')) return;
    const element = root.current;
    const parent = element?.offsetParent;
    const rect = element?.getBoundingClientRect();
    const parentRect = parent?.getBoundingClientRect();
    if (!(element instanceof HTMLElement) || !(parent instanceof HTMLElement) || !rect || !parentRect) return;
    const gesture = {
      id: e.pointerId, startX: e.clientX, startY: e.clientY, startTime: performance.now(),
      x: rect.left - parentRect.left, y: rect.top - parentRect.top,
      size: { width: visualDiameter, height: visualHeight },
      current: { x: rect.left - parentRect.left, y: rect.top - parentRect.top }, parent,
      hubScrub: Boolean(target.closest('[data-hub-zone]')),
      timer: 0, active: false, cancelled: false,
    };
    gesture.timer = window.setTimeout(() => {
      if (liftGesture.current !== gesture || gesture.cancelled) return;
      gesture.active = true;
      try { root.current?.setPointerCapture?.(gesture.id); } catch {}
      setLifted(true);
      closeAllPopovers();
      setEditingSlotIndex(null);
      openColor(false);
    }, LIFT_DELAY_MS);
    liftGesture.current = gesture;
  }

  function cancelLift(gesture: NonNullable<typeof liftGesture.current>): void {
    window.clearTimeout(gesture.timer);
    gesture.cancelled = true;
    if (!gesture.active) liftGesture.current = null;
  }

  const onWheelClickCapture = (event: React.MouseEvent<HTMLElement>) => {
    if (!suppressClick.current) return;
    suppressClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  useEffect(() => {
    const commitSummonedFlick = (start: NonNullable<typeof summonedGesture.current>, x: number, y: number) => {
      const distance = Math.hypot(x - start.x, y - start.y);
      if (distance > SUMMON_FLICK_DISTANCE && start.speed >= SUMMON_FLICK_SPEED) {
        const angle = (Math.atan2(y - start.y, x - start.x) * 180 / Math.PI - ARC_START + 360) % 360;
        const index = Math.min(items.length - 1, Math.floor(angle / span));
        activate(items[index], index);
        setSummoned(false);
        return true;
      }
      return false;
    };
    const move = (event: PointerEvent) => {
      latestPointer.current = { x: event.clientX, y: event.clientY };
      if (writing) updateProximity(event.clientX, event.clientY);
      const gesture = liftGesture.current;
      if (gesture?.id === event.pointerId) {
        const dx = event.clientX - gesture.startX;
        const dy = event.clientY - gesture.startY;
        const hubVerticalScrub = gesture.hubScrub && Math.abs(dy) >= SCRUB_THRESHOLD;
        if (!gesture.active && (Math.hypot(dx, dy) >= LIFT_MOVE_CANCEL_PX || hubVerticalScrub)) {
          cancelLift(gesture);
        } else if (gesture.active) {
          const maxTop = topSafeEdge();
          const next = clampWheelPosition(
            { x: gesture.x + dx, y: Math.max(maxTop, gesture.y + dy) },
            { width: gesture.parent.clientWidth, height: gesture.parent.clientHeight },
            gesture.size,
          );
          gesture.current = next;
          setDragPos(next);
        }
      }

      const summonedStart = summonedGesture.current;
      if (summonedStart && (event.buttons || summonKeyHeld.current)) {
        const elapsed = Math.max(1, performance.now() - summonedStart.lastTime);
        summonedStart.speed = Math.hypot(event.clientX - summonedStart.lastX, event.clientY - summonedStart.lastY) / (elapsed / 1000);
        summonedStart.lastX = event.clientX;
        summonedStart.lastY = event.clientY;
        summonedStart.lastTime = performance.now();
      }
    };
    const up = (event: PointerEvent) => {
      const gesture = liftGesture.current;
      if (gesture?.id === event.pointerId) {
        window.clearTimeout(gesture.timer);
        liftGesture.current = null;
        if (gesture.active) {
          try {
            if (root.current?.hasPointerCapture?.(gesture.id)) root.current.releasePointerCapture(gesture.id);
          } catch {}
          const next = gesture.current;
          compactAnchor.current = null;
          setDragPos(null);
          setLifted(false);
          useInkStore.getState().setWheelPosition(next);
          suppressClick.current = true;
          if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
          suppressClickTimer.current = window.setTimeout(() => { suppressClick.current = false; }, 260);
        }
      }

      const summonedStart = summonedGesture.current;
      if (!summonedStart) return;
      summonedGesture.current = null;
      const fired = commitSummonedFlick(summonedStart, event.clientX, event.clientY);
      if (!fired && Math.hypot(event.clientX - summonedStart.x, event.clientY - summonedStart.y) < LIFT_MOVE_CANCEL_PX && event.target instanceof Element && !event.target.closest('[data-wheel-zone="pen-wheel"]')) {
        setSummoned(false);
      }
    };
    const positionSummonedWheel = (clientX: number, clientY: number) => {
      const element = root.current;
      const parent = element?.offsetParent;
      const parentRect = parent?.getBoundingClientRect();
      if (!(parent instanceof HTMLElement) || !parentRect) return;
      compactAnchor.current = null;
      const next = clampWheelPosition(
        { x: clientX - parentRect.left - wheelDiameter / 2, y: clientY - parentRect.top - wheelHeight / 2 },
        { width: parent.clientWidth, height: parent.clientHeight },
        { width: wheelDiameter, height: wheelHeight },
      );
      setCompact(false);
      useInkStore.getState().setWheelPosition(next);
    };
    const down = (event: PointerEvent) => {
      if ((!summoned && !summonKeyHeld.current) || event.button !== 0) return;
      const now = performance.now();
      summonedGesture.current = { x: event.clientX, y: event.clientY, time: now, lastX: event.clientX, lastY: event.clientY, lastTime: now, speed: 0 };
    };
    const keyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.key.toLowerCase() !== 'q' || event.repeat || event.isComposing ||
        (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'))) return;
      event.preventDefault();
      summonKeyHeld.current = true;
      const pointer = latestPointer.current;
      if (pointer) positionSummonedWheel(pointer.x, pointer.y);
      setSummoned(true);
      const now = performance.now();
      summonedGesture.current = pointer ? { x: pointer.x, y: pointer.y, time: now, lastX: pointer.x, lastY: pointer.y, lastTime: now, speed: 0 } : null;
      closeAllPopovers();
    };
    const keyUp = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'q') return;
      summonKeyHeld.current = false;
      const start = summonedGesture.current;
      const pointer = latestPointer.current;
      if (start && pointer) commitSummonedFlick(start, pointer.x, pointer.y);
      summonedGesture.current = null;
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    window.addEventListener('keydown', keyDown, true);
    window.addEventListener('keyup', keyUp, true);
    return () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('keydown', keyDown, true);
      window.removeEventListener('keyup', keyUp, true);
    };
  }, [writing, summoned, items, span, wheelDiameter, wheelHeight, closeAllPopovers]);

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
      const delta = dy + (previous?.active === active && now - previous.time <= WHEEL_BURST_MS ? previous.delta : 0);
      if (Math.abs(delta) < SLOT_WHEEL_THRESHOLD) {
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

    const attribute = target.closest('[data-hub-zone]')?.getAttribute('data-hub-zone');
    if (attribute === 'size' || attribute === 'opacity' || attribute === 'smoothing') {
      if (!controller.attributeAvailable[attribute]) return;
      const kind = display.mixedKind ? null : display.kind;
      const { min, max, step } = attributeRange(attribute, kind);
      const current = controller.readWheelBrush()[attribute];
      const previous = attributeWheel.current;
      const preciseStart = previous?.attribute === attribute && current === previous.value && now - previous.time <= WHEEL_BURST_MS
        ? previous.precise : current;
      const increment = attribute === 'size' ? Math.max(0.5, step) : 0.05;
      const precise = Math.max(min, Math.min(max, preciseStart + steps * increment));
      const value = clampAttribute(attribute, kind, precise);
      attributeWheel.current = { attribute, value, precise, time: now };
      controller.queueWheelPatch(value === current ? {} : { [attribute]: value });

      // Show preview ring briefly for size/opacity wheel scrolling
      if (attribute === 'size' || attribute === 'opacity') {
        setWheelRingAttr(attribute);
        if (wheelRingTimeout !== null) clearTimeout(wheelRingTimeout);
        setWheelRingTimeout(window.setTimeout(() => {
          setWheelRingAttr(null);
          setWheelRingTimeout(null);
        }, 450));
      }
      return;
    }

    if (!controller.colorAvailable || !target.closest('.rpw-orb')) return;
    if (colorOpen) {
      colorOrbWheel.current?.(input);
      return;
    }
    controller.flushWheelPatch();
    setPopover(null);
    openColor();
  });

  const wedges = items.map((item, index) => {
    const a0 = ARC_START + index * span;
    const a1 = a0 + span;
    const mid = (a0 + a1) / 2;
    const active = index === activeWheelSlotIndex;
    const [gx, gy] = polar(GLYPH_R, mid);
    const [lx, ly] = polar(LABEL_R, mid);
    // Display-only: very dark inks are lifted to a same-hue studio tone on dark wedges; the stored ink is untouched.
    const color = itemColor(item);
    const inkColor = color ? (darkSurface ? visibleInkOnDark(color) : legibleInkOnLight(color)) : undefined;
    const fill = active ? activeWedgeFill(item, darkSurface) : null;
    const size = item.type === 'brush' ? formatSize(item.preset.size, item.preset.kind) : null;
    const label = itemLabel(item);
    const applies = isEditingSelection && item.type === 'brush';
    return { item, index, active, node: <g key={item.slotId} role="button" tabIndex={0}
      className={`rpw-wedge-group rpw-wedge-${item.type}${active ? ' is-active' : ''}`} data-wheel-item={itemKey(item, index)}
      data-wheel-slot={index} data-slot-id={item.slotId} data-active-fill={fill?.fill} aria-label={applies ? `将「${label}」应用到选区` : label} aria-pressed={active}
      style={fill ? { color: fill.fg } : undefined}
      onClick={() => activate(item, index)} onKeyDown={svgButtonKeys(() => activate(item, index))}
      onContextMenu={(e) => { e.preventDefault(); toggleSlotConfigurator(index); }}>
      <title>{applies ? `应用到选区：${label}` : label}</title>
      <path className="rpw-wedge" d={annularSector(R_INNER, active ? R_ACTIVE : R_OUTER, a0, a1)}
        style={fill ? { fill: fill.fill, stroke: fill.stroke ?? fill.fill } : undefined} />
      {!active && inkColor && <path className="rpw-stripe" d={arc(COLOR_ARC_R, a0 + 2.2, a1 - 2.2)} style={{ stroke: inkColor }} />}
      <g className="rpw-glyph" transform={`translate(${gx} ${gy}) scale(0.76)`}><BrushStrokeGlyph item={item} displayColor={fill?.fg} darkSurface={darkSurface} /></g>
      {size && <text className="rpw-size font-mono-tabular" x={lx} y={ly} textAnchor="middle" dominantBaseline="central"
        style={fill ? { fill: fill.fg } : undefined}>{size}</text>}
    </g> };
  });
  // Paint the active wedge last so its expanded fill is never covered by neighbours.
  wedges.sort((a, b) => Number(a.active) - Number(b.active));

  const historyButton = (kind: 'undo' | 'redo') => {
    const enabled = kind === 'undo' ? canUndo : canRedo;
    const [a0, a1] = kind === 'undo' ? [182, 220] : [140, 178];
    const [ix, iy] = polar(R_HISTORY, (a0 + a1) / 2);
    const Icon = kind === 'undo' ? Undo2 : Redo2;
    const label = kind === 'undo' ? '撤销' : '重做';
    const run = () => {
      if (!enabled) return;
      const state = useInkStore.getState();
      if (kind === 'undo') state.undo(historyTarget);
      else state.redo(historyTarget);
    };
    return <g role="button" tabIndex={enabled ? 0 : -1} aria-label={label} aria-disabled={!enabled}
      className={`rpw-history${enabled ? '' : ' is-disabled'}`} data-wheel-history={kind} onClick={run} onKeyDown={svgButtonKeys(run)}>
      <title>{kind === 'undo' ? '撤销 (Ctrl+Z)' : '重做 (Ctrl+Y)'}</title>
      {/* Invisible hit area only — the matte arrow floats on the ring without a button shell. */}
      <path className="rpw-history-hit" d={annularSector(R_INNER, R_OUTER, a0, a1)} />
      <Icon className="rpw-history-icon" x={ix - 8} y={iy - 8} width={16} height={16} strokeWidth={2.3} />
    </g>;
  };

  const orbStyle: React.CSSProperties = display.mixedColor ? {} : { ['--rpw-orb' as string]: display.color, ['--rpw-orb-alpha' as string]: String(display.opacity) };
  const isWriting = writing;
  const dockStyle = position ? { left: position.x, top: position.y }
    : handedness === 'left' || rightFallback ? { right: DEFAULT_INSET, bottom: DEFAULT_INSET }
      : { left: defaultLeft, bottom: DEFAULT_INSET };
  const style: React.CSSProperties = { ...dockStyle, width: visualDiameter, height: visualHeight };
  const badgeBelow = Boolean(position && position.y < 40);
  const side = anchor && window.innerWidth - anchor.right >= anchor.left ? 'right' : 'left';
  const panelPlace = (w: number, h: number) => anchor ? placeBeside(anchor, w, h) : { left: PANEL_GAP, top: PANEL_GAP };
  const panelKey = `${positionKey}|${anchor?.left ?? 0},${anchor?.top ?? 0}`;
  const scrubOpen = popover === 'size' || popover === 'opacity' || popover === 'smoothing' ? popover : null;

  function toggleCompact(): void {
    const element = root.current;
    const parent = element?.offsetParent;
    const rect = element?.getBoundingClientRect();
    const parentRect = parent?.getBoundingClientRect();
    if (!(parent instanceof HTMLElement) || !rect || !parentRect) return;
    const nextCompact = !compact;
    const parentSize = { width: parent.clientWidth, height: parent.clientHeight };
    const currentPos = { x: Math.round(rect.left - parentRect.left), y: Math.round(rect.top - parentRect.top) };
    let nextPosition: WheelPosition;
    if (!nextCompact) {
      const expandedSize = { width: wheelDiameter, height: wheelHeight };
      nextPosition = clampWheelPosition({
        x: currentPos.x + (compactDiameter - wheelDiameter) / 2,
        y: Math.max(topSafeEdge(), currentPos.y + (compactDiameter - wheelHeight) / 2),
      }, parentSize, expandedSize);
      compactAnchor.current = { compactPos: currentPos, expandedPos: nextPosition };
    } else {
      const compactSize = { width: compactDiameter, height: compactDiameter };
      const remembered = compactAnchor.current;
      if (remembered
        && Math.abs(currentPos.x - remembered.expandedPos.x) <= 1
        && Math.abs(currentPos.y - remembered.expandedPos.y) <= 1) {
        nextPosition = clampWheelPosition(remembered.compactPos, parentSize, compactSize);
      } else {
        nextPosition = clampWheelPosition({
          x: currentPos.x + (rect.width - compactDiameter) / 2,
          y: currentPos.y + (rect.height - compactDiameter) / 2,
        }, parentSize, compactSize);
      }
      compactAnchor.current = null;
    }
    setCompact(nextCompact);
    closeAllPopovers();
    setEditingSlotIndex(null);
    useInkStore.getState().setWheelPosition(nextPosition);
  }

  // Outer concentric preview ring visibility — only show for size/opacity, NOT smoothing
  const ringActiveAttr = scrubTip?.attribute ?? wheelRingAttr ?? scrubOpen;
  const showPreviewRing = ringActiveAttr === 'size' || ringActiveAttr === 'opacity';

  // Read active canvas zoom for preview ring
  const activeZoom = (() => {
    if (!getCanvasCamera || !activeTarget) return 1;
    const cam = getCanvasCamera(activeTarget);
    if (cam) return cam.zoom;
    if (historyTarget && getCanvasCamera) {
      const histCam = getCanvasCamera(historyTarget);
      if (histCam) return histCam.zoom;
    }
    return 1;
  })();

  // ── Unified slot configurator ──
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
  return <LiquidSurface as="div" ref={root} tier={compact ? 'control' : 'lens'} bucket={compact ? 'lg-refract-orb' : 'lg-refract-compass'} darkTone={darkSurface}
    className={`rpw-root${isWriting ? ' is-writing' : ''}${dragPos ? ' is-dragging' : ''}${lifted ? ' is-lifted' : ''}`} style={style}
    data-ink-pen-ui="wheel" data-wheel-zone="pen-wheel" data-editing-selection={isEditingSelection ? 'true' : undefined}
    data-summoned={summoned ? 'true' : undefined} data-default-sidebar-dock={defaultSidebarDock ? 'true' : undefined}
    onPointerDownCapture={(event) => { resetWheelInput(); beginLift(event); }} onClickCapture={onWheelClickCapture}
    role="toolbar" aria-label="环形笔轮">
    {compact ? <button type="button" className="rpw-compact-orb" aria-label="展开环形笔轮" onClick={toggleCompact}>
      <span className="rpw-orb-fill" style={orbStyle} aria-hidden="true" />
      <span className="rpw-compact-tip" aria-hidden="true">
        <svg viewBox="-16 -16 32 32" width="24" height="24" aria-hidden="true">
          <BrushStrokeGlyph item={items[activeWheelSlotIndex] ?? items[0]}
            displayColor={display.mixedColor ? '#FFFFFF' : contrastTextColor(display.color)} />
        </svg>
      </span>
    </button> : <>
    {isEditingSelection && <SelectionBadge count={controller.selectionCount} className={`rpw-badge${badgeBelow ? ' is-below' : ''}`} />}
    <svg ref={svgRef} className="rpw-svg" viewBox={`0 0 ${WHEEL_VIEW} ${WHEEL_VIEW}`}
      width={Math.round(240 * uiScale)} height={Math.round(240 * uiScale)} style={{ width: wheelDiameter, height: wheelDiameter }}>
      <circle className="rpw-base" cx={C} cy={C} r={R_OUTER} />
      {wedges.map((wedge) => wedge.node)}
      {historyButton('undo')}
      {historyButton('redo')}
    </svg>
    <div className={`rpw-hub${isEditingSelection ? ' is-editing' : ''}`} style={{ width: hubDiameter, height: hubDiameter, left: (wheelDiameter - hubDiameter) / 2, top: (wheelDiameter - hubDiameter) / 2 }}
      >
      {/* Hub 3-sector highlight background */}
      <svg viewBox="0 0 124 124" width="100%" height="100%" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
        {/* Size sector: top (-150° to -30°) — 120° span */}
        <path d={hubSector(21, 62, -150, -30)}
          fill={popover === 'size' || scrubTip?.attribute === 'size' ? (darkSurface ? 'rgba(255,255,255,0.13)' : 'rgba(35,48,70,0.09)')
            : hoveredZone === 'size' && !scrubTip && !popover ? (darkSurface ? 'rgba(255,255,255,0.08)' : 'rgba(35,48,70,0.055)') : 'transparent'}
          className="transition-all duration-200" />
        {/* Opacity sector: bottom-right (-30° to 90°) — 120° span */}
        <path d={hubSector(21, 62, -30, 90)}
          fill={popover === 'opacity' || scrubTip?.attribute === 'opacity' ? (darkSurface ? 'rgba(255,255,255,0.13)' : 'rgba(35,48,70,0.09)')
            : hoveredZone === 'opacity' && !scrubTip && !popover ? (darkSurface ? 'rgba(255,255,255,0.08)' : 'rgba(35,48,70,0.055)') : 'transparent'}
          className="transition-all duration-200" />
        {/* Smoothing sector: bottom-left (90° to 210°) — 120° span */}
        <path d={hubSector(21, 62, 90, 210)}
          fill={popover === 'smoothing' || scrubTip?.attribute === 'smoothing' ? (darkSurface ? 'rgba(255,255,255,0.13)' : 'rgba(35,48,70,0.09)')
            : hoveredZone === 'smoothing' && !scrubTip && !popover ? (darkSurface ? 'rgba(255,255,255,0.08)' : 'rgba(35,48,70,0.055)') : 'transparent'}
          className="transition-all duration-200" />
        {/* Sector divider hairlines along 3 boundary angles: -150°, -30°, 90° */}
        {([-150, -30, 90] as const).map((angle) => {
          const [x1, y1] = hubPolar(22, angle);
          const [x2, y2] = hubPolar(62, angle);
          return <line key={angle} x1={x1} y1={y1} x2={x2} y2={y2}
            stroke={darkSurface ? 'rgba(255,255,255,0.10)' : 'rgba(60,54,32,0.14)'} strokeWidth="0.5" />;
        })}
      </svg>

      {(['size', 'smoothing', 'opacity'] as const).map((attribute) => <HubZone key={attribute} attribute={attribute} controller={controller}
        disabled={!controller.attributeAvailable[attribute]} open={popover === attribute}
        onTap={() => togglePopover(attribute)} onScrub={(value) => setScrubTip(value === null ? null : { attribute, value })}
        onHoverChange={(hovered) => setHoveredZone(hovered ? attribute : null)} />)}
      <button type="button" className={`rpw-orb${display.mixedColor ? ' is-mixed' : ''}${display.opacity < 1 || scrubTip?.attribute === 'opacity' || scrubOpen === 'opacity' ? ' is-translucent' : ''}${colorOpen ? ' is-open' : ''}`}
        style={{ ...orbStyle, width: orbDiameter, height: orbDiameter, left: (hubDiameter - orbDiameter) / 2, top: (hubDiameter - orbDiameter) / 2 }} aria-label="展开放射专业色轮" aria-expanded={colorOpen} disabled={!controller.colorAvailable}
        title={display.mixedColor ? '混合颜色 · 展开放射专业色轮' : `${display.color} · 展开放射专业色轮`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => { setPopover(null); openColor(!colorOpen); }}>
        <span className="rpw-orb-fill" aria-hidden="true" />
      </button>
      {scrubTip && <span className={`rpw-scrub-tip rpw-scrub-tip-${scrubTip.attribute} font-mono-tabular`} role="status">
        {formatAttribute(scrubTip.attribute, scrubTip.value, display.mixedKind ? null : display.kind)}</span>}
    </div>
    <button type="button" className="lg-control rpw-switcher rpw-menu" aria-label="更多工具与笔盒设置" title="更多工具与笔盒设置"
      data-glass-tone={darkSurface ? 'dark' : undefined}
      style={{ left: satelliteSide, top: satelliteTop, width: satelliteSize, height: satelliteSize }}
      aria-expanded={popover === 'utility'} onClick={() => togglePopover('utility')}>
      <span className="lg-refract-backdrop" data-refract-bucket="orb" aria-hidden="true" />
      <LayoutGrid style={{ width: Math.round(14 * uiScale), height: Math.round(14 * uiScale) }} />
    </button>
    <button type="button" className="lg-control rpw-collapse" aria-label="折叠环形笔轮" title="折叠环形笔轮"
      data-glass-tone={darkSurface ? 'dark' : undefined}
      style={{ right: satelliteSide, top: satelliteTop, width: satelliteSize, height: satelliteSize }}
      onClick={toggleCompact}>
      <span className="lg-refract-backdrop" data-refract-bucket="orb" aria-hidden="true" />
      <ChevronDown style={{ width: Math.round(14 * uiScale), height: Math.round(14 * uiScale) }} />
    </button>

    {popover === 'detail' && <FloatingPanel place={panelPlace} placeKey={`${panelKey}|${editingSlotIndex ?? 'detail'}`}
      className="rpw-detail-panel max-h-[min(640px,calc(100dvh-96px))]" data-ink-pen-ui="wheel-detail"
      data-slot-index={editingItem ? String(editingSlotIndex) : undefined} role="dialog" aria-label={detailLabel}>
      {editingItem && editingSlotIndex !== null && !isEditingSelection && <WheelSlotHeader item={editingItem} index={editingSlotIndex}
        slotCount={items.length} darkSurface={darkSurface}
        brushDetail={Boolean(editingActiveSlot && editingItem.type === 'brush' && editingItem.preset.kind !== 'eraser')}
        activeSlot={editingActiveSlot}
        icon={editingItem.type === 'brush' && editingItem.preset.kind !== 'eraser' ? undefined : headerIcon(editingItem, darkSurface)}
        title={editingItem.type === 'tool' ? toolLabels[editingItem.tool] : editingItem.type === 'brush' && editingItem.preset.kind === 'eraser' ? '橡皮擦' : undefined}
        onRename={(name) => { if (editingItem.type === 'brush') useInkStore.getState().updateBrushSlot(editingItem.preset.id, { name }); }}
        onMove={(from, to) => useInkStore.getState().moveWheelSlot(from, to)} onDone={() => setPopover(null)} />}
      {editingItem && editingSlotIndex !== null && !isEditingSelection && <WheelSlotPicker item={editingItem} index={editingSlotIndex} clipAvailable={clipAvailable} />}
      {brushDetail
        ? <BrushDetailPanel controller={controller} showAttributes={isEditingSelection} hideBrushKind={Boolean(editingItem && !isEditingSelection)}
          hideHeader={Boolean(editingItem && !isEditingSelection)} insetCard={Boolean(editingItem && !isEditingSelection)} onDone={() => setPopover(null)} />
        : toolParameters ? <WheelToolParameters tool={toolParameters} hideHeader={Boolean(editingItem && !isEditingSelection)} onDone={() => setPopover(null)} />
          : toolTip && <div className="rpw-param-card rpw-tool-tip-card"><p className="rpw-tool-tip m-0 text-[length:var(--ink-fs-xs)] leading-snug text-[var(--ink-text-secondary)]">{toolTip}</p></div>}
      {editingItem && !isEditingSelection && <p className="mt-2.5 m-0 text-[10.5px] leading-snug text-[var(--ink-text-muted)]">再次点击当前笔位可打开 / 关闭此面板。</p>}
    </FloatingPanel>}
    {scrubOpen && center && controller.attributeAvailable[scrubOpen] && <ConceptsParamDrawer
      attribute={scrubOpen}
      controller={controller}
      wheelCenter={center}
      hubRadius={hubRadius}
      uiScale={uiScale * WHEEL_VIEW / 240}
      onClose={() => setPopover(null)} />}
    {popover === 'utility' && <FloatingPanel place={panelPlace} placeKey={panelKey} className="w-[256px] p-2"
      data-ink-pen-ui="wheel-utility" role="menu" aria-label="更多工具与笔盒设置">
      <ToolSetsSection />
      <div className="my-1 h-px bg-[var(--ink-border)]" />
      <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium text-[var(--ink-text-muted)]">手写求值</div>
      <MathModeSwitch />
      <div className="my-1 h-px bg-[var(--ink-border)]" />
      <UtilityRow icon={PanelBottom} label="切换胶囊笔条" onClick={() => { closeAllPopovers(); useInkStore.getState().setPenBoxStyle('capsule'); }} />
      <UtilityRow icon={RotateCcw} label="重置笔轮槽位" onClick={() => { useInkStore.getState().resetWheelSlots(); closeAllPopovers(); }} />
      <UtilityRow icon={LocateFixed} label="重置笔轮位置" onClick={() => { compactAnchor.current = null; useInkStore.getState().setWheelPosition(null); closeAllPopovers(); }} />
    </FloatingPanel>}
    {showPreviewRing && center && createPortal(<svg style={{ position: 'fixed', inset: 0, width: '100vw', height: '100vh', overflow: 'visible', pointerEvents: 'none', zIndex: 35 }}
      data-preview-ring="true"
      data-ring-cx={center.x.toFixed(2)}
      data-ring-cy={center.y.toFixed(2)}
      data-ring-r={Math.round(188 * uiScale)}
      data-ring-stroke-width={(Math.max(0.75, display.size * activeZoom)).toFixed(2)}
      data-ring-opacity={display.opacity.toFixed(2)}>
      <circle
        cx={center.x}
        cy={center.y}
        r={Math.round(188 * uiScale)}
        fill="none"
        stroke={display.kind === 'eraser' ? 'rgba(90, 96, 112, 0.5)' : (display.mixedColor ? preset.color : display.color)}
        strokeWidth={Math.max(0.75, display.size * activeZoom)}
        strokeOpacity={display.kind === 'eraser' ? 0.55 : display.opacity} />
      {display.kind === 'eraser' && <>
        <circle
          cx={center.x}
          cy={center.y}
          r={Math.round(188 * uiScale) + Math.max(0.75, display.size * activeZoom) / 2}
          fill="none"
          stroke="rgba(90, 96, 112, 0.35)"
          strokeWidth={1}
          strokeDasharray="4 4"
          opacity={0.6} />
        <circle
          cx={center.x}
          cy={center.y}
          r={Math.round(188 * uiScale) - Math.max(0.75, display.size * activeZoom) / 2}
          fill="none"
          stroke="rgba(90, 96, 112, 0.35)"
          strokeWidth={1}
          strokeDasharray="4 4"
          opacity={0.6} />
      </>}
    </svg>, document.body)}
    {colorOpen && center && createPortal(<RadialColorWheel color={display.mixedColor ? preset.color : display.color} recentColors={recentColors}
      isEditingSelection={isEditingSelection} anchorRect={anchor} preferredSide={side}
      concentricCenter={center} wheelInputRef={registerColorOrbWheel}
      onSelectColor={controller.applyColor} onPreviewColor={controller.previewColor}
      onClose={() => openColor(false)} />, document.body)}
    </>}
  </LiquidSurface>;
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
