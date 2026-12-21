import type { Stroke, StrokePoint } from '../types/ink';

export interface CompactStrokePointsV1 {
  v: 1;
  x0: number;
  y0: number;
  t0: number;
  d: number[];
  tilt?: number[];
}

type WireStroke = Omit<Stroke, 'points'> & { compactPoints: CompactStrokePointsV1 };

export function encodeCompactPoints(points: StrokePoint[]): CompactStrokePointsV1 {
  const quantized = points.map((point) => ({
    x: Math.round(point.x * 100),
    y: Math.round(point.y * 100),
    pressure: Math.round((point.pressure ?? 0.5) * 1000),
    timestamp: Math.round(point.timestamp),
    tiltX: Math.round((point.tiltX ?? 0) * 10),
    tiltY: Math.round((point.tiltY ?? 0) * 10),
  }));
  const first = quantized[0] ?? { x: 0, y: 0, timestamp: 0, pressure: 500, tiltX: 0, tiltY: 0 };
  const d: number[] = [];
  const tilt: number[] = [];
  let prevX = first.x;
  let prevY = first.y;
  let prevT = first.timestamp;
  for (const point of quantized) {
    d.push(point.x - prevX, point.y - prevY, point.pressure, point.timestamp - prevT);
    tilt.push(point.tiltX, point.tiltY);
    prevX = point.x;
    prevY = point.y;
    prevT = point.timestamp;
  }
  const compact: CompactStrokePointsV1 = { v: 1, x0: first.x, y0: first.y, t0: first.timestamp, d };
  if (tilt.some((value) => value !== 0)) compact.tilt = tilt;
  return compact;
}

export function decodeCompactPoints(compact: CompactStrokePointsV1): StrokePoint[] {
  if (compact.v !== 1 || !Array.isArray(compact.d) || compact.d.length % 4 !== 0) return [];
  const points: StrokePoint[] = [];
  let x = compact.x0;
  let y = compact.y0;
  let timestamp = compact.t0;
  for (let index = 0; index < compact.d.length; index += 4) {
    x += compact.d[index];
    y += compact.d[index + 1];
    timestamp += compact.d[index + 3];
    points.push({
      x: x / 100,
      y: y / 100,
      pressure: compact.d[index + 2] / 1000,
      timestamp,
      tiltX: (compact.tilt?.[index / 2] ?? 0) / 10,
      tiltY: (compact.tilt?.[index / 2 + 1] ?? 0) / 10,
    });
  }
  return points;
}

export function encodeStrokeForWire(stroke: Stroke): WireStroke | Stroke {
  if (!stroke.points.length) return stroke;
  const { points, ...rest } = stroke;
  return { ...rest, compactPoints: encodeCompactPoints(points) };
}

export function decodeStrokeFromWire(raw: Record<string, unknown>): Stroke {
  const { compactPoints, ...rest } = raw;
  const points = Array.isArray(raw.points) && raw.points.length
    ? raw.points as StrokePoint[]
    : isCompactPoints(compactPoints) ? decodeCompactPoints(compactPoints) : [];
  return { ...rest, points } as unknown as Stroke;
}

function isCompactPoints(value: unknown): value is CompactStrokePointsV1 {
  if (!value || typeof value !== 'object') return false;
  const compact = value as Partial<CompactStrokePointsV1>;
  return compact.v === 1 && Number.isFinite(compact.x0) && Number.isFinite(compact.y0) &&
    Number.isFinite(compact.t0) && Array.isArray(compact.d) && compact.d.every(Number.isFinite) &&
    compact.d.length % 4 === 0 && (compact.tilt === undefined || Array.isArray(compact.tilt) &&
      compact.tilt.length === compact.d.length / 2 && compact.tilt.every(Number.isFinite));
}
