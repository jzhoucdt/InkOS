import type { StrokePoint } from '../types/ink';
import type { SyncOperation } from './syncClient';

// These fields and scales are the d1 wire format, mirrored in server/app/room_strokes.py.
const fields = ['x', 'y', 'pressure', 'tiltX', 'tiltY', 'timestamp'] as const;
const scales = [100, 100, 1000, 10, 10, 10];
const encoder = new TextEncoder();
// The server adds a client ID (up to 128 ASCII characters) and a 64-bit cursor.
const strokeFrameBudget = 65_536 - 512;

function encodeDeltas(points: StrokePoint[], stride: number) {
  const previous = fields.map(() => 0);
  const deltas: (number | null)[] = [];
  // Round absolute samples first, so quantization error never accumulates.
  for (let index = 0; index < points.length; index = Math.min(index + stride, points.length - 1)) {
    const point = points[index];
    for (const [column, field] of fields.entries()) {
      const sample = point?.[field];
      if (sample == null && column >= 2) {
        deltas.push(null);
        continue;
      }
      const current = Math.round(sample * scales[column]);
      const delta = current - previous[column];
      if (!Number.isSafeInteger(current) || !Number.isSafeInteger(delta)) return;
      deltas.push(delta);
      previous[column] = current;
    }
    if (index === points.length - 1) break;
  }
  return deltas;
}

export function serializeRoomOperation(op: SyncOperation, compact: boolean): string | undefined {
  const value = op.value as { points?: StrokePoint[] } | undefined;
  const points = value?.points;
  if (op.collection === 'strokes' && op.action === 'put' && Array.isArray(points) && points.length) {
    // At least 12 bytes per sample, even for six zeroes. Bound work for very long paths.
    let stride = Math.ceil(points.length / 5500);
    while (true) {
      let samples: StrokePoint[] | { d1: (number | null)[] };
      if (compact) {
        const d1 = encodeDeltas(points, stride);
        if (!d1) return serializeRoomOperation(op, false);
        samples = { d1 };
      } else {
        // Older servers persist operation values verbatim.
        samples = points.filter((_, index) => index % stride === 0 || index === points.length - 1);
      }
      const json = JSON.stringify({ type: 'op', op: { ...op, value: { ...value, points: samples } } });
      if (json.length <= strokeFrameBudget && encoder.encode(json).byteLength <= strokeFrameBudget) return json;
      if (stride >= points.length - 1) return;
      stride *= 2;
    }
  }
  return JSON.stringify({ type: 'op', op });
}

export function decodeRoomOperation<T extends SyncOperation>(op: T): T | undefined {
  if (op.collection !== 'strokes' || op.action !== 'put') return op;
  const value = op.value as { points?: { d1?: unknown } } | undefined;
  const wire = value?.points;
  if (!wire || Array.isArray(wire)) return op;
  const deltas = wire.d1;
  if (!Array.isArray(deltas) || !deltas.length || deltas.length % fields.length) return;
  const previous = fields.map(() => 0);
  const points: Partial<StrokePoint>[] = [];
  for (let offset = 0; offset < deltas.length; offset += fields.length) {
    const point: Partial<StrokePoint> = {};
    for (const [column, field] of fields.entries()) {
      const delta = deltas[offset + column];
      if (delta === null && column >= 2) continue;
      if (!Number.isSafeInteger(delta)) return;
      previous[column] += delta;
      if (!Number.isSafeInteger(previous[column])) return;
      point[field] = previous[column] / scales[column];
    }
    points.push(point);
  }
  return { ...op, value: { ...value, points } };
}
