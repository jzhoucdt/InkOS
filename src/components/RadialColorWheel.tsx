import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import { Pipette } from 'lucide-react';
import { normalizeWheelDelta, type WheelInput } from '../canvas/wheelRouter';
import { useInkStore, normalizeUiScale } from '../store/useInkStore';
import { CanvasEyedropper } from './CanvasEyedropper';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import {
  COLOR_COLUMNS, CURATED_INK_GROUPS, GRAYSCALE_SWATCHES, contrastTextColor, findScientificCode, hexToHsl, hslToHex,
  normalizeHex, sameHex, type GrayscaleGroup, type GrayscaleSwatch, type Hsl,
} from './colorWheelPalette';
import { useDarkPenSurface } from './penBoxShared';
import { useRadialWheelInput } from './usePenBoxController';
import './radialColorWheel.css';

export interface RadialColorWheelProps {
  color: string;
  recentColors: string[];
  isEditingSelection?: boolean;
  anchorRect?: DOMRect | null;
  preferredSide?: 'right' | 'left' | 'top' | 'center';
  /**
   * Viewport center of the radial pen wheel. When provided the picker renders as a frameless, concentric stepped
   * swatch fan around it; otherwise it renders as a compact floating card (capsule pen box).
   */
  concentricCenter?: { x: number; y: number };
  /** Registers the fan's wheel handler with the pen wheel center orb. */
  wheelInputRef?(handle: ((input: WheelInput) => void) | null): void;
  onSelectColor(hex: string): void;
  /** Live, uncommitted color while scrubbing the HSL field; `null` ends the preview. */
  onPreviewColor?(hex: string | null): void;
  onClose(): void;
}

type WheelMode = 'wheel' | 'curated' | 'hsl';
type Quadrant = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left';

// ── Concentric fan geometry (SVG px; angles in degrees clockwise from 12 o'clock) ──────────
const SVG_SIZE = 900;
const CX = SVG_SIZE / 2;
const CY = SVG_SIZE / 2;
export const R_GRAY_INNER = 218;
const R_GRAY_OUTER = 240;
const R_FAN_INNER = 246;
const STEP_DEPTH = 27;
const COLUMN_SPAN = 360 / COLOR_COLUMNS.length;
const COLUMN_GAP = 0.4;
const CHIP_GAP = 0.7;
const TIP_RADIUS = 1.5;
const GROUP_GAP = 3.5;
const TILE_GAP = 0.3;
const DRAG_THRESHOLD = 6;
const WHEEL_SPIN = 0.18;
const NOTCH_SPIN = 10;
const KEY_SPIN = 10;
/** Mirrored micro-control angles clear of the compass satellites at 135° and 225°. */
export const CONTROL_ANGLES_BY_QUADRANT: Record<Quadrant, number[]> = {
  'top-right': [22, 46, 70, 94],
  'top-left': [338, 314, 290, 266],
  'bottom-right': [40, 62, 84, 106],
  'bottom-left': [320, 298, 276, 254],
};
export const CONTROL_RADII = [175, 175, 175, 175];
const MICRO_WIDTH = 252;
const MICRO_OFFSET_X = 132;
const MICRO_OFFSET_Y = 36;
const CARD_WIDTH = 320;
const EDGE = 12;

const MODES: { mode: WheelMode; label: string }[] = [
  { mode: 'wheel', label: '色卡' },
  { mode: 'curated', label: '精选' },
  { mode: 'hsl', label: 'HSL' },
];

const fmt = (n: number) => Math.round(n * 100) / 100;
const normDeg = (deg: number) => ((deg % 360) + 360) % 360;
const wrapDelta = (delta: number) => {
  const wrapped = delta % 360;
  return wrapped > 180 ? wrapped - 360 : wrapped < -180 ? wrapped + 360 : wrapped;
};

/** Compute angular velocity (deg/s) from recent pointer samples (~80ms window). */
export function computeAngularVelocity(samples: readonly { angle: number; time: number }[]): number {
  if (samples.length < 2) return 0;
  const recent = samples.slice(-8); // ~80ms worth at typical frame rate
  const first = recent[0], last = recent[recent.length - 1];
  const dt = (last.time - first.time) / 1000;
  if (dt < 0.01) return 0;
  let totalDelta = 0;
  for (let i = 1; i < recent.length; i++) {
    totalDelta += wrapDelta(recent[i].angle - recent[i - 1].angle);
  }
  return Math.max(-900, Math.min(900, totalDelta / dt));
}

/** Step rotational inertia: returns delta angle, next velocity, and stopped flag. */
export function stepInertia(velocity: number, dtSeconds: number, damping = 5.2, stopThreshold = 6): {
  deltaAngle: number; nextVelocity: number; stopped: boolean;
} {
  const nextVelocity = velocity * Math.exp(-damping * dtSeconds);
  const stopped = Math.abs(nextVelocity) < stopThreshold;
  const deltaAngle = stopped ? 0 : velocity * dtSeconds;
  return { deltaAngle, nextVelocity: stopped ? 0 : nextVelocity, stopped };
}

function polar(r: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [CX + r * Math.sin(rad), CY - r * Math.cos(rad)];
}
const pt = ([x, y]: [number, number]) => `${fmt(x)} ${fmt(y)}`;

/** Annular sector from `a0` to `a1` (clockwise, < 180°), optionally with rounded outer corners. */
function annularSector(r0: number, r1: number, a0: number, a1: number, roundOuter = 0): string {
  const dOuter = roundOuter ? (roundOuter / r1) * (180 / Math.PI) : 0;
  const parts = [`M ${pt(polar(r0, a0))}`];
  if (roundOuter) {
    parts.push(`L ${pt(polar(r1 - roundOuter, a0))}`, `Q ${pt(polar(r1, a0))} ${pt(polar(r1, a0 + dOuter))}`);
    parts.push(`A ${r1} ${r1} 0 0 1 ${pt(polar(r1, a1 - dOuter))}`, `Q ${pt(polar(r1, a1))} ${pt(polar(r1 - roundOuter, a1))}`);
  } else {
    parts.push(`L ${pt(polar(r1, a0))}`, `A ${r1} ${r1} 0 0 1 ${pt(polar(r1, a1))}`);
  }
  parts.push(`L ${pt(polar(r0, a1))}`, `A ${r0} ${r0} 0 0 0 ${pt(polar(r0, a0))}`);
  return `${parts.join(' ')} Z`;
}

interface FanCell {
  key: string;
  code: string;
  /** Printed label (grayscale anchors print 黑 / 白). */
  label: string;
  name: string;
  hex: string;
  r0: number;
  r1: number;
  a0: number;
  a1: number;
  path: string;
  /** Label anchor angle / radius. */
  angle: number;
  radius: number;
}

interface FanColumn {
  key: string;
  name: string;
  angle: number;
  cells: FanCell[];
}

const fanColumns: FanColumn[] = COLOR_COLUMNS.map((column, i) => {
  const a0 = i * COLUMN_SPAN + COLUMN_GAP / 2;
  const a1 = (i + 1) * COLUMN_SPAN - COLUMN_GAP / 2;
  const last = column.tones.length - 1;
  return {
    key: column.key, name: column.name, angle: (a0 + a1) / 2,
    cells: column.tones.map((tone, tier) => {
      const r0 = R_FAN_INNER + tier * STEP_DEPTH;
      const r1 = r0 + STEP_DEPTH - (tier === last ? 0 : CHIP_GAP);
      return {
        key: `fan-${tone.code}`, code: tone.code, label: tone.code, name: tone.name, hex: tone.hex, r0, r1, a0, a1,
        path: annularSector(r0, r1, a0, a1, tier === last ? TIP_RADIUS : 0), angle: (a0 + a1) / 2, radius: (r0 + r1) / 2,
      };
    }),
  };
});

const GRAY_ORDER: GrayscaleGroup[] = ['anchor', 'neutral', 'warm', 'cool'];
const anchorLabel = (swatch: GrayscaleSwatch) => (swatch.code === 'K0' ? '白' : '黑');
/** Grayscale groups in ring order; anchors read 黑 then 白. */
const grayGroups: GrayscaleSwatch[][] = GRAY_ORDER.map((group) => {
  const swatches = GRAYSCALE_SWATCHES.filter((swatch) => swatch.group === group);
  if (group !== 'anchor') return swatches;
  return [...swatches.filter((swatch) => anchorLabel(swatch) === '黑'), ...swatches.filter((swatch) => anchorLabel(swatch) === '白')];
}).filter((group) => group.length > 0);

const grayBands: { group: GrayscaleGroup; cells: FanCell[] }[] = (() => {
  const tile = (360 - grayGroups.length * GROUP_GAP) / GRAYSCALE_SWATCHES.length;
  let cursor = GROUP_GAP / 2;
  return grayGroups.map((swatches) => {
    const cells = swatches.map((swatch) => {
      const a0 = cursor + TILE_GAP / 2;
      const a1 = cursor + tile - TILE_GAP / 2;
      cursor += tile;
      return {
        key: `gray-${swatch.code}`, code: swatch.code, label: swatch.group === 'anchor' ? anchorLabel(swatch) : swatch.code,
        name: swatch.name, hex: swatch.hex, r0: R_GRAY_INNER, r1: R_GRAY_OUTER, a0, a1,
        path: annularSector(R_GRAY_INNER, R_GRAY_OUTER, a0, a1), angle: (a0 + a1) / 2, radius: (R_GRAY_INNER + R_GRAY_OUTER) / 2,
      };
    });
    cursor += GROUP_GAP;
    return { group: swatches[0].group, cells };
  });
})();

const allCells: FanCell[] = [...grayBands.flatMap((band) => band.cells), ...fanColumns.flatMap((column) => column.cells)];

/** Featured sector shown when the current color is not on the fan: the blues. */
const featuredAngle = fanColumns.find((column) => column.key === 'B')?.angle ?? 0;

// ── Viewport helpers ─────────────────────────────────────────────────────────
function useViewport() {
  const [size, setSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const resize = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  return size;
}

function topBarBottom(): number {
  return document.querySelector('.ink-top-bar')?.getBoundingClientRect().bottom ?? 0;
}

const QUADRANT_SIGN: Record<Quadrant, [number, number]> = {
  'top-right': [1, -1], 'top-left': [-1, -1], 'bottom-right': [1, 1], 'bottom-left': [-1, 1],
};

/** Room (px) to each side of `c`, clamped at 0. */
function roomAround(c: { x: number; y: number }, viewport: { width: number; height: number }) {
  return {
    left: Math.max(0, c.x), right: Math.max(0, viewport.width - c.x),
    top: Math.max(0, c.y - topBarBottom()), bottom: Math.max(0, viewport.height - c.y),
  };
}

/** The quadrant around `c` with the largest open viewport area. */
function openQuadrant(c: { x: number; y: number }, viewport: { width: number; height: number }): Quadrant {
  const room = roomAround(c, viewport);
  const areas: [Quadrant, number][] = [
    ['top-right', room.right * room.top], ['top-left', room.left * room.top],
    ['bottom-right', room.right * room.bottom], ['bottom-left', room.left * room.bottom],
  ];
  return areas.reduce((best, next) => (next[1] > best[1] ? next : best))[0];
}

/** Direction (clockwise from 12) toward the visual center of the open quadrant. */
function quadrantFocusAngle(c: { x: number; y: number }, viewport: { width: number; height: number }, quadrant: Quadrant): number {
  const room = roomAround(c, viewport);
  const [sx, sy] = QUADRANT_SIGN[quadrant];
  const dx = sx * Math.min(sx > 0 ? room.right : room.left, 640) / 2;
  const dy = sy * Math.min(sy > 0 ? room.bottom : room.top, 640) / 2;
  if (dx === 0 && dy === 0) {
    // Default quadrant center angles
    const defaults: Record<Quadrant, number> = {
      'top-right': 45,
      'bottom-right': 135,
      'bottom-left': 225,
      'top-left': 315,
    };
    return defaults[quadrant];
  }
  return normDeg((Math.atan2(dx, -dy) * 180) / Math.PI);
}

function initialRotation(current: string, c: { x: number; y: number }, viewport: { width: number; height: number }): number {
  const quadrant = openQuadrant(c, viewport);
  const target = quadrantFocusAngle(c, viewport, quadrant);
  const cell = allCells.find((item) => sameHex(item.hex, current));
  const delta = normDeg(target - (cell?.angle ?? featuredAngle));
  return fmt(delta > 180 ? delta - 360 : delta);
}

function clampBox(left: number, top: number, w: number, h: number, viewport: { width: number; height: number }) {
  const minTop = topBarBottom() + 8;
  return {
    left: Math.max(EDGE, Math.min(viewport.width - w - EDGE, left)),
    top: Math.max(minTop, Math.min(viewport.height - h - EDGE, top)),
  };
}

function placeNear(anchor: DOMRect | null | undefined, side: RadialColorWheelProps['preferredSide'], w: number, h: number,
  viewport: { width: number; height: number }): { left: number; top: number } {
  if (!anchor) return clampBox((viewport.width - w) / 2, (viewport.height - h) / 2, w, h, viewport);
  const cx = anchor.left + anchor.width / 2;
  const cy = anchor.top + anchor.height / 2;
  if (side === 'left') return clampBox(anchor.left - w - EDGE, cy - h / 2, w, h, viewport);
  if (side === 'top') return clampBox(cx - w / 2, anchor.top - h - EDGE, w, h, viewport);
  if (side === 'center') return clampBox(cx - w / 2, cy - h / 2, w, h, viewport);
  return clampBox(anchor.right + EDGE, cy - h / 2, w, h, viewport);
}

/** Micro panel beside the pen wheel, inside the open quadrant. */
function placeMicroPanel(c: { x: number; y: number }, quadrant: Quadrant, w: number, h: number,
  viewport: { width: number; height: number }) {
  const [sx, sy] = QUADRANT_SIGN[quadrant];
  const left = sx > 0 ? c.x + MICRO_OFFSET_X : c.x - MICRO_OFFSET_X - w;
  const top = sy < 0 ? c.y + MICRO_OFFSET_Y - h : c.y - MICRO_OFFSET_Y;
  return clampBox(left, top, w, h, viewport);
}

function useMeasuredHeight(active: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const measure = () => setHeight(element.offsetHeight);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [active]);
  return [ref, height] as const;
}

function scrollColorPanel(panel: HTMLDivElement | null, input: WheelInput) {
  if (!panel) return;
  panel.scrollLeft += normalizeWheelDelta(input.deltaX, input.deltaMode);
  panel.scrollTop += normalizeWheelDelta(input.deltaY, input.deltaMode);
}

/** Pointer-drag helper over a rectangle, reporting normalized `[0, 1]` coordinates. */
function useFieldDrag(onMove: (x: number, y: number) => void, onEnd: () => void) {
  const handlers = useRef({ onMove, onEnd });
  handlers.current = { onMove, onEnd };
  const update = (e: React.PointerEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    handlers.current.onMove(
      Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    );
  };
  return {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      update(e);
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) update(e);
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      e.currentTarget.releasePointerCapture(e.pointerId);
      handlers.current.onEnd();
    },
    onPointerCancel: () => handlers.current.onEnd(),
  };
}

/** Escape closes (capture phase, so canvas shortcuts don't also fire); `[` / `]` call `onRotate` when given. */
function usePickerKeys(enabled: boolean, onClose: () => void, onRotate?: (deg: number) => void) {
  const latest = useRef({ onClose, onRotate });
  latest.current = { onClose, onRotate };
  useEffect(() => {
    if (!enabled) return;
    const keydown = (e: KeyboardEvent) => {
      const editing = e.target instanceof HTMLElement && Boolean(e.target.closest('input, textarea, [contenteditable]'));
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (editing && e.target instanceof HTMLElement) e.target.blur();
        else latest.current.onClose();
      } else if (!editing && latest.current.onRotate && (e.key === '[' || e.key === ']')) {
        e.preventDefault();
        e.stopPropagation();
        latest.current.onRotate(e.key === '[' ? -KEY_SPIN : KEY_SPIN);
      }
    };
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [enabled]);
}

// ── Entry ────────────────────────────────────────────────────────────────────
export function RadialColorWheel(props: RadialColorWheelProps) {
  const { onPreviewColor } = props;
  const preview = useRef(onPreviewColor);
  preview.current = onPreviewColor;
  useEffect(() => () => preview.current?.(null), []);
  return props.concentricCenter
    ? <ConcentricColorFan {...props} center={props.concentricCenter} />
    : <ColorCard {...props} />;
}

// ── Concentric frameless fan ─────────────────────────────────────────────────
function ConcentricColorFan({
  color, recentColors, isEditingSelection = false, center, wheelInputRef, onSelectColor, onPreviewColor, onClose,
}: RadialColorWheelProps & { center: { x: number; y: number } }) {
  const viewport = useViewport();
  const current = normalizeHex(color) ?? '#000000';
  const [mode, setMode] = useState<WheelMode>('wheel');
  const [picking, setPicking] = useState(false);
  const [rotation, setRotation] = useState(() => initialRotation(current, center, viewport));
  const [spinning, setSpinning] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; startX: number; startY: number; lastAngle: number; moved: boolean; startedOnTile: boolean; tileHex: string | null } | null>(null);
  const velocitySamples = useRef<{ angle: number; time: number }[]>([]);
  const inertia = useRef<{ velocity: number; rafId: number; lastTime: number } | null>(null);
  const [panel, panelHeight] = useMeasuredHeight(mode !== 'wheel');
  const { x: cx, y: cy } = center;
  const quadrant = useMemo(() => openQuadrant({ x: cx, y: cy }, viewport), [cx, cy, viewport]);

  // Read UI scale from store (reactive)
  const uiScale = normalizeUiScale(useInkStore((s) => s.themeSettings.uiScale)) / 100;

  const scaledSize = Math.round(SVG_SIZE * uiScale);
  const half = scaledSize / 2;

  const stopInertia = useCallback(() => {
    if (inertia.current) {
      cancelAnimationFrame(inertia.current.rafId);
      inertia.current = null;
    }
    setSpinning(false);
  }, []);

  const rotateBy = useCallback((deg: number) => {
    stopInertia();
    setRotation((value) => fmt(value + deg));
  }, [stopInertia]);

  usePickerKeys(!picking, onClose, mode === 'wheel' ? rotateBy : undefined);

  const rotateFromWheel = useCallback((input: WheelInput) => {
    if (input.deltaY === 0) return;
    const delta = input.deltaMode === 0 ? input.deltaY * WHEEL_SPIN : Math.sign(input.deltaY) * NOTCH_SPIN;
    rotateBy(delta);
  }, [rotateBy]);
  useLayoutEffect(() => {
    if (mode !== 'wheel' || !wheelInputRef) return;
    wheelInputRef(rotateFromWheel);
    return () => wheelInputRef(null);
  }, [mode, rotateFromWheel, wheelInputRef]);

  useRadialWheelInput(root, rotateFromWheel, mode === 'wheel');
  useRadialWheelInput(backdrop, rotateFromWheel, mode === 'wheel');
  useRadialWheelInput(panel, (input) => scrollColorPanel(panel.current, input), mode !== 'wheel');

  const pointerAngle = (e: React.PointerEvent) => (Math.atan2(e.clientX - cx, cy - e.clientY) * 180) / Math.PI;

  function startDrag(e: React.PointerEvent<Element>, onTile: boolean, hex: string | null) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();
    stopInertia();
    drag.current = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastAngle: pointerAngle(e),
      moved: false,
      startedOnTile: onTile,
      tileHex: hex,
    };
    velocitySamples.current = [{ angle: drag.current.lastAngle, time: performance.now() }];
    if (e.currentTarget.setPointerCapture) {
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    }
  }

  function moveDrag(e: React.PointerEvent<Element>) {
    const state = drag.current;
    if (!state || state.id !== e.pointerId) return;
    const dist = Math.hypot(e.clientX - state.startX, e.clientY - state.startY);
    if (!state.moved && dist < DRAG_THRESHOLD) return;
    if (!state.moved) {
      state.moved = true;
      setSpinning(true);
    }
    const angle = pointerAngle(e);
    const delta = wrapDelta(angle - state.lastAngle);
    state.lastAngle = angle;
    setRotation((value) => fmt(value + delta));
    velocitySamples.current.push({ angle, time: performance.now() });
    if (velocitySamples.current.length > 12) velocitySamples.current.shift();
  }

  function endDrag(e: React.PointerEvent<Element>) {
    const state = drag.current;
    if (!state || state.id !== e.pointerId) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture && e.currentTarget.hasPointerCapture(e.pointerId)) {
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    }
    if (!state.moved) {
      // Tap: select tile or close
      if (state.startedOnTile && state.tileHex) {
        onSelectColor(state.tileHex);
      } else {
        onClose();
      }
      setSpinning(false);
      return;
    }
    // Launch inertia
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setSpinning(false);
      return;
    }
    const velocity = computeAngularVelocity(velocitySamples.current);
    velocitySamples.current = [];
    if (Math.abs(velocity) < 12) {
      setSpinning(false);
      return;
    }
    let v = velocity;
    let lastTime = performance.now();
    const coast = () => {
      const now = performance.now();
      const dt = Math.min(0.05, (now - lastTime) / 1000);
      lastTime = now;
      const { deltaAngle, nextVelocity, stopped } = stepInertia(v, dt);
      v = nextVelocity;
      if (stopped) {
        inertia.current = null;
        setSpinning(false);
        return;
      }
      setRotation((value) => fmt(value + deltaAngle));
      inertia.current = { velocity: v, rafId: requestAnimationFrame(coast), lastTime };
    };
    inertia.current = { velocity: v, rafId: requestAnimationFrame(coast), lastTime };
  }

  const activeCell = useMemo(() => allCells.find((cell) => sameHex(cell.hex, current)) ?? null, [current]);
  const darkSurface = useDarkPenSurface();

  const label = (cell: FanCell, fontSize: number) => {
    const flip = normDeg(cell.angle + rotation) > 180;
    const [x, y] = polar(cell.radius, cell.angle);
    return <text x={fmt(x)} y={fmt(y)} className="rcw-label" fontSize={fontSize} fill={contrastTextColor(cell.hex)}
      textAnchor="middle" dominantBaseline="central" transform={`rotate(${fmt(cell.angle - 90 + (flip ? 180 : 0))} ${fmt(x)} ${fmt(y)})`}>
      {cell.label}</text>;
  };

  const tile = (cell: FanCell, className: string, fontSize: number) => <g key={cell.key} className="rcw-tile">
    <path className={className} d={cell.path} fill={cell.hex} data-hex={cell.hex} data-code={cell.code}
      aria-label={`${cell.code} ${cell.name} ${cell.hex}`}>
      <title>{`${cell.code} · ${cell.name} · ${cell.hex}`}</title>
    </path>
    {label(cell, fontSize)}
  </g>;

  const eyedropper = <CanvasEyedropper active={picking} onPick={(hex) => { setPicking(false); onSelectColor(hex); }}
    onCancel={() => setPicking(false)} />;

  if (mode !== 'wheel') {
    const place = placeMicroPanel({ x: cx, y: cy }, quadrant, MICRO_WIDTH, panelHeight || 340, viewport);
    return <>
      <LiquidSurface as="div" ref={panel} tier="surface" bucket="lg-refract-card" darkTone={darkSurface}
        className={`rcw-micro${picking ? ' is-picking' : ''}`} data-ink-pen-ui="color-wheel" data-wheel-zone="color-wheel" data-quadrant={quadrant}
        role="dialog" aria-label="颜色" style={{ left: place.left, top: place.top, width: MICRO_WIDTH }}>
        <ModeSwitch mode={mode} setMode={setMode} onPick={() => setPicking(true)} />
        <Readout current={current} isEditingSelection={isEditingSelection} />
        {mode === 'curated'
          ? <CuratedPanel current={current} recentColors={recentColors} onSelectColor={onSelectColor} />
          : <HslPanel color={current} onSelectColor={onSelectColor} onPreviewColor={onPreviewColor} />}
      </LiquidSurface>
      {eyedropper}
    </>;
  }

  const controlAngles = CONTROL_ANGLES_BY_QUADRANT[quadrant];
  const controls: { key: string; node: React.ReactNode; label: string; active?: boolean; onClick(): void; className?: string }[] = [
    { key: 'pick', label: '画布吸管取色', node: <Pipette size={16} strokeWidth={1.9} />, onClick: () => setPicking(true), className: 'is-icon' },
    { key: 'hsl', label: 'HSL', node: <><span className="rcw-dot" style={{ background: current }} />HSL</>, onClick: () => setMode('hsl') },
    { key: 'curated', label: '精选', node: <><span className="rcw-dot" style={{ background: current }} />精选</>, onClick: () => setMode('curated') },
    { key: 'swatch', label: '色卡', node: <><span className="rcw-dot" style={{ background: current }} />色卡</>, active: true, onClick: () => setMode('wheel') },
  ];

  return <>
    {mode === 'wheel' && <div ref={backdrop} className="rcw-backdrop" data-ink-pen-ui="color-wheel-backdrop" data-wheel-zone="color-wheel"
      onPointerDown={(e) => startDrag(e, false, null)}
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag} />}
    <div ref={root} className={`rcw-fan${picking ? ' is-picking' : ''}`} data-glass-tone={darkSurface ? 'dark' : undefined} data-ink-pen-ui="color-wheel" data-wheel-zone="color-wheel" data-quadrant={quadrant}
      role="dialog" aria-label={`${isEditingSelection ? '编辑选区颜色 · ' : ''}同心色卡扇：滚轮或拖动旋转，点击色块选色`}
      style={{ left: cx - half, top: cy - half, width: scaledSize, height: scaledSize }}>
      <svg className="rcw-svg" viewBox={`0 0 ${SVG_SIZE} ${SVG_SIZE}`} width={scaledSize} height={scaledSize}
        onPointerDown={(e) => {
          const target = e.target instanceof Element ? e.target.closest('[data-hex]') : null;
          startDrag(e, Boolean(target), target?.getAttribute('data-hex') ?? null);
        }}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}>
        <g className={`rcw-rotor${spinning ? ' is-spinning' : ''}`} style={{ transform: `rotate(${rotation}deg)` }}>
          {grayBands.map((band) => <g key={band.group} className="rcw-gray-band" data-gray-group={band.group}>
            {band.cells.map((cell) => tile(cell, 'rcw-cell rcw-gray', 8))}
          </g>)}
          {fanColumns.map((column) => <g key={column.key} className="rcw-column" data-column={column.key} data-depth={column.cells.length}>
            {column.cells.map((cell) => tile(cell, 'rcw-cell rcw-chip', 8.5))}
          </g>)}
          {activeCell && <path className="rcw-active-ring" pointerEvents="none" stroke={contrastTextColor(activeCell.hex)}
            d={annularSector(activeCell.r0 + 1.4, activeCell.r1 - 1.4, activeCell.a0 + (1.4 / activeCell.r0) * (180 / Math.PI),
              activeCell.a1 - (1.4 / activeCell.r0) * (180 / Math.PI))} />}
        </g>
      </svg>
      {controls.map((control, i) => {
        const angle = controlAngles[i];
        const rad = (angle * Math.PI) / 180;
        const r = CONTROL_RADII[i] * uiScale;
        const x = half + r * Math.sin(rad);
        const y = half - r * Math.cos(rad);
        return <button key={control.key} type="button" data-fan-control={control.key}
          className={`lg-control rcw-float${control.active ? ' is-active' : ''}${control.className ? ` ${control.className}` : ''}`}
          style={{ left: fmt(x), top: fmt(y) }} aria-label={control.label} title={control.label} aria-pressed={control.active ?? false}
          onClick={(e) => { e.stopPropagation(); control.onClick(); }}>
          <span className="lg-refract-backdrop" data-refract-bucket="pill-lg" aria-hidden="true" />
          {control.node}
        </button>;
      })}
    </div>
    {eyedropper}
  </>;
}

// ── Capsule fallback card ────────────────────────────────────────────────────
function ColorCard({
  color, recentColors, isEditingSelection = false, anchorRect, preferredSide = 'right', onSelectColor, onPreviewColor, onClose,
}: RadialColorWheelProps) {
  const viewport = useViewport();
  const current = normalizeHex(color) ?? '#000000';
  const [mode, setMode] = useState<WheelMode>('wheel');
  const [picking, setPicking] = useState(false);
  const [card, cardHeight] = useMeasuredHeight(true);
  usePickerKeys(!picking, onClose);
  useRadialWheelInput(card, (input) => scrollColorPanel(card.current, input));
  const position = placeNear(anchorRect, preferredSide, CARD_WIDTH, cardHeight || 380, viewport);
  const darkSurface = useDarkPenSurface();

  return <>
    <LiquidSurface as="div" ref={card} tier="surface" bucket="lg-refract-card" darkTone={darkSurface}
      className={`rcw-card${picking ? ' is-picking' : ''}`} data-ink-pen-ui="color-wheel" data-wheel-zone="color-wheel" role="dialog" aria-label="颜色"
      style={{ left: position.left, top: position.top, width: CARD_WIDTH }}>
      <ModeSwitch mode={mode} setMode={setMode} onPick={() => setPicking(true)} />
      <Readout current={current} isEditingSelection={isEditingSelection} />
      {mode === 'wheel' && <SwatchStrips current={current} onSelectColor={onSelectColor} />}
      {mode === 'curated' && <CuratedPanel current={current} recentColors={recentColors} onSelectColor={onSelectColor} />}
      {mode === 'hsl' && <HslPanel color={current} onSelectColor={onSelectColor} onPreviewColor={onPreviewColor} />}
    </LiquidSurface>
    <CanvasEyedropper active={picking} onPick={(hex) => { setPicking(false); onSelectColor(hex); }} onCancel={() => setPicking(false)} />
  </>;
}

// ── Shared pieces ────────────────────────────────────────────────────────────
function ModeSwitch({ mode, setMode, onPick }: { mode: WheelMode; setMode(mode: WheelMode): void; onPick(): void }) {
  return <div className="rcw-switch">
    <div className="rcw-tabs" role="tablist" aria-label="取色模式">
      {MODES.map((item) => <button key={item.mode} type="button" role="tab" aria-selected={mode === item.mode}
        className={mode === item.mode ? 'is-active' : undefined} onClick={() => setMode(item.mode)}>{item.label}</button>)}
    </div>
    <button type="button" className="rcw-icon-button" aria-label="画布吸管取色" title="画布吸管取色" onClick={onPick}>
      <Pipette size={14} strokeWidth={2} />
    </button>
  </div>;
}

function Readout({ current, isEditingSelection }: { current: string; isEditingSelection: boolean }) {
  const match = findScientificCode(current);
  return <div className="rcw-readout">
    <span className="rcw-orb" style={{ background: current }} />
    <span className="rcw-hex">{current}</span>
    <span className="rcw-code">{isEditingSelection ? '编辑选区' : match ? `${match.code} · ${match.family}` : '自定义'}</span>
  </div>;
}

function swatchButton(code: string, name: string, hex: string, current: string, onSelectColor: (hex: string) => void, className: string) {
  return <button key={code} type="button" className={`${className}${sameHex(hex, current) ? ' is-active' : ''}`}
    style={{ background: hex, ['--rcw-ring' as string]: contrastTextColor(hex) }} aria-label={`${code} ${name} ${hex}`}
    title={`${code} · ${name} · ${hex}`} onClick={() => onSelectColor(hex)} />;
}

function SwatchStrips({ current, onSelectColor }: { current: string; onSelectColor(hex: string): void }) {
  return <div className="rcw-strips">
    <div className="rcw-strip-grid">
      {COLOR_COLUMNS.map((column) => <div key={column.key} className="rcw-strip" title={column.name} data-column={column.key}>
        {[...column.tones].reverse().map((tone) => swatchButton(tone.code, tone.name, tone.hex, current, onSelectColor, 'rcw-strip-chip'))}
      </div>)}
    </div>
    <div className="rcw-gray-strip">
      {grayGroups.map((group) => <div key={group[0].group} className="rcw-gray-group">
        {group.map((swatch) => swatchButton(swatch.code, swatch.name, swatch.hex, current, onSelectColor, 'rcw-gray-chip'))}
      </div>)}
    </div>
  </div>;
}

function CuratedPanel({ current, recentColors, onSelectColor }: { current: string; recentColors: string[]; onSelectColor(hex: string): void }) {
  const recents = recentColors.slice(0, 6);
  return <div className="rcw-curated">
    {CURATED_INK_GROUPS.map((group) => <section key={group.key} className="rcw-curated-group">
      <div className="rcw-caption">{group.name}</div>
      <div className="rcw-curated-row">
        {group.inks.map((item) => <button key={item.code} type="button" title={`${item.code} · ${item.name} · ${item.hex}`}
          aria-label={`${item.name} ${item.hex}`} className={`rcw-ink${sameHex(item.hex, current) ? ' is-active' : ''}`}
          style={{ background: item.hex, color: contrastTextColor(item.hex) }} onClick={() => onSelectColor(item.hex)}>
          <span>{item.code}</span>
        </button>)}
      </div>
    </section>)}
    {recents.length > 0 && <section className="rcw-curated-group">
      <div className="rcw-caption">最近使用</div>
      <div className="rcw-recents" role="group" aria-label="最近使用">
        {recents.map((hex, i) => <button key={`${hex}-${i}`} type="button" className={`rcw-recent${sameHex(hex, current) ? ' is-active' : ''}`}
          style={{ background: hex }} aria-label={`最近使用 ${hex}`} title={hex} onClick={() => onSelectColor(hex)} />)}
      </div>
    </section>}
  </div>;
}

function HslPanel({ color, onSelectColor, onPreviewColor }: {
  color: string;
  onSelectColor(hex: string): void;
  onPreviewColor?(hex: string | null): void;
}) {
  const [hsl, setHsl] = useState<Hsl>(() => hexToHsl(color));
  const [text, setText] = useState(color);
  const emitted = useRef(color);
  const live = useRef<string | null>(null);

  // Follow external color changes while keeping hue stable for grays.
  useEffect(() => {
    if (sameHex(color, emitted.current)) return;
    emitted.current = color;
    const next = hexToHsl(color);
    setHsl((previous) => next.s < 0.5 || next.l <= 0.5 || next.l >= 99.5 ? { ...next, h: previous.h } : next);
    setText(color);
  }, [color]);

  const preview = (next: Hsl) => {
    setHsl(next);
    const hex = hslToHex(next.h, next.s, next.l);
    live.current = hex;
    setText(hex);
    onPreviewColor?.(hex);
  };
  const commit = () => {
    const hex = live.current;
    live.current = null;
    onPreviewColor?.(null);
    if (!hex) return;
    emitted.current = hex;
    onSelectColor(hex);
  };

  const field = useFieldDrag((x, y) => preview({ h: hsl.h, s: x * 100, l: (1 - y) * 100 }), commit);
  const hue = useFieldDrag((x) => preview({ ...hsl, h: x * 360 }), commit);
  const commitText = () => {
    const hex = normalizeHex(text);
    if (!hex) {
      setText(color);
      return;
    }
    if (sameHex(hex, color)) return;
    emitted.current = hex;
    setHsl(hexToHsl(hex));
    onSelectColor(hex);
  };

  const pure = hslToHex(hsl.h, 100, 50);
  const valid = normalizeHex(text) !== null;
  return <div className="rcw-hsl">
    <div className="rcw-sl-field" role="slider" aria-label="饱和度与亮度" aria-valuetext={`饱和度 ${Math.round(hsl.s)}%，亮度 ${Math.round(hsl.l)}%`}
      aria-valuenow={Math.round(hsl.s)} tabIndex={0} style={{ ['--rcw-hue' as string]: pure }} {...field}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 10 : 2;
        const moves: Record<string, Partial<Hsl>> = {
          ArrowLeft: { s: Math.max(0, hsl.s - step) }, ArrowRight: { s: Math.min(100, hsl.s + step) },
          ArrowUp: { l: Math.min(100, hsl.l + step) }, ArrowDown: { l: Math.max(0, hsl.l - step) },
        };
        if (!moves[e.key]) return;
        e.preventDefault();
        e.stopPropagation();
        preview({ ...hsl, ...moves[e.key] });
        commit();
      }}>
      <span className="rcw-sl-thumb" style={{ left: `${hsl.s}%`, top: `${100 - hsl.l}%`, background: hslToHex(hsl.h, hsl.s, hsl.l) }} />
    </div>
    <div className="rcw-hue-track" role="slider" aria-label="色相" aria-valuemin={0} aria-valuemax={360} aria-valuenow={Math.round(hsl.h)}
      tabIndex={0} {...hue}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        e.stopPropagation();
        const step = (e.shiftKey ? 15 : 3) * (e.key === 'ArrowLeft' ? -1 : 1);
        preview({ ...hsl, h: (hsl.h + step + 360) % 360 });
        commit();
      }}>
      <span className="rcw-hue-thumb" style={{ left: `${(hsl.h / 360) * 100}%`, background: pure }} />
    </div>
    <div className="rcw-hsl-row">
      <label className={`rcw-hex-input${valid ? '' : ' is-invalid'}`}>
        <span>HEX</span>
        <input value={text} spellCheck={false} maxLength={9} aria-label="十六进制颜色"
          onChange={(e) => setText(e.target.value)} onBlur={commitText}
          onKeyDown={(e) => { if (e.key === 'Enter') commitText(); }} />
      </label>
      <span className="rcw-hsl-values">
        H {Math.round(hsl.h)}° · S {Math.round(hsl.s)}% · L {Math.round(hsl.l)}%
      </span>
    </div>
  </div>;
}
