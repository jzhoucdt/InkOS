import type { StrokePoint } from '../types/ink';

function squaredSegmentDistance(point: StrokePoint, start: StrokePoint, end: StrokePoint): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (!lengthSquared) return (point.x - start.x) ** 2 + (point.y - start.y) ** 2;
  const projection = ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared;
  const position = Math.min(1, Math.max(0, projection));
  return (point.x - start.x - position * dx) ** 2 + (point.y - start.y - position * dy) ** 2;
}

/** Simplify the rendered path to within half a screen pixel of the original samples. */
export function decimatePointsForZoom(points: StrokePoint[], zoom: number): StrokePoint[] {
  if (points.length < 3 || !Number.isFinite(zoom) || zoom <= 0 || zoom >= .75) return points;

  const toleranceSquared = (.5 / zoom) ** 2;
  const last = points.length - 1;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[last] = 1;
  let kept = 2;
  const segments: [number, number][] = [[0, last]];

  while (segments.length) {
    const [start, end] = segments.pop()!;
    let farthest = -1;
    let maxDistance = toleranceSquared;
    for (let index = start + 1; index < end; index++) {
      const distance = squaredSegmentDistance(points[index], points[start], points[end]);
      if (distance > maxDistance) {
        farthest = index;
        maxDistance = distance;
      }
    }
    if (farthest === -1) continue;
    keep[farthest] = 1;
    kept++;
    if (farthest - start > 1) segments.push([start, farthest]);
    if (end - farthest > 1) segments.push([farthest, end]);
  }

  return kept === points.length ? points : points.filter((_, index) => keep[index]);
}
