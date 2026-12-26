import type * as React from 'react';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Feather, LayoutGrid, PanelBottom, Pencil, Plus, RotateCcw, Trash2, Undo2, Wrench, type LucideIcon } from 'lucide-react';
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
  MONOCHROME_LENS_RAMP, PRISM_ANGLE_MAX, PRISM_ANGLE_MIN, buildInkLensGradient, normalizeHex, prismAngleForColor,
  prismColorAtAngle, relativeLuminance, resolveQuickInks, rgbToHex, sameHex, visibleInkOnDark,
} from './colorWheelPalette';
import {
  FloatingPanel, SelectionBadge, ShapeGlyph,
  brushLabels, localizeBrushName, penKinds, placeBeside, shapeLabels, useDarkPenSurface, engineeringModes, type PenKind,
} from './penBoxShared';
import { progressToValue, valueToProgress } from './penSliderScale';
import { usePenBoxController, useRadialWheelInput, attributeRange, clampAttribute, formatSize, useOutsideDismiss,
  type PenBoxController, type ScrubAttribute, type ShapeColorChannel,
} from './usePenBoxController';
import { useRegisterPenBoxVisible } from './penBoxVisibility';
import {
  ORBITAL_GEOMETRY as orbit, ORBITAL_ORIENTATIONS, PEN_WHEEL_DRAG_THRESHOLD,
  applyViewportGuard, clampOrbCenter, computeOrbitalExtent, computeOrbitalRects, loadStoredWheelAnchor,
  mirrorStoredAnchor, orbitalArc, orbitalPosition as position, orbitalRibbon, orbitalSpectrum,
  orbitalSelectionBadgeAnchor, orbitalSelectionBadgeWidth,
  projectOrbitalAngle, resolveStoredAnchor, saveStoredWheelAnchor, selectOrbitalOrientation, snapOrbCenterToEdges,
  type OrbitalMode, type OrbitalOrientation, type OrbitalSelectionGeometry, type SafeBounds, type StoredWheelAnchor,
} from './orbitalOrientation';
import { publishPenWheelObstacle } from './penWheelGeometryBus';
import './radialWheel.css';

export { ORBITAL_GEOMETRY, orbitalArc, orbitalPoint, orbitalRibbon, orbitalSpectrum, projectOrbitalAngle } from './orbitalOrientation';

export type WheelItem =
  | { type: 'brush'; slotId: string; preset: BrushPreset }
  | { type: 'shape'; slotId: string; shapeConfig: ShapeToolConfig }
  | { type: 'tool'; slotId: string; tool: WheelToolKind; label: string; laserConfig?: LaserToolConfig; eraserMode?: 'stroke' | 'partial' };

export const toolLabels: Record<WheelToolKind, string> = {
  'eraser': '橡皮擦',
  'select-lasso': '自由套索',
  'select-rect': '框选',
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
    return { type: 'tool', slotId: slot.slotId, tool: slot.tool, label: toolLabels[slot.tool], laserConfig: slot.laserConfig, eraserMode: slot.eraserMode };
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

type Ribbon = { radius: number; width: number; start: number; end: number };

const ribbons = {
  tools: { radius: orbit.tools, width: 58, start: 5, end: 85 },
  quick: { radius: orbit.quick, width: 64, start: 12, end: 78 },
  prism: { radius: orbit.prism, width: 10.5, start: 5, end: 85 },
  selection: { radius: orbit.selectionKind, width: 44, start: 11, end: 83 },
  detail: { radius: orbit.subArc, width: 54, start: 5, end: 85 },
  categories: { radius: orbit.outerArc, width: 46, start: 63.5, end: 80.5 },
};

function ribbonPadding({ radius, width }: Ribbon) {
  return Math.max(0, Math.ceil(radius + width / 2 - (orbit.expandedStage - orbit.originOffset) + 24));
}

const RibbonBackdrop = memo(function RibbonBackdrop({ orientation, base, inner, outer }: {
  orientation: OrbitalOrientation; base: Ribbon; inner?: Ribbon; outer?: Ribbon;
}) {
  const spec = ORBITAL_ORIENTATIONS[orientation];
  const visible = [base, inner, outer].filter((shape): shape is Ribbon => !!shape);
  const pad = Math.max(...visible.map(ribbonPadding));
  const paths = visible.map(({ radius, width, start, end }) => orbitalRibbon(radius, width, start, end, orientation, pad));
  return <div className="orb-layer orb-ribbon-backdrop" aria-hidden="true" style={{
    inset: -pad, width: spec.planeW + pad * 2, height: spec.planeH + pad * 2,
    '--orb-ribbons-clip': `path("${paths.join(' ')}")`, '--orb-base-clip': `path("${paths[0]}")`,
  } as React.CSSProperties} />;
});

function trackRibbonMotion(event: React.TransitionEvent<HTMLDivElement>) {
  if (event.target !== event.currentTarget || event.nativeEvent.propertyName !== 'transform') return;
  event.currentTarget.toggleAttribute('data-moving', event.type === 'transitionrun');
}

const GlassRibbon = memo(function GlassRibbon({ shape, orientation }: { shape: Ribbon; orientation: OrbitalOrientation }) {
  const { radius, width, start, end } = shape;
  const shine = useId();
  const spec = ORBITAL_ORIENTATIONS[orientation];
  const pad = ribbonPadding(shape);
  const boxW = spec.planeW + pad * 2;
  const boxH = spec.planeH + pad * 2;
  const path = orbitalRibbon(radius, width, start, end, orientation, pad);
  const innerPath = orbitalRibbon(radius, width - 2, start, end, orientation, pad);
  const shadowCutout = `path(evenodd, "M0 0H${boxW}V${boxH}H0Z ${path}")`;
  const layers = <>
    <div className="orb-layer" style={{ clipPath: shadowCutout }}>
      <svg className="orb-layer orb-shadow" aria-hidden="true">
        <path d={path} className="orb-key-shadow" />
        <path d={path} className="orb-contact-shadow" />
      </svg>
    </div>
    <div className="orb-layer orb-ribbon" style={{ clipPath: `path("${path}")` }} />
    <svg className="orb-layer" aria-hidden="true">
      <defs><mask id={shine} maskUnits="userSpaceOnUse" x="0" y="0" width={boxW} height={boxH}>
        <path d={innerPath} fill="white" />
        <path d={innerPath} fill="black" transform="translate(0 1)" />
      </mask></defs>
      <path d={path} stroke="var(--workspace-glass-edge)" />
      <path d={innerPath} fill="var(--workspace-glass-highlight)" mask={`url(#${shine})`} />
    </svg>
  </>;
  if (!pad) return layers;
  return <div className="orb-ribbon-bounds" style={{ position: 'absolute', inset: -pad, width: boxW, height: boxH, pointerEvents: 'none' }}>
    {layers}
  </div>;
});

function Prism({ orientation, angle }: { orientation: OrbitalOrientation; angle: number }) {
  const filament = {
    backgroundImage: orbitalSpectrum(orientation),
    clipPath: `path("${orbitalRibbon(orbit.prism, 4.5, PRISM_ANGLE_MIN, PRISM_ANGLE_MAX, orientation)}")`,
  };
  const focus = position(orbit.prism, angle, orientation);
  const center = `${focus.left}px ${focus.top}px`;
  return <>
    <GlassRibbon shape={ribbons.prism} orientation={orientation} />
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

function OrbitalRail({ attribute, orientation, controller, hue, changeHue, scale, open }: {
  attribute: ScrubAttribute | 'hue'; orientation: OrbitalOrientation; controller: PenBoxController;
  hue: number; changeHue(angle: number | null, commit: boolean): void; scale: number; open: boolean;
}) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; stop(): void; cancel(): void } | null>(null);
  const { display } = controller;
  const isHue = attribute === 'hue';
  const kind = display.mixedKind ? null : display.kind;
  const radius = isHue ? orbit.prism : orbit[attribute];
  const spec = ORBITAL_ORIENTATIONS[orientation];
  const [start, end] = isHue ? [PRISM_ANGLE_MIN, PRISM_ANGLE_MAX] : spec.sliderRange;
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
  const update = (event: Pick<PointerEvent, 'clientX' | 'clientY'>, commit: boolean) => {
    const stage = track.current?.closest('.rpw-stage');
    if (!stage) return;
    const degrees = projectOrbitalAngle(event.clientX, event.clientY, stage.getBoundingClientRect(), scale, orientation, start, end);
    setValue(isHue ? degrees : progressToValue(attribute, kind, (end - degrees) / (end - start)), commit);
  };
  const updateRef = useRef(update);
  updateRef.current = update;
  useLayoutEffect(() => {
    if (!open || disabled) drag.current?.cancel();
    return () => drag.current?.cancel();
  }, [open, disabled]);
  const move = (event: PointerEvent) => {
    if (drag.current?.pointerId === event.pointerId) updateRef.current(event, false);
  };
  const finish = (event: PointerEvent, commit: boolean) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (commit) {
      current.stop();
      updateRef.current(event, true);
    } else current.cancel();
  };
  const startDrag = (event: React.PointerEvent<SVGPathElement>) => {
    const anchor = track.current;
    if (!anchor || !open || disabled || drag.current || event.button > 0) return;
    event.preventDefault();
    const { pointerId } = event;
    const outsideAnchor = (target: EventTarget | null) => !(target instanceof Node && anchor.contains(target));
    const fallbackMove = (event: PointerEvent) => { if (outsideAnchor(event.target)) move(event); };
    const fallbackUp = (event: PointerEvent) => { if (outsideAnchor(event.target)) finish(event, true); };
    const fallbackCancel = (event: PointerEvent) => { if (outsideAnchor(event.target)) finish(event, false); };
    const stop = () => {
      drag.current = null;
      window.removeEventListener('pointermove', fallbackMove, true);
      window.removeEventListener('pointerup', fallbackUp, true);
      window.removeEventListener('pointercancel', fallbackCancel, true);
      window.removeEventListener('blur', cancel);
      try {
        if (anchor.hasPointerCapture?.(pointerId) !== false) anchor.releasePointerCapture?.(pointerId);
      } catch {
        // Cancellation or removal may have already cleared capture.
      }
    };
    const cancel = () => {
      stop();
      if (isHue) changeHue(null, false);
      else controller.commitScrub(attribute, null);
    };
    drag.current = { pointerId, stop, cancel };
    window.addEventListener('pointermove', fallbackMove, true);
    window.addEventListener('pointerup', fallbackUp, true);
    window.addEventListener('pointercancel', fallbackCancel, true);
    window.addEventListener('blur', cancel);
    try {
      anchor.setPointerCapture?.(pointerId);
    } catch {
      // The window listeners also cover environments without pointer capture.
    }
    update(event, false);
  };
  const path = orbitalArc(radius, start, end, orientation);
  const label = position(radius, end, orientation);
  return <div ref={track} className={`orb-track${disabled ? ' is-disabled' : ''}`}
    onPointerMove={(event) => move(event.nativeEvent)}
    onPointerUp={(event) => finish(event.nativeEvent, true)}
    onPointerCancel={(event) => finish(event.nativeEvent, false)}
    onLostPointerCapture={(event) => finish(event.nativeEvent, false)}>
    <svg className="orb-layer" strokeLinecap="round">
      {!isHue && <>
        <path d={path} stroke="var(--orb-rail)" strokeWidth="3" />
        <path d={orbitalArc(radius, angle, end, orientation)} stroke="var(--orb-fill)" strokeWidth="3" />
      </>}
      <path className="orb-rail-hit" d={path} strokeWidth="24" data-orbital-slider={attribute} data-radius={radius}
        role="slider" tabIndex={disabled ? -1 : 0} aria-label={labels[attribute]} aria-disabled={disabled}
        aria-valuenow={value} aria-valuemin={range.min} aria-valuemax={range.max} aria-valuetext={text}
        onPointerDown={startDrag}
        onKeyDown={(event) => {
          if (!open || disabled) return;
          const delta = event.key === 'ArrowUp' || event.key === 'ArrowRight' ? 1
            : event.key === 'ArrowDown' || event.key === 'ArrowLeft' ? -1 : 0;
          if (!delta && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          event.stopPropagation();
          setValue(delta ? value + delta * range.step : event.key === 'Home' ? range.min : range.max, true);
        }} />
    </svg>
    {!isHue && <>
      <i className="orb-at orb-knob" style={position(radius, angle, orientation)} />
      <span className="orb-value" style={{ top: label.top - 7,
        ...(spec.labelAlign === 'right' ? { right: spec.planeW - label.left + 10 } : { left: label.left + 10 }) }}>
        {labels[attribute]}<output>{text}</output>
      </span>
    </>}
  </div>;
}

function pigment(color: string): React.CSSProperties {
  return { ['--pigment' as string]: color };
}

function ExpandedOrbits({ orientation, controller, scale, onPick, open }: {
  orientation: OrbitalOrientation; controller: PenBoxController; scale: number; onPick(): void; open: boolean;
}) {
  const { display, colorAvailable, applyColor, previewColor, isEditingSelection } = controller;
  const [source, setSource] = useState<{ base: string; angle: number; selection: string } | null>(null);
  const [monochrome, setMonochrome] = useState(false);
  const current = source && sameHex(source.selection, display.color) ? source : null;
  const base = current?.base ?? display.color;
  const hue = current?.angle ?? prismAngleForColor(base);
  const changeHue = (angle: number | null, commit: boolean) => {
    if (angle === null) return previewColor(null);
    setMonochrome(false);
    const hex = prismColorAtAngle(angle);
    setSource({ angle, base: hex, selection: hex });
    if (commit || !isEditingSelection) applyColor(hex);
    else previewColor(hex);
  };
  const railProps = { orientation, controller, scale, hue, changeHue, open };
  const ramp = monochrome ? [...MONOCHROME_LENS_RAMP] : buildInkLensGradient(base);
  return <div className="orb-expanded" data-open={open} aria-hidden={!open} inert={!open ? true : undefined}>
    {attributes.map((attribute) => <OrbitalRail key={attribute} attribute={attribute} {...railProps} />)}
    <div className={colorAvailable ? undefined : 'is-disabled'}>
      <Prism orientation={orientation} angle={hue} />
      <OrbitalRail attribute="hue" {...railProps} />
      {ramp.map((hex, index) => {
        const chosen = !display.mixedColor && sameHex(display.color, hex);
        return <button key={index} type="button" className={`orb-at orb-lens${chosen ? ' is-chosen' : ''}`}
          data-orbital-lens={hex} aria-label={hex} title={hex} aria-pressed={chosen} disabled={!colorAvailable}
          style={{ ...position(orbit.lenses, 84.5 - index * 9, orientation), ...pigment(hex), ['--orb-stagger' as string]: index }}
          onClick={() => { setSource({ base, angle: hue, selection: hex }); applyColor(hex); }}><i /></button>;
      })}
      <button type="button" className={`orb-at orb-glass orb-monochrome${monochrome ? ' is-chosen' : ''}`}
        data-orbital-monochrome="true" aria-label="中性黑白灰" aria-pressed={monochrome}
        style={{ ...position(orbit.lenses, 13, orientation), ['--orb-stagger' as string]: 8 }}
        onClick={() => setMonochrome((value) => !value)}><i className="orb-monochrome-core" /></button>
      <button type="button" className="orb-at orb-glass orb-eyedropper"
        aria-label="画布吸管取色" data-orbital-eyedropper="true" style={{ ...position(orbit.lenses, 5.5, orientation), ['--orb-stagger' as string]: 9 }} disabled={!colorAvailable} onClick={onPick}>
        <OrbitalToolGlyph kind="eyedropper" />
      </button>
    </div>
    {open && isEditingSelection && controller.hasHandwritingSelection && <div
      role="group" aria-label="选区笔型" data-orbital-selection-kinds="true">
      <GlassRibbon shape={ribbons.selection} orientation={orientation} />
      {detailBrushKinds.map((kind, index) => <button key={kind} type="button"
        className="orb-at orb-glass orb-outer-bead" data-selection-brush-kind={kind}
        aria-label={brushLabels[kind]} aria-pressed={!display.mixedKind && display.kind === kind}
        style={position(orbit.selectionKind, 80 - index * 11, orientation)} onClick={() => controller.applyKind(kind)}>
        <OrbitalToolGlyph kind={kind} size={14} /><span>{detailShortLabels[kind]}</span>
      </button>)}
    </div>}
  </div>;
}

function useOrbitalLayout(root: React.RefObject<HTMLDivElement | null>, detailOpen: boolean,
  { isWriting, subscribeWriting }: Pick<ReturnType<typeof useCanvasInteraction>, 'isWriting' | 'subscribeWriting'>,
  selectionKindVisible: boolean) {
  const baseScale = normalizeUiScale(useInkStore((state) => state.themeSettings.uiScale)) / 100;
  const [layout, setLayout] = useState(() => ({
    left: 0, right: 0, top: 0, bottom: 0, width: window.innerWidth, height: window.innerHeight,
    viewportLeft: 0, viewportTop: 0, safeLeft: 0, safeRight: 0, safeBottom: 0,
    scale: baseScale, dockScale: baseScale, narrow: false,
  }));
  useLayoutEffect(() => {
    const workspace = root.current?.offsetParent ?? root.current?.closest('.ink-workspace');
    if (!(workspace instanceof HTMLElement)) return;
    const selector = '#workspace-explorer, .video-workspace, .video-controls, .web-pane-workspace';
    const header = workspace.closest('.ink-app')?.querySelector('.ink-top-bar') ?? document.querySelector('.ink-top-bar');
    let panes: Element[] = [];
    let pendingMeasure = false;
    const measure = () => {
      if (isWriting()) {
        pendingMeasure = true;
        return;
      }
      pendingMeasure = false;
      const bounds = workspace.getBoundingClientRect();
      const width = workspace.clientWidth || bounds.width;
      const height = workspace.clientHeight || bounds.height;
      if (!width || !height) return;
      let top = Math.min(height, Math.max(0, (header?.getBoundingClientRect().bottom ?? bounds.top) - bounds.top));
      let left = 0;
      let right = 0;
      let bottom = 0;
      let safeLeft = 0;
      let safeRight = 0;
      let safeBottom = 0;
      for (const pane of panes) {
        const rect = pane.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.right <= bounds.left || rect.left >= bounds.left + width) continue;
        if (rect.bottom <= bounds.top || rect.top >= bounds.top + height) continue;
        const spansWidth = rect.left <= bounds.left + 8 && rect.right >= bounds.left + width - 8;
        if (spansWidth) {
          const spansHeight = rect.top <= bounds.top + top + 8 && rect.bottom >= bounds.top + height - 8;
          if (spansHeight) continue;
          const onBottom = rect.top + rect.height / 2 >= bounds.top + height / 2;
          if (onBottom) {
            const inset = Math.max(0, bounds.top + height - rect.top);
            bottom = Math.max(bottom, inset);
            safeBottom = Math.max(safeBottom, inset);
          } else {
            top = Math.max(top, Math.min(height, rect.bottom - bounds.top));
          }
          continue;
        }
        const onLeft = rect.left + rect.width / 2 < bounds.left + width / 2;
        const inset = onLeft ? rect.right - bounds.left : bounds.left + width - rect.left;
        if (rect.bottom > bounds.top + top) {
          if (onLeft) safeLeft = Math.max(safeLeft, inset);
          else safeRight = Math.max(safeRight, inset);
        }
        if (rect.bottom < bounds.top + height - orbit.expandedStage * baseScale) continue;
        if (onLeft) left = Math.max(left, inset);
        else right = Math.max(right, inset);
      }
      if (width - left - right < 96) {
        left = 0;
        right = 0;
      }
      if (width - safeLeft - safeRight < 96) {
        safeLeft = 0;
        safeRight = 0;
      }
      if (height - top - bottom < 96) bottom = 0;
      if (height - top - safeBottom < 96) safeBottom = 0;
      const fitSpan = Math.max(detailOpen ? 456 : 420, selectionKindVisible ? orbit.selectionKind + 22 + orbit.originOffset + 8 : 0);
      const horizontalPad = detailOpen ? 24 : 40;
      const scale = Math.max(.01, Math.min(baseScale, (width - left - right - horizontalPad) / fitSpan, (height - bottom - 64) / fitSpan));
      const dockScale = Math.max(.01, Math.min(baseScale, (width - safeLeft - safeRight - 40) / fitSpan, (height - top - safeBottom - 16) / fitSpan));
      const narrow = width - left - right < 400 * scale + 152;
      const next = { left, right, top, bottom, width, height, viewportLeft: bounds.left, viewportTop: bounds.top,
        safeLeft, safeRight, safeBottom, scale, dockScale, narrow };
      setLayout((current) => Object.keys(next).every((key) => current[key as keyof typeof next] === next[key as keyof typeof next])
        ? current : next);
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
    if (header) resize?.observe(header);
    mutations.observe(workspace, { childList: true, subtree: true, attributeFilter: ['style', 'class'] });
    workspace.addEventListener('transitionend', measure);
    window.addEventListener('resize', measure);
    const unsubscribe = subscribeWriting(() => {
      if (pendingMeasure && !isWriting()) measure();
    });
    return () => {
      unsubscribe();
      resize?.disconnect();
      mutations.disconnect();
      workspace.removeEventListener('transitionend', measure);
      window.removeEventListener('resize', measure);
    };
  }, [baseScale, detailOpen, selectionKindVisible, root, isWriting, subscribeWriting]);
  return layout;
}

type OrbCenter = { x: number; y: number };

function fitPositionedWheel(orientation: OrbitalOrientation, mode: OrbitalMode, bounds: SafeBounds, scale: number,
  selection: OrbitalSelectionGeometry) {
  const spec = ORBITAL_ORIENTATIONS[orientation];
  const extent = computeOrbitalExtent(orientation, mode, 1, selection);
  const width = Math.max(extent.maxX - extent.minX, spec.planeW === 600 && mode !== 'compact' ? spec.planeW : 0);
  const height = Math.max(extent.maxY - extent.minY, spec.planeH === 600 && mode !== 'compact' ? spec.planeH : 0);
  return Math.max(.01, Math.min(scale, (bounds.right - bounds.left - 16) / width, (bounds.bottom - bounds.top - 16) / height));
}

function ToolSlot({ item, index, count, active, orientation, onSelect, onConfigure }: {
  item: WheelItem; index: number; count: number; active: boolean; orientation: OrbitalOrientation;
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
    style={{ ...position(orbit.tools, angle, orientation), width: diameter, height: diameter }}
    onPointerDown={(event) => {
      held.current = false;
      if (event.button > 0) return;
      stop();
      timer.current = window.setTimeout(() => { held.current = true; onConfigure(); }, 420);
    }}
    onPointerLeave={stop} onPointerCancel={stop} onPointerUp={stop}
    onContextMenu={(event) => { event.preventDefault(); stop(); onConfigure(); }}
    onDoubleClick={(event) => { event.preventDefault(); onConfigure(); }}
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

type DetailArcProps = {
  item: WheelItem;
  index: number;
  orientation: OrbitalOrientation;
  darkSurface: boolean;
  clipAvailable: boolean;
  shapeColorChannel: ShapeColorChannel;
  onToggleShapeColorChannel(): void;
  onChoose(slot: WheelSlotInput): void;
};

const detailCategories = [['brushes', '画笔'], ['tools', '工具'], ['shape', '图形']] as const;
type DetailView = typeof detailCategories[number][0];
const detailViewForItem: Record<WheelItem['type'], DetailView> = { brush: 'brushes', tool: 'tools', shape: 'shape' };
const detailBrushKinds: readonly PenKind[] = ['gel', 'fountain', 'ballpoint', 'highlighter', 'pencil', 'engineering', 'neon'];
const BALLPOINT_FALLBACK_PRESET: BrushPreset = {
  id: 'ballpoint', name: '圆珠笔', kind: 'ballpoint', color: '#202124', size: 2.4, opacity: 1, smoothing: 0.28,
};
const detailTools: Array<WheelToolKind | 'shape'> = ['eraser', 'select-lasso', 'select-rect', 'clip', 'pan', 'note', 'laser', 'shape'];
const detailShortLabels: Record<WheelToolKind | PenKind | 'shape', string> = {
  gel: '签字', fountain: '钢笔', ballpoint: '圆珠', highlighter: '荧光', pencil: '铅笔', engineering: '工程', neon: '霓虹',
  eraser: '橡皮', 'select-lasso': '套索', 'select-rect': '框选', clip: '摘录', pan: '平移', note: '笔记', laser: '激光', shape: '图形',
};
const detailShapes = ['rect', 'rounded-rect', 'ellipse', 'line', 'arrow', 'triangle'] as const;
const detailShapeShort: Record<ShapeToolConfig['shapeKind'], string> = {
  rect: '矩形', 'rounded-rect': '圆角', ellipse: '椭圆', line: '直线', arrow: '箭头', triangle: '三角',
};
const detailFillModes = [['stroke', '仅描边', '描边'], ['fill', '仅实心', '实心'], ['both', '描边+实心', '双色']] as const;
const detailEraserModes = [['stroke', '整笔擦除', '整笔'], ['partial', '局部擦除', '局部']] as const;

function DetailArcOption({ kind, label, angle, orientation, selected, disabled, onClick }: {
  kind: WheelToolKind | PenKind | 'shape'; label: string; angle: number; orientation: OrbitalOrientation; selected: boolean; disabled?: boolean; onClick(): void;
}) {
  return <button type="button" className="orb-at orb-glass orb-subarc-option" aria-label={label} aria-pressed={selected} disabled={disabled}
    title={label} style={position(orbit.subArc, angle, orientation)} onClick={onClick}>
    <OrbitalToolGlyph kind={kind} size={18} />
    <span>{detailShortLabels[kind]}</span>
  </button>;
}

function OuterGlyph({ children }: { children: React.ReactNode }) {
  return <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

type OuterBeadProps = Pick<React.ComponentProps<'button'>, 'children' | 'aria-label' | 'aria-pressed' | 'aria-checked' | 'role' | 'onClick'> & {
  angle: number;
  orientation: OrbitalOrientation;
  category?: boolean;
  'data-orbital-shape-channel'?: ShapeColorChannel;
};

function OuterBead({ angle, orientation, category = false, ...props }: OuterBeadProps) {
  return <button {...props} type="button"
    className={`orb-at orb-glass orb-outer-bead${category ? ' orb-outer-category' : ''}`}
    data-orbital-outer={category ? 'category' : 'param'} style={position(orbit.outerArc, angle, orientation)} />;
}

const categoryGlyphs: Record<DetailView, React.ReactNode> = {
  brushes: <OrbitalToolGlyph kind="gel" size={14} />,
  tools: <Wrench size={14} strokeWidth={1.5} aria-hidden="true" />,
  shape: <OuterGlyph><rect x="1.25" y="1.25" width="7" height="7" rx="1.4" /><circle cx="9.6" cy="9.6" r="3.15" /></OuterGlyph>,
};

function parameterArc(start: number, end: number, label: string) {
  return { label, shape: { radius: orbit.outerArc, width: 46, start: start - .5, end: end + .5 } };
}

function OrbitalDetailArc({ item, index, orientation, darkSurface, clipAvailable, shapeColorChannel, onToggleShapeColorChannel, onChoose }: DetailArcProps) {
  const [view, setView] = useState<DetailView>(detailViewForItem[item.type]);
  useEffect(() => setView(detailViewForItem[item.type]), [index, item.type]);
  const currentKind = item.type === 'brush' ? item.preset.kind : item.type === 'tool' ? item.tool : 'shape';
  const brush = item.type === 'brush' ? item.preset : undefined;
  const shape = item.type === 'shape' ? item.shapeConfig : useInkStore.getState().shapeConfig;
  const hasMask = shape.shapeKind !== 'line' && shape.shapeKind !== 'arrow';
  const hasChannel = shape.fillMode === 'both';
  const channelAngle = hasMask ? 10 : 18;
  const parameters = useMemo(() => {
    if (view === 'shape') return parameterArc(hasChannel ? channelAngle : hasMask ? 18 : 26, 42, '图形样式');
    if (view === 'brushes' && currentKind === 'engineering') return parameterArc(18, 34, '工程笔样式');
    if (view === 'tools' && currentKind === 'eraser') return parameterArc(22, 30, '橡皮擦模式');
  }, [view, currentKind, hasChannel, channelAngle, hasMask]);
  const selectBrush = (kind: PenKind) => {
    const preset = (brush?.kind === kind ? brush : useInkStore.getState().brushSlots.find((preset) => preset.kind === kind))
      ?? defaultBrushes.find((brush) => brush.kind === kind)
      ?? (kind === 'ballpoint' ? BALLPOINT_FALLBACK_PRESET : undefined);
    if (preset) onChoose({ kind: 'brush', brushId: preset.id, preset });
  };
  const selectTool = (tool: WheelToolKind | 'shape') => {
    if (tool === 'shape') onChoose({ kind: 'shape', shapeConfig: { ...DEFAULT_SHAPE_CONFIG } });
    else if (tool !== 'clip' || clipAvailable) onChoose({ kind: 'tool', tool });
  };
  const updateShape = (patch: Partial<ShapeToolConfig>) => {
    const next = { ...shape, ...patch };
    if (next.maskReveal && next.fillMode === 'stroke') next.fillMode = 'fill';
    onChoose({ kind: 'shape', shapeConfig: next });
  };
  return <div className="orb-subarc" data-ink-pen-ui="wheel-detail" data-slot-index={String(index)} data-orbital-subarc="true"
    data-mirrored={ORBITAL_ORIENTATIONS[orientation].sideLight === -1} data-glass-tone={darkSurface ? 'dark' : undefined} role="dialog" aria-label={`笔轮槽位 ${index + 1} 设置`}>
    <RibbonBackdrop orientation={orientation} base={ribbons.detail} inner={ribbons.categories} outer={parameters?.shape} />
    <GlassRibbon shape={ribbons.detail} orientation={orientation} />
    {view === 'brushes' && <div className="orb-subarc-options" role="group" aria-label="画笔">
      {detailBrushKinds.map((kind, optionIndex) => <DetailArcOption key={kind} kind={kind} label={brushLabels[kind]}
        angle={80 - optionIndex * 70 / (detailBrushKinds.length - 1)} orientation={orientation} selected={currentKind === kind} onClick={() => selectBrush(kind)} />)}
    </div>}
    {view === 'tools' && <div className="orb-subarc-options" role="group" aria-label="工具">
      {detailTools.map((tool, optionIndex) => <DetailArcOption key={tool} kind={tool} label={tool === 'shape' ? '图形 / 遮挡胶带' : toolLabels[tool]}
        angle={82 - optionIndex * 74 / (detailTools.length - 1)} orientation={orientation} selected={currentKind === tool}
        disabled={tool === 'clip' && !clipAvailable} onClick={() => selectTool(tool)} />)}
    </div>}
    {view === 'shape' && <div className="orb-subarc-options" role="group" aria-label="图形类型">
      {detailShapes.map((kind, optionIndex) => <button key={kind} type="button" className="orb-at orb-glass orb-subarc-option"
        aria-label={shapeLabels[kind]} aria-pressed={shape.shapeKind === kind} title={shapeLabels[kind]}
        style={position(orbit.subArc, 78 - optionIndex * 66 / (detailShapes.length - 1), orientation)}
        onClick={() => updateShape({ shapeKind: kind, maskReveal: kind !== 'line' && kind !== 'arrow' && shape.maskReveal })}>
        <svg viewBox="-14 -11 28 22" width="20" height="16" aria-hidden="true"><ShapeGlyph kind={kind} /></svg>
        <span>{detailShapeShort[kind]}</span>
      </button>)}
    </div>}
    <div className="orb-subarc-options" role="group" aria-label="槽位类别">
      <GlassRibbon shape={ribbons.categories} orientation={orientation} />
      {detailCategories.map(([category, label], categoryIndex) => <OuterBead key={category} category angle={80 - categoryIndex * 8}
        orientation={orientation} aria-label={label} aria-pressed={view === category} onClick={() => setView(category)}>
        {categoryGlyphs[category]}<span>{label}</span>
      </OuterBead>)}
    </div>
    {parameters && <div className="orb-subarc-options" role="group" aria-label={parameters.label}>
      <GlassRibbon shape={parameters.shape} orientation={orientation} />
      {view === 'shape' && <>
        {detailFillModes.map(([mode, label, shortLabel], modeIndex) => <OuterBead key={mode} angle={42 - modeIndex * 8} orientation={orientation}
          aria-label={label} aria-pressed={shape.fillMode === mode}
          onClick={() => updateShape({ fillMode: mode, ...(mode === 'stroke' ? { maskReveal: false } : {}) })}>
          <OuterGlyph><rect x="2" y="2" width="10" height="10" rx="2" fill={mode === 'stroke' ? 'none' : 'currentColor'}
            fillOpacity={mode === 'both' ? .25 : 1} /></OuterGlyph>
          <span>{shortLabel}</span>
        </OuterBead>)}
        {hasMask && <OuterBead angle={18} orientation={orientation} role="switch" aria-label="刷题遮挡（点击揭晓）"
          aria-checked={Boolean(shape.maskReveal)} onClick={() => updateShape({ maskReveal: !shape.maskReveal })}>
          <OuterGlyph><path d="M1 7s2-4 6-4 6 4 6 4-2 4-6 4-6-4-6-4Z" /><circle cx="7" cy="7" r="1.5" /><path d="m2 12 10-10" /></OuterGlyph>
          <span>遮挡</span>
        </OuterBead>}
        {hasChannel && <OuterBead angle={channelAngle} orientation={orientation} data-orbital-shape-channel={shapeColorChannel}
          aria-label={`切换调色目标：当前${shapeColorChannel === 'fill' ? '填充色' : '描边色'}`}
          aria-pressed={shapeColorChannel === 'fill'} onClick={() => {
            if (item.type !== 'shape') updateShape({});
            onToggleShapeColorChannel();
          }}>
          <OuterGlyph>
            <circle cx="7" cy="7" r="5.9" stroke="var(--orb-glass-ring)" strokeWidth=".65" />
            <circle cx="7" cy="7" r="4.9" stroke={shape.color} strokeWidth="2" />
            <circle cx="7" cy="7" r="3.15" fill={shape.fillColor ?? shape.color} stroke="none" />
            <circle cx="7" cy="7" r={shapeColorChannel === 'fill' ? 3.15 : 6.4} stroke="var(--orb-accent)" strokeWidth=".85" strokeOpacity=".8" />
          </OuterGlyph>
          <span className="orb-channel-label"><em data-active={shapeColorChannel === 'stroke' ? 'true' : undefined}>描</em>/<em
            data-active={shapeColorChannel === 'fill' ? 'true' : undefined}>填</em></span>
        </OuterBead>}
      </>}
      {view === 'brushes' && brush && engineeringModes.map(([mode, label], modeIndex) => <OuterBead key={mode} angle={34 - modeIndex * 8} orientation={orientation}
        aria-label={label} aria-pressed={(brush.engineeringSubMode ?? 'dashed') === mode}
        onClick={() => useInkStore.getState().updateBrushSlot(brush.id, { engineeringSubMode: mode })}>
        <OuterGlyph>
          <path d="M2 7h10" strokeDasharray={mode === 'dashed' ? '3 2' : mode === 'dotted' ? '.1 2.5' : undefined} />
          {mode === 'arrow' && <path d="m8.5 3.5 3.5 3.5-3.5 3.5" />}
        </OuterGlyph>
        <span>{label}</span>
      </OuterBead>)}
      {view === 'tools' && item.type === 'tool' && detailEraserModes.map(([mode, label, shortLabel], modeIndex) => <OuterBead key={mode} angle={30 - modeIndex * 8} orientation={orientation}
        aria-label={label} aria-pressed={(item.eraserMode ?? 'partial') === mode}
        onClick={() => onChoose({ kind: 'tool', tool: 'eraser', eraserMode: mode })}>
        <OuterGlyph>
          <path d="m2 7.5 5-5a1.3 1.3 0 0 1 1.9 0l2.6 2.6a1.3 1.3 0 0 1 0 1.9l-4.5 4.5H4.5L2 9a1.1 1.1 0 0 1 0-1.5ZM4.6 5l5 5" />
          <path d="M7 11.5h6" strokeDasharray={mode === 'partial' ? '1 2' : undefined} />
        </OuterGlyph>
        <span>{shortLabel}</span>
      </OuterBead>)}
    </div>}
  </div>;
}

function QuickIsland({ controller, orientation, onExpand }: {
  controller: PenBoxController; orientation: OrbitalOrientation; onExpand(): void;
}) {
  const recent = useInkStore((state) => state.recentColors);
  const { display, colorAvailable } = controller;
  return <div className="orb-island-content">
    <GlassRibbon shape={ribbons.quick} orientation={orientation} />
    {resolveQuickInks(recent).map((hex, index) => {
      const chosen = !display.mixedColor && sameHex(display.color, hex);
      return <button key={hex} type="button" className={`orb-at orb-lens orb-quick${chosen ? ' is-chosen' : ''}`}
        aria-label={hex} title={hex} aria-pressed={chosen} data-orbital-quick-ink={hex} disabled={!colorAvailable}
        style={{ ...position(orbit.quick, 14 + index * 16, orientation), ...pigment(hex) }}
        onClick={() => controller.applyColor(hex)}><i /></button>;
    })}
    <i className="orb-at orb-divider" style={position(orbit.quick, 56, orientation)} />
    <button type="button" className="orb-at orb-thickness" data-orbital-thickness-trigger="true"
      style={position(orbit.quick, 69.5, orientation)} disabled={!controller.attributeAvailable.size} onClick={onExpand}>
      <i /><output>{sizeText(controller)}</output>
    </button>
  </div>;
}

export const RadialPenWheel = memo(function RadialPenWheel({ historyTarget, clipAvailable = false }: RadialPenWheelProps) {
  useRegisterPenBoxVisible(true);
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
  const autoExpandedBySelection = useRef(false);
  const wasEditingSelection = useRef(false);
  const [picking, setPicking] = useState(false);
  const [storedAnchor, setStoredAnchor] = useState(loadStoredWheelAnchor);
  const [dragCenter, setDragCenter] = useState<OrbCenter | null>(null);
  const orbGesture = useRef<{ stop(): void } | null>(null);
  const swallowOrbClick = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const selectionKindVisible = !compact && expanded && isEditingSelection && controller.hasHandwritingSelection;
  const selectionGeometry = useMemo(() => ({ selectionKindVisible,
    selectionBadgeCount: isEditingSelection ? controller.selectionCount : undefined,
  }), [selectionKindVisible, isEditingSelection, controller.selectionCount]);
  const layout = useOrbitalLayout(root, popover === 'detail', { isWriting, subscribeWriting }, selectionKindVisible);
  const [positionTransitionReady, setPositionTransitionReady] = useState(false);
  useLayoutEffect(() => {
    setPositionTransitionReady(false);
    const frame = requestAnimationFrame(() => setPositionTransitionReady(true));
    return () => cancelAnimationFrame(frame);
  }, [layout.viewportLeft, layout.viewportTop, layout.width, layout.height, layout.left, layout.right, layout.top, layout.bottom]);
  const { left, right, top, bottom, width, height, viewportLeft, viewportTop, safeLeft, safeRight, safeBottom, dockScale, narrow } = layout;
  const safeBounds = {
    left: viewportLeft + safeLeft, right: viewportLeft + Math.max(safeLeft, width - safeRight),
    top: viewportTop + top, bottom: viewportTop + Math.max(top, height - safeBottom),
  };
  const enabled = controller.colorAvailable || controller.attributeAvailable.size;
  const mode: OrbitalMode = compact ? 'compact' : expanded ? 'expanded'
    : popover === 'detail' ? 'detail' : 'daily';
  const isDragging = Boolean(dragCenter);
  const docked = dragCenter ?? (storedAnchor ? resolveStoredAnchor(storedAnchor, safeBounds, dockScale) : null);
  const isCustomPositioned = docked !== null;
  const orientation: OrbitalOrientation = docked
    ? selectOrbitalOrientation(docked.x, docked.y, safeBounds, dockScale, mirrored ? 'left' : 'right', mode)
    : mirrored ? 'up-right' : 'up-left';
  const spec = ORBITAL_ORIENTATIONS[orientation];
  const scale = docked || isEditingSelection
    ? fitPositionedWheel(orientation, mode, safeBounds, docked ? dockScale : layout.scale, selectionGeometry) : layout.scale;
  const stageWidth = docked ? spec.planeW * scale : Math.round((compact ? 96 : spec.planeW) * scale);
  const stageHeight = docked ? spec.planeH * scale : Math.round((compact ? 96 : spec.planeH) * scale);
  const defaultCenter = {
    cx: viewportLeft + (mirrored ? left + orbit.originOffset * scale : width - right - orbit.originOffset * scale),
    cy: viewportTop + height - bottom - orbit.originOffset * scale,
  };
  const effective = docked || isEditingSelection
    ? applyViewportGuard(docked?.x ?? defaultCenter.cx, docked?.y ?? defaultCenter.cy,
      orientation, mode, safeBounds, scale, 8, selectionGeometry) : defaultCenter;
  const stagePosition = docked ? {
    left: effective.cx - viewportLeft - spec.originX * scale,
    top: effective.cy - viewportTop - spec.originY * scale,
  } : { bottom: bottom + (defaultCenter.cy - effective.cy),
    ...(mirrored ? { left: left + (effective.cx - defaultCenter.cx) } : { right: right + (defaultCenter.cx - effective.cx) }) };
  const controlsOnRight = docked ? effective.cx < (safeBounds.left + safeBounds.right) / 2 : mirrored;
  const obstacleRects = useMemo(() => computeOrbitalRects(orientation, mode, scale, selectionGeometry), [orientation, mode, scale, selectionGeometry]);
  const obstacleExtent = useMemo(() => computeOrbitalExtent(orientation, mode, scale, selectionGeometry), [orientation, mode, scale, selectionGeometry]);
  const { cx, cy } = effective;
  const readOrbCenter = useCallback(() => {
    const rect = stage.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return { x: cx, y: cy };
    if (isCustomPositioned) return { x: rect.left + spec.originX * scale, y: rect.top + spec.originY * scale };
    const inset = orbit.originOffset * scale;
    return { x: mirrored ? rect.left + inset : rect.right - inset, y: rect.bottom - inset };
  }, [cx, cy, isCustomPositioned, mirrored, scale, spec]);
  const pendingObstacle = useRef(false);
  const publishObstacle = useCallback(() => {
    if (isWriting()) {
      pendingObstacle.current = true;
      return;
    }
    pendingObstacle.current = false;
    const { x, y } = readOrbCenter();
    const toViewport = ({ minX, maxX, minY, maxY }: typeof obstacleExtent) => ({
      left: x + minX, right: x + maxX, top: y + minY, bottom: y + maxY,
    });
    publishPenWheelObstacle({ cx: x, cy: y, union: toViewport(obstacleExtent),
      rects: obstacleRects.map(toViewport), dragging: isDragging });
  }, [isWriting, isDragging, readOrbCenter, obstacleExtent, obstacleRects]);
  const publishObstacleRef = useRef(publishObstacle);
  useLayoutEffect(() => {
    publishObstacleRef.current = publishObstacle;
    publishObstacle();
  }, [publishObstacle, layout]);
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const moving = new Set<string>();
    let frame = 0;
    const tick = () => {
      publishObstacleRef.current();
      frame = moving.size ? requestAnimationFrame(tick) : 0;
    };
    const trackTransition = (event: TransitionEvent) => {
      if (event.target !== element || (event.propertyName !== 'left' && event.propertyName !== 'top')) return;
      if (event.type === 'transitionrun') moving.add(event.propertyName);
      else moving.delete(event.propertyName);
      if (!frame) frame = requestAnimationFrame(tick);
    };
    element.addEventListener('transitionrun', trackTransition);
    element.addEventListener('transitionend', trackTransition);
    element.addEventListener('transitioncancel', trackTransition);
    return () => {
      element.removeEventListener('transitionrun', trackTransition);
      element.removeEventListener('transitionend', trackTransition);
      element.removeEventListener('transitioncancel', trackTransition);
      cancelAnimationFrame(frame);
      orbGesture.current?.stop();
      publishPenWheelObstacle(null);
    };
  }, []);

  function storeAnchor(anchor: StoredWheelAnchor | null) {
    saveStoredWheelAnchor(anchor);
    setStoredAnchor(anchor);
  }

  function mirrorWheel() {
    if (storedAnchor) storeAnchor(mirrorStoredAnchor(storedAnchor));
    useInkStore.getState().setWorkspaceSettings({ handedness: mirrored ? 'right' : 'left' });
  }

  function startOrbDrag(event: React.PointerEvent<HTMLElement>) {
    event.stopPropagation();
    if (event.button > 0 || orbGesture.current || isWriting()) return;
    swallowOrbClick.current = false;
    const { clientX: startX, clientY: startY, currentTarget: orb, pointerId } = event;
    const startCenter = readOrbCenter();
    let dragged = false;
    const update = (pointer: PointerEvent) => {
      const dx = pointer.clientX - startX;
      const dy = pointer.clientY - startY;
      if (!dragged && Math.hypot(dx, dy) < PEN_WHEEL_DRAG_THRESHOLD) return null;
      dragged = true;
      return clampOrbCenter(startCenter.x + dx, startCenter.y + dy, safeBounds, dockScale);
    };
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      pointer.stopPropagation();
      if (isWriting()) return;
      const center = update(pointer);
      if (center) setDragCenter(center);
    };
    const armSwallowOrbClick = () => {
      swallowOrbClick.current = true;
      window.setTimeout(() => { swallowOrbClick.current = false; }, 0);
    };
    const end = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      stop();
      if (isWriting()) return;
      const center = update(pointer);
      if (!center) return;
      pointer.stopPropagation();
      armSwallowOrbClick();
      storeAnchor(snapOrbCenterToEdges(center.x, center.y, safeBounds, dockScale).anchor);
      setDragCenter(null);
    };
    const cancelPointer = (pointer: PointerEvent) => {
      if (pointer.pointerId === pointerId) cancel();
    };
    const cancel = () => {
      stop();
      if (dragged) armSwallowOrbClick();
      if (dragged && !isWriting()) setDragCenter(null);
    };
    const stop = () => {
      orbGesture.current = null;
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', cancelPointer, true);
      window.removeEventListener('blur', cancel);
      orb.removeEventListener('lostpointercapture', cancelPointer);
      if (orb.hasPointerCapture?.(pointerId)) orb.releasePointerCapture(pointerId);
    };
    orbGesture.current = { stop };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', cancelPointer, true);
    window.addEventListener('blur', cancel);
    orb.addEventListener('lostpointercapture', cancelPointer);
    try {
      orb.setPointerCapture?.(pointerId);
    } catch {
      // A pointer without capture is still tracked by the window listeners.
    }
  }

  function clickOrb(event: React.MouseEvent, activateOrb: () => void) {
    event.stopPropagation();
    if (swallowOrbClick.current) {
      swallowOrbClick.current = false;
      return;
    }
    if (!isWriting()) activateOrb();
  }
  const close = useCallback(() => {
    setPicking(false);
    setExpanded(false);
    closeAllPopovers();
  }, [closeAllPopovers]);
  useLayoutEffect(() => {
    if (wasEditingSelection.current === isEditingSelection) return;
    wasEditingSelection.current = isEditingSelection;
    if (isEditingSelection) {
      if (!compact) {
        setPicking(false);
        closeAllPopovers();
        setExpanded(true);
        autoExpandedBySelection.current = true;
      }
    } else {
      if (autoExpandedBySelection.current) setExpanded(false);
      autoExpandedBySelection.current = false;
      setPicking(false);
      closeAllPopovers();
    }
  }, [isEditingSelection, compact, closeAllPopovers]);
  useOutsideDismiss(expanded || popover === 'detail', close);
  useLayoutEffect(() => {
    const sync = () => {
      const active = isWriting();
      root.current?.classList.toggle('is-writing', active);
      if (active) {
        orbGesture.current?.stop();
        enterWritingLock();
      } else {
        exitWritingLock();
        if (root.current?.dataset.dragging === 'true') setDragCenter(null);
        else if (pendingObstacle.current) publishObstacleRef.current();
      }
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
    if (isEditingSelection && item.type === 'brush' && item.preset.kind !== 'eraser') {
      closeAllPopovers();
      controller.applySlotPreset(item.preset);
      return;
    }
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

  const panelKey = `${left}|${right}|${bottom}|${controlsOnRight}|${stageWidth}|${stageHeight}|${popover}`;
  const panelPlace = (width: number, height: number) => {
    const rect = (popover === 'utility' ? controls : stage).current!.getBoundingClientRect();
    if (popover !== 'utility') return placeBeside(rect, width, height);
    const minLeft = Math.max(12, safeBounds.left + 12);
    const maxLeft = Math.max(minLeft, Math.min(window.innerWidth, safeBounds.right) - width - 12);
    return {
      left: Math.max(minLeft, Math.min(maxLeft, controlsOnRight ? rect.right - width : rect.left)),
      top: Math.max(12, rect.top - height - 12),
    };
  };
  const editingItem = popover === 'detail' && editingSlotIndex !== null ? items[editingSlotIndex] ?? null : null;
  return <div ref={root} className={`rpw-root${isWriting() ? ' is-writing' : ''}`}
    data-ink-pen-ui="wheel" data-wheel-zone="pen-wheel" data-glass-tone={darkSurface ? 'dark' : undefined}
    data-editing-selection={isEditingSelection || undefined} data-mirrored={mirrored}
    data-orientation={orientation} data-positioned={isCustomPositioned ? 'true' : undefined}
    data-position-transition-ready={positionTransitionReady ? 'true' : undefined}
    data-repositioned={isCustomPositioned ? 'true' : undefined} data-dragging={isDragging ? 'true' : undefined}
    style={{ '--orb-origin': `${spec.originX}px ${spec.originY}px` } as React.CSSProperties}>
    <div ref={stage} className="rpw-stage" data-positioned={isCustomPositioned ? 'true' : undefined}
      style={{ width: stageWidth, height: stageHeight, ...stagePosition }}>
      <div className="orb-plane" style={{ ...pigment(display.color), ...(scale !== 1 ? { transform: `scale(${scale})` } : {}),
        width: spec.planeW, height: spec.planeH }}>
        {compact ? <button type="button" className="orb-at orb-glass rpw-compact-orb" aria-label="展开环形笔轮"
          style={position(0, 0, orientation)} onPointerDown={startOrbDrag} onClick={(event) => clickOrb(event, () => setCompact(false))}>
          <i /><OrbitalToolGlyph kind={tool} />
        </button> : <>
          <RibbonBackdrop orientation={orientation} base={ribbons.tools}
            inner={expanded ? controller.colorAvailable ? ribbons.prism : undefined : ribbons.quick}
            outer={selectionKindVisible ? ribbons.selection : undefined} />
          <GlassRibbon shape={ribbons.tools} orientation={orientation} />
          {items.map((item, index) => <ToolSlot key={item.slotId} item={item} index={index} count={items.length}
            orientation={orientation} active={index === activeWheelSlotIndex} onSelect={() => activate(item, index)}
            onConfigure={() => configure(index)} />)}
          <div className="orb-layer orb-transition-plane">
            <div className="orb-layer orb-island" data-open={!expanded} aria-hidden={expanded} inert={expanded ? true : undefined}
              onTransitionRun={trackRibbonMotion} onTransitionEnd={trackRibbonMotion} onTransitionCancel={trackRibbonMotion}>
              <QuickIsland controller={controller} orientation={orientation} onExpand={() => { closeAllPopovers(); setExpanded(true); }} />
            </div>
            <ExpandedOrbits controller={controller} orientation={orientation} scale={scale} open={expanded} onPick={() => setPicking(true)} />
          </div>
          {(['undo', 'redo'] as const).map((action) => <button key={action} type="button" className="orb-at orb-glass orb-history"
            aria-label={action === 'undo' ? '撤销' : '重做'} data-wheel-history={action}
            style={position(orbit.history, action === 'undo' ? 71 : 17, orientation)} disabled={action === 'undo' ? !canUndo : !canRedo}
            onClick={() => useInkStore.getState()[action](historyTarget)}><OrbitalToolGlyph kind={action} /></button>)}
          <button type="button" className={`orb-at orb-lens orb-primary${display.mixedColor ? ' is-mixed' : ''}`}
            aria-label="墨水与笔画参数" aria-expanded={expanded} data-orbital-primary="true" disabled={!enabled}
            style={position(orbit.primary, 0, orientation)} onPointerDown={startOrbDrag}
            onClick={(event) => clickOrb(event, () => {
              if (enabled) {
                autoExpandedBySelection.current = false;
                closeAllPopovers();
                setExpanded(!expanded);
              }
            })}><i /></button>
          {!enabled && <span className="orb-at orb-primary-drag-handle" data-orbital-primary-drag="true" aria-hidden="true"
            style={position(orbit.primary, 0, orientation)} onPointerDown={startOrbDrag}
            onClick={(event) => { event.stopPropagation(); swallowOrbClick.current = false; }} />}
          {popover === 'detail' && editingItem && <OrbitalDetailArc item={editingItem} index={editingSlotIndex}
            orientation={orientation} darkSurface={darkSurface} clipAvailable={clipAvailable} shapeColorChannel={controller.shapeColorChannel}
            onToggleShapeColorChannel={() => controller.setShapeColorChannel((channel) => channel === 'stroke' ? 'fill' : 'stroke')}
            onChoose={(slot) => { const state = useInkStore.getState(); state.setWheelSlot(editingSlotIndex, slot); state.activateWheelSlot(editingSlotIndex); }} />}
        </>}
        {isEditingSelection && <SelectionBadge count={controller.selectionCount} className="rpw-badge" concise
          style={{ ...orbitalSelectionBadgeAnchor(orientation), width: orbitalSelectionBadgeWidth(controller.selectionCount),
            fontSize: Math.min(11, 50 / (3.5 + String(controller.selectionCount).length * .65)) }} />}
      </div>
    </div>
    {!compact && <div className="workspace-glass rpw-controls" data-narrow={narrow} data-on-right={controlsOnRight} ref={controls}
      style={{ ...(controlsOnRight ? { right: right + 24 } : { left: left + 24 }), ...(bottom ? { bottom: bottom + 24 } : {}) }}>
      <button type="button" className="orb-mirror" aria-label="切换左手 / 右手镜像" data-orbital-mirror="true"
        onClick={mirrorWheel}>
        <OrbitalToolGlyph kind="mirror" size={18} />
      </button>
      <button type="button" aria-label="更多工具与笔盒设置" aria-expanded={popover === 'utility'}
        onClick={() => { setExpanded(false); controller.togglePopover('utility'); }}><OrbitalToolGlyph kind="more" size={16} /></button>
      <button type="button" className="rpw-collapse" aria-label="折叠环形笔轮" title="折叠星轨角轮"
        onClick={() => { close(); setCompact(true); }}><OrbitalToolGlyph kind="collapse" size={16} /></button>
    </div>}
    <CanvasEyedropper active={picking} onPick={(hex) => { controller.applyColor(hex); setPicking(false); }} onCancel={() => setPicking(false)} />
    {popover === 'utility' && <FloatingPanel place={panelPlace} placeKey={panelKey} className="w-[256px] max-h-[calc(100dvh-90px)] max-w-[calc(100vw-24px)] p-2"
      data-ink-pen-ui="wheel-utility" role="menu" aria-label="更多工具与笔盒设置">
      <ToolSetsSection />
      <div className="my-1 h-px bg-[var(--ink-border)]" />
      <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium text-[var(--ink-text-muted)]">手写求值</div>
      <MathModeSwitch />
      <div className="my-1 h-px bg-[var(--ink-border)]" />
      <UtilityRow icon={PanelBottom} label="切换胶囊笔条" onClick={() => { closeAllPopovers(); useInkStore.getState().setPenBoxStyle('capsule'); }} />
      <UtilityRow icon={RotateCcw} label="复位笔轮位置" onClick={() => { storeAnchor(null); closeAllPopovers(); }} />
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
