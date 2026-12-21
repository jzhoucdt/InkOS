export interface ViewportRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PenWheelObstacle {
  cx: number;
  cy: number;
  union: ViewportRect;
  rects: readonly ViewportRect[];
  dragging: boolean;
}

type Listener = (obstacle: PenWheelObstacle | null) => void;

let currentObstacle: PenWheelObstacle | null = null;
const listeners = new Set<Listener>();

export function publishPenWheelObstacle(obstacle: PenWheelObstacle | null) {
  if (currentObstacle === obstacle) return;
  currentObstacle = obstacle;
  for (const listener of listeners) listener(obstacle);
}

export function getPenWheelObstacle() {
  return currentObstacle;
}

export function subscribePenWheelObstacle(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function rectsOverlap(a: ViewportRect, b: ViewportRect, pad = 0) {
  return Math.max(a.left, b.left - pad) < Math.min(a.right, b.right + pad) &&
    Math.max(a.top, b.top - pad) < Math.min(a.bottom, b.bottom + pad);
}

export function computePdfBarDodgeOffset(
  centeredBar: ViewportRect, containerRect: ViewportRect, obstacle: PenWheelObstacle | null,
  gap = 16, edgePadding = 12,
): number {
  if (!obstacle || !rectsOverlap(centeredBar, obstacle.union, gap)) return 0;

  const minShift = containerRect.left + edgePadding - centeredBar.left;
  const maxShift = containerRect.right - edgePadding - centeredBar.right;
  if (minShift > maxShift) return 0;

  const clamp = (shift: number) => Math.max(minShift, Math.min(maxShift, shift));
  const centeredX = (centeredBar.left + centeredBar.right) / 2;
  const away = centeredX > obstacle.cx ? 1 : -1;

  function nearestClearShift(candidates: readonly number[], rects: readonly ViewportRect[], padding: number) {
    let best: number | undefined;
    for (const shift of candidates) {
      const shifted = { ...centeredBar, left: centeredBar.left + shift, right: centeredBar.right + shift };
      if (rects.some((rect) => rectsOverlap(shifted, rect, padding))) continue;
      if (shift === 0) return 0;

      if (best === undefined) {
        best = shift;
        continue;
      }
      const difference = Math.abs(shift) - Math.abs(best);
      const oppositeSides = Math.sign(shift) !== Math.sign(best);
      if (oppositeSides && Math.abs(difference) <= 1 ? away * shift > 0 : difference < 0) best = shift;
    }
    return best;
  }

  function sideShifts(rect: ViewportRect, padding: number) {
    return [
      clamp(Math.min(0, rect.left - padding - centeredBar.right)),
      clamp(Math.max(0, rect.right + padding - centeredBar.left)),
    ];
  }

  const unionDodge = nearestClearShift(sideShifts(obstacle.union, gap), [obstacle.union], 0);
  if (unionDodge !== undefined) return unionDodge;

  const visibleRects = obstacle.rects.filter((rect) => centeredBar.top < rect.bottom + gap &&
    centeredBar.bottom > rect.top - gap);
  if (visibleRects.length === 0) return 0;

  const rowBounds = {
    left: Math.min(...visibleRects.map((rect) => rect.left)),
    right: Math.max(...visibleRects.map((rect) => rect.right)),
    top: centeredBar.top,
    bottom: centeredBar.bottom,
  };
  if (!rectsOverlap(centeredBar, rowBounds, gap)) return 0;
  const rowDodge = nearestClearShift(sideShifts(rowBounds, gap), [rowBounds], 0);
  if (rowDodge !== undefined) return rowDodge;

  // A narrow pane can have room for the bar between individual tracks.
  const trackShifts = (padding: number) => [clamp(0), ...visibleRects.flatMap((rect) => [
    clamp(rect.left - padding - centeredBar.right),
    clamp(rect.right + padding - centeredBar.left),
  ])];
  return nearestClearShift(trackShifts(gap), visibleRects, gap) ??
    nearestClearShift(trackShifts(0), visibleRects, 0) ?? 0;
}
