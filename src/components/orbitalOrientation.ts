import { PRISM_ANGLE_MAX, PRISM_ANGLE_MIN, PRISM_STOPS } from './colorWheelPalette';
import type { CanvasTargetId } from '../types/ink';

const WRITABLE_PEN_TARGET_KINDS = new Set(['canvas', 'pdf', 'docx', 'companion']);

export function resolvePenWheelTarget(
  focusedKind: string | undefined,
  focusedTarget: CanvasTargetId | null | undefined,
  lastWritableTarget: CanvasTargetId | undefined,
  visibleWritableTargets: readonly CanvasTargetId[],
): CanvasTargetId | undefined {
  if (focusedKind && WRITABLE_PEN_TARGET_KINDS.has(focusedKind)) return focusedTarget ?? undefined;
  if (!visibleWritableTargets.length) return undefined;
  if (lastWritableTarget && visibleWritableTargets.includes(lastWritableTarget)) return lastWritableTarget;
  return visibleWritableTargets[0];
}

export const ORBITAL_GEOMETRY = {
  primary: 0, history: 76, quick: 156, size: 184, opacity: 159, smoothing: 134,
  tools: 235, subArc: 308, lenses: 297, prism: 344, selectionKind: 384, originOffset: 48, dailyStage: 316, expandedStage: 416, outerArc: 368,
} as const;

export type OrbitalOrientation = 'up-left' | 'up-right' | 'down-left' | 'down-right' | 'left' | 'right' | 'up' | 'down';
export type OrbitalMode = 'compact' | 'daily' | 'expanded' | 'detail';

interface OrientationSpec {
  baseDeg: number;
  dir: 1 | -1;
  planeW: number;
  planeH: number;
  originX: number;
  originY: number;
  sliderRange: readonly [number, number];
  labelAlign: 'left' | 'right';
  sideLight: 1 | -1;
}

export const ORBITAL_ORIENTATIONS: Readonly<Record<OrbitalOrientation, OrientationSpec>> = {
  'up-left': { baseDeg: 180, dir: 1, planeW: 416, planeH: 416, originX: 368, originY: 368, sliderRange: [14, 68], labelAlign: 'left', sideLight: 1 },
  'up-right': { baseDeg: 0, dir: -1, planeW: 416, planeH: 416, originX: 48, originY: 368, sliderRange: [14, 68], labelAlign: 'right', sideLight: -1 },
  'down-left': { baseDeg: 180, dir: -1, planeW: 416, planeH: 416, originX: 368, originY: 48, sliderRange: [14, 68], labelAlign: 'left', sideLight: 1 },
  'down-right': { baseDeg: 0, dir: 1, planeW: 416, planeH: 416, originX: 48, originY: 48, sliderRange: [14, 68], labelAlign: 'right', sideLight: -1 },
  left: { baseDeg: 135, dir: 1, planeW: 416, planeH: 600, originX: 368, originY: 300, sliderRange: [34, 88], labelAlign: 'left', sideLight: 1 },
  right: { baseDeg: 45, dir: -1, planeW: 416, planeH: 600, originX: 48, originY: 300, sliderRange: [34, 88], labelAlign: 'right', sideLight: -1 },
  up: { baseDeg: 225, dir: 1, planeW: 600, planeH: 416, originX: 300, originY: 368, sliderRange: [34, 88], labelAlign: 'left', sideLight: 1 },
  down: { baseDeg: 135, dir: -1, planeW: 600, planeH: 416, originX: 300, originY: 48, sliderRange: [34, 88], labelAlign: 'left', sideLight: 1 },
};

export function orbitalSelectionBadgeAnchor(orientation: OrbitalOrientation): {
  left?: number; right?: number; top: number; transform: string;
} {
  const { originX, originY, planeW } = ORBITAL_ORIENTATIONS[orientation];
  const offsets = {
    'up-left': [-44, 24], 'up-right': [44, 24],
    'down-left': [-44, -24], 'down-right': [44, -24],
    left: [28, 52], right: [-28, 52], up: [44, 18], down: [44, -18],
  } as const;
  const [dx, dy] = offsets[orientation];
  const rightAligned = orientation === 'up-left' || orientation === 'down-left' || orientation === 'left';
  return {
    ...(rightAligned ? { right: planeW - (originX + dx) } : { left: originX + dx }),
    top: originY + dy,
    transform: 'translateY(-50%)',
  };
}

export function orbitalSelectionBadgeWidth(count: number) {
  return Math.min(64, 50 + String(count).length * 7);
}

export interface OrbitalSelectionGeometry {
  selectionKindVisible?: boolean;
  selectionBadgeCount?: number;
}

type OrientationInput = OrbitalOrientation | boolean;

function resolveOrientation(value: OrientationInput): OrbitalOrientation {
  return typeof value === 'boolean' ? (value ? 'up-right' : 'up-left') : value;
}

export function orbitalPoint(radius: number, angle: number, orientationOrMirrored: OrientationInput = false) {
  const orientation = resolveOrientation(orientationOrMirrored);
  if (orientation === 'up-left' || orientation === 'up-right') {
    // The classic corners use the same sine and cosine to preserve exact mirror coordinates.
    const radians = angle * Math.PI / 180;
    return { x: (orientation === 'up-right' ? radius : -radius) * Math.cos(radians) + 0, y: -radius * Math.sin(radians) + 0 };
  }
  const { baseDeg, dir } = ORBITAL_ORIENTATIONS[orientation];
  const radians = (baseDeg + dir * angle) * Math.PI / 180;
  return { x: radius * Math.cos(radians) + 0, y: radius * Math.sin(radians) + 0 };
}

export function orbitalPosition(radius: number, angle: number, orientationOrMirrored: OrientationInput = false) {
  const { originX, originY } = ORBITAL_ORIENTATIONS[resolveOrientation(orientationOrMirrored)];
  const { x, y } = orbitalPoint(radius, angle, orientationOrMirrored);
  return { left: originX + x, top: originY + y };
}

function coordinates(radius: number, angle: number, orientationOrMirrored: OrientationInput, offset: number) {
  const { left, top } = orbitalPosition(radius, angle, orientationOrMirrored);
  return `${(left + offset).toFixed(4)} ${(top + offset).toFixed(4)}`;
}

export function orbitalArc(radius: number, start: number, end: number, orientationOrMirrored: OrientationInput = false, offset = 0) {
  const { dir } = ORBITAL_ORIENTATIONS[resolveOrientation(orientationOrMirrored)];
  const sweep = Number((start < end) === (dir === 1));
  return `M${coordinates(radius, start, orientationOrMirrored, offset)} A${radius} ${radius} 0 0 ${sweep} ${coordinates(radius, end, orientationOrMirrored, offset)}`;
}

export function orbitalRibbon(radius: number, width: number, start: number, end: number, orientationOrMirrored: OrientationInput = false, offset = 0) {
  const cap = width / 2;
  const outer = radius + cap;
  const inner = radius - cap;
  const sweep = Number(ORBITAL_ORIENTATIONS[resolveOrientation(orientationOrMirrored)].dir === 1);
  return [orbitalArc(outer, start, end, orientationOrMirrored, offset),
    `A${cap} ${cap} 0 0 ${sweep} ${coordinates(inner, end, orientationOrMirrored, offset)}`,
    `A${inner} ${inner} 0 0 ${1 - sweep} ${coordinates(inner, start, orientationOrMirrored, offset)}`,
    `A${cap} ${cap} 0 0 ${sweep} ${coordinates(outer, start, orientationOrMirrored, offset)} Z`].join(' ');
}

export function orbitalSpectrum(orientationOrMirrored: OrientationInput = false) {
  const orientation = resolveOrientation(orientationOrMirrored);
  const { baseDeg, dir, originX, originY } = ORBITAL_ORIENTATIONS[orientation];
  const stops = dir === -1 ? [...PRISM_STOPS].reverse() : PRISM_STOPS;
  const center = `at ${originX}px ${originY}px in srgb`;
  if (orientation === 'up-left' || orientation === 'up-right') {
    const colors = stops.map(({ hex, angle }) => `${hex} ${orientation === 'up-right' ? 90 - angle : 270 + angle}deg`);
    return `conic-gradient(${center}, ${colors.join(', ')})`;
  }
  const bisector = baseDeg + dir * 45;
  const fromDeg = ((bisector - 90) % 360 + 360) % 360;
  const colors = stops.map(({ hex, angle }) => `${hex} ${180 + dir * (angle - 45)}deg`);
  return `conic-gradient(from ${fromDeg}deg ${center}, ${colors.join(', ')})`;
}

type StageRect = Pick<DOMRectReadOnly, 'left' | 'right' | 'bottom'> & Partial<Pick<DOMRectReadOnly, 'top'>>;

export function projectOrbitalAngle(clientX: number, clientY: number, stageRect: StageRect, scale: number,
  orientationOrMirrored: OrientationInput, start: number, end: number): number {
  const orientation = resolveOrientation(orientationOrMirrored);
  const { baseDeg, dir, originX, originY, planeW, planeH } = ORBITAL_ORIENTATIONS[orientation];
  if (typeof orientationOrMirrored === 'boolean') {
    // Legacy callers can pass a stage whose measured span differs from the nominal plane.
    const cx = orientationOrMirrored ? stageRect.left + originX * scale : stageRect.right - (planeW - originX) * scale;
    const cy = stageRect.bottom - (planeH - originY) * scale;
    const rawDeg = Math.atan2(cy - clientY, (clientX - cx) * (orientationOrMirrored ? 1 : -1)) * 180 / Math.PI;
    const localAngle = rawDeg < (start + end) / 2 - 180 ? rawDeg + 360 : rawDeg;
    return Math.min(end, Math.max(start, localAngle));
  }
  const cx = stageRect.top === undefined && orientation === 'up-left'
    ? stageRect.right - (planeW - originX) * scale : stageRect.left + originX * scale;
  const cy = (stageRect.top ?? (stageRect.bottom - planeH * scale)) + originY * scale;
  const pointerDeg = Math.atan2(clientY - cy, clientX - cx) * 180 / Math.PI;
  const bisector = baseDeg + dir * 45;
  const delta = ((pointerDeg - bisector) % 360 + 540) % 360 - 180;
  return Math.min(end, Math.max(start, 45 + dir * delta));
}

export interface SafeBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const PEN_WHEEL_DRAG_THRESHOLD = 6;
export const PEN_WHEEL_EDGE_SNAP_PX = 28;
export const PEN_WHEEL_STORAGE_KEY = 'inkos.radialPenWheel.position.v1';

export interface StoredWheelAnchor {
  rx: number;
  ry: number;
  edgeX: 'left' | 'right' | null;
  edgeY: 'top' | 'bottom' | null;
}

export interface OrbitalExtent {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function clamp(value: number, min: number, max: number) {
  // A region narrower than the requested insets has only one usable center.
  return min > max ? (min + max) / 2 : Math.min(max, Math.max(min, value));
}

function centerRange(bounds: SafeBounds, scale: number): OrbitalExtent {
  const inset = ORBITAL_GEOMETRY.originOffset * scale;
  const insetX = Math.min(inset, (bounds.right - bounds.left) / 2);
  const insetY = Math.min(inset, (bounds.bottom - bounds.top) / 2);
  return { minX: bounds.left + insetX, maxX: bounds.right - insetX, minY: bounds.top + insetY, maxY: bounds.bottom - insetY };
}

export function clampOrbCenter(x: number, y: number, safeBounds: SafeBounds, scale: number) {
  const { minX, maxX, minY, maxY } = centerRange(safeBounds, scale);
  return { x: clamp(x, minX, maxX), y: clamp(y, minY, maxY) };
}

export function snapOrbCenterToEdges(x: number, y: number, safeBounds: SafeBounds, scale: number, threshold = PEN_WHEEL_EDGE_SNAP_PX) {
  const { minX, maxX, minY, maxY } = centerRange(safeBounds, scale);
  const clamped = clampOrbCenter(x, y, safeBounds, scale);
  const edgeX = clamped.x - minX <= threshold ? 'left' : maxX - clamped.x <= threshold ? 'right' : null;
  const edgeY = clamped.y - minY <= threshold ? 'top' : maxY - clamped.y <= threshold ? 'bottom' : null;
  const snappedX = edgeX === 'left' ? minX : edgeX === 'right' ? maxX : clamped.x;
  const snappedY = edgeY === 'top' ? minY : edgeY === 'bottom' ? maxY : clamped.y;
  const anchor: StoredWheelAnchor = {
    rx: maxX > minX ? (snappedX - minX) / (maxX - minX) : 1,
    ry: maxY > minY ? (snappedY - minY) / (maxY - minY) : 1,
    edgeX,
    edgeY,
  };
  return { x: snappedX, y: snappedY, anchor };
}

export function resolveStoredAnchor(anchor: StoredWheelAnchor, safeBounds: SafeBounds, scale: number) {
  const { minX, maxX, minY, maxY } = centerRange(safeBounds, scale);
  const x = anchor.edgeX === 'left' ? minX : anchor.edgeX === 'right' ? maxX : minX + anchor.rx * (maxX - minX);
  const y = anchor.edgeY === 'top' ? minY : anchor.edgeY === 'bottom' ? maxY : minY + anchor.ry * (maxY - minY);
  return { x: clamp(x, minX, maxX), y: clamp(y, minY, maxY) };
}

export function mirrorStoredAnchor(anchor: StoredWheelAnchor): StoredWheelAnchor {
  return { ...anchor, rx: 1 - anchor.rx, edgeX: anchor.edgeX === 'left' ? 'right' : anchor.edgeX === 'right' ? 'left' : null };
}

export function loadStoredWheelAnchor(): StoredWheelAnchor | null {
  try {
    const stored = localStorage.getItem(PEN_WHEEL_STORAGE_KEY);
    if (stored === null) return null;
    const { rx, ry, edgeX, edgeY } = JSON.parse(stored) as Partial<StoredWheelAnchor>;
    if (typeof rx !== 'number' || !Number.isFinite(rx) || typeof ry !== 'number' || !Number.isFinite(ry)
      || (edgeX !== 'left' && edgeX !== 'right' && edgeX !== null)
      || (edgeY !== 'top' && edgeY !== 'bottom' && edgeY !== null)) return null;
    return { rx, ry, edgeX, edgeY };
  } catch {
    return null;
  }
}

export function saveStoredWheelAnchor(anchor: StoredWheelAnchor | null) {
  try {
    if (anchor === null) localStorage.removeItem(PEN_WHEEL_STORAGE_KEY);
    else localStorage.setItem(PEN_WHEEL_STORAGE_KEY, JSON.stringify(anchor));
  } catch {
    // Position remains usable for the session when storage is unavailable.
  }
}

const orbit = ORBITAL_GEOMETRY;
const labelWidth = 92;

function box(x: number, y: number, halfWidth: number, halfHeight = halfWidth): OrbitalExtent {
  return { minX: x - halfWidth, maxX: x + halfWidth, minY: y - halfHeight, maxY: y + halfHeight };
}

function combine(a: OrbitalExtent, b: OrbitalExtent): OrbitalExtent {
  return { minX: Math.min(a.minX, b.minX), maxX: Math.max(a.maxX, b.maxX), minY: Math.min(a.minY, b.minY), maxY: Math.max(a.maxY, b.maxY) };
}

function scaleExtent(extent: OrbitalExtent, scale: number): OrbitalExtent {
  return { minX: extent.minX * scale, maxX: extent.maxX * scale, minY: extent.minY * scale, maxY: extent.maxY * scale };
}

function unitOrbitalRects(orientation: OrbitalOrientation, mode: OrbitalMode, selection: OrbitalSelectionGeometry = {}): OrbitalExtent[] {
  const rects = [box(0, 0, 32)];
  if (selection.selectionBadgeCount !== undefined) {
    const { originX, originY, planeW } = ORBITAL_ORIENTATIONS[orientation];
    const anchor = orbitalSelectionBadgeAnchor(orientation);
    const width = orbitalSelectionBadgeWidth(selection.selectionBadgeCount);
    const minX = anchor.left !== undefined ? anchor.left - originX : planeW - anchor.right! - originX - width;
    rects.push(box(minX + width / 2, anchor.top - originY, width / 2, 12));
  }
  if (mode === 'compact') return rects;

  const { baseDeg, dir, sliderRange, labelAlign } = ORBITAL_ORIENTATIONS[orientation];
  const bead = (radius: number, angle: number, halfWidth: number, halfHeight?: number) => {
    const { x, y } = orbitalPoint(radius, angle, orientation);
    rects.push(box(x, y, halfWidth, halfHeight));
  };
  // Use small annular sections so a PDF bar beside the fan can use its empty corners.
  const ribbon = (radius: number, halfWidth: number, start: number, end: number) => {
    const criticalAngles = [-90, 0, 90, 180, 270, 360].map((angle) => dir * (angle - baseDeg));
    for (let a = start; a < end; a += 10) {
      const b = Math.min(end, a + 10);
      const angles = [a, b, ...criticalAngles.filter((angle) => angle > a && angle < b)];
      const points = angles.flatMap((angle) => [radius - halfWidth, radius + halfWidth].map((r) => {
        const { x, y } = orbitalPoint(r, angle, orientation);
        return box(x, y, 0);
      }));
      rects.push(points.reduce(combine));
    }
    bead(radius, start, halfWidth);
    bead(radius, end, halfWidth);
  };

  bead(orbit.history, 17, 30);
  bead(orbit.history, 71, 30);
  ribbon(orbit.tools, 29, 5, 85);
  if (mode === 'expanded') {
    for (const radius of [orbit.size, orbit.opacity, orbit.smoothing]) {
      const [start, end] = sliderRange;
      ribbon(radius, 5, start, end);
      const { x, y } = orbitalPoint(radius, end, orientation);
      const labelCenter = x + (labelAlign === 'left' ? 1 : -1) * (10 + labelWidth / 2);
      rects.push(box(labelCenter, y, labelWidth / 2, 7));
    }
    for (let index = 0; index < 8; index++) bead(orbit.lenses, 84.5 - index * 9, 17.6);
    bead(orbit.lenses, 13, 16);
    bead(orbit.lenses, 5.5, 18);
    // The movable 16px loupe is wider than the glass wherever it sits on the prism.
    ribbon(orbit.prism, 8, PRISM_ANGLE_MIN, PRISM_ANGLE_MAX);
    if (selection.selectionKindVisible) ribbon(orbit.selectionKind, 22, 11, 83);
  } else {
    ribbon(orbit.quick, 32, 12, 78);
    bead(orbit.quick, 69.5, 24, 12);
  }
  if (mode === 'detail') {
    ribbon(orbit.subArc, 27, 5, 85);
    ribbon(orbit.outerArc, 23, 9.5, 42.5);
    ribbon(orbit.outerArc, 23, 63.5, 80.5);
  }
  return rects;
}

const modes: readonly OrbitalMode[] = ['compact', 'daily', 'expanded', 'detail'];
const unitGeometry = Object.fromEntries((Object.keys(ORBITAL_ORIENTATIONS) as OrbitalOrientation[]).map((orientation) => [
  orientation, Object.fromEntries(modes.map((mode) => {
    const rects = unitOrbitalRects(orientation, mode);
    return [mode, { rects, extent: rects.reduce(combine) }];
  })),
])) as Record<OrbitalOrientation, Record<OrbitalMode, { rects: OrbitalExtent[]; extent: OrbitalExtent }>>;

export function computeOrbitalRects(orientation: OrbitalOrientation, mode: OrbitalMode, scale: number,
  selection: OrbitalSelectionGeometry = {}): readonly OrbitalExtent[] {
  const rects = selection.selectionKindVisible || selection.selectionBadgeCount !== undefined
    ? unitOrbitalRects(orientation, mode, selection) : unitGeometry[orientation][mode].rects;
  return rects.map((rect) => scaleExtent(rect, scale));
}

export function computeOrbitalExtent(orientation: OrbitalOrientation, mode: OrbitalMode, scale: number,
  selection: OrbitalSelectionGeometry = {}): OrbitalExtent {
  if (selection.selectionKindVisible || selection.selectionBadgeCount !== undefined) {
    return scaleExtent(unitOrbitalRects(orientation, mode, selection).reduce(combine), scale);
  }
  return scaleExtent(unitGeometry[orientation][mode].extent, scale);
}

export function applyViewportGuard(dockedX: number, dockedY: number, orientation: OrbitalOrientation, mode: OrbitalMode,
  safeBounds: SafeBounds, scale: number, margin = 8, selection: OrbitalSelectionGeometry = {}) {
  const { minX, maxX, minY, maxY } = computeOrbitalExtent(orientation, mode, scale, selection);
  const cx = clamp(dockedX, safeBounds.left + margin - minX, safeBounds.right - margin - maxX);
  const cy = clamp(dockedY, safeBounds.top + margin - minY, safeBounds.bottom - margin - maxY);
  return { cx, cy, shifted: cx !== dockedX || cy !== dockedY };
}

export function selectOrbitalOrientation(cx: number, cy: number, safeBounds: SafeBounds, scale: number,
  preferredHandedness: 'left' | 'right' = 'right', mode: OrbitalMode = 'daily'): OrbitalOrientation {
  const left = cx - safeBounds.left;
  const right = safeBounds.right - cx;
  const top = cy - safeBounds.top;
  const bottom = safeBounds.bottom - cy;
  const shortSide = Math.min(left + right, top + bottom);
  const longSide = Math.max(left + right, top + bottom);
  const edgeZone = Math.min(168 * scale, shortSide * 0.25);
  const cardinalHalfNeed = Math.min(240 * scale, shortSide * 0.34);
  const halfH = Math.min(left, right);
  const halfV = Math.min(top, bottom);

  if (right <= edgeZone && left > right && halfV >= cardinalHalfNeed) return 'left';
  if (left <= edgeZone && right > left && halfV >= cardinalHalfNeed) return 'right';
  if (bottom <= edgeZone && top > bottom && halfH >= cardinalHalfNeed) return 'up';
  if (top <= edgeZone && bottom > top && halfH >= cardinalHalfNeed) return 'down';

  // Taking the larger span on each axis maximizes both the minimum and the sum of the quadrant spans.
  const horizontal = left > right || (left === right && preferredHandedness === 'right') ? 'left' : 'right';
  const vertical = top >= bottom ? 'up' : 'down';
  const corner = `${vertical}-${horizontal}` as const;
  const quadrantRoom = Math.min(Math.max(left, right), Math.max(top, bottom));
  const extent = computeOrbitalExtent(corner, mode, scale);
  const quadrantNeed = Math.min(horizontal === 'left' ? -extent.minX : extent.maxX, vertical === 'up' ? -extent.minY : extent.maxY);
  const cramped = shortSide <= Math.min(600 * scale, 0.75 * longSide);
  if (cramped && halfH > edgeZone && halfV > edgeZone && quadrantRoom < quadrantNeed) {
    // Cardinal fans can use both halves of the perpendicular axis in a narrow interior.
    const horizontalRoom = Math.min(Math.max(left, right), 2 * halfV);
    const verticalRoom = Math.min(Math.max(top, bottom), 2 * halfH);
    if (horizontalRoom > quadrantRoom && horizontalRoom >= verticalRoom) return horizontal;
    if (verticalRoom > quadrantRoom) return vertical;
  }
  return corner;
}
