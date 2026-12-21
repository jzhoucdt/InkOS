import { describe, expect, it } from 'vitest';
import type { Stroke, StrokePoint } from '../../types/ink';
import { encodeCompactPoints, decodeCompactPoints, encodeStrokeForWire, decodeStrokeFromWire } from '../strokeCompactCodec';
import { createSyncPatchOperation } from '../syncClient';
import { mergeStrokeMetadata } from '../strokeMetadataPatch';

function points(count: number, tilt = false): StrokePoint[] {
  return Array.from({ length: count }, (_, index) => ({
    x: 122.127 + index * 1.234,
    y: 78.561 + Math.sin(index / 9) * 8.765,
    pressure: 0.25 + (index % 40) / 100,
    timestamp: 1_700_000_000_000 + index * 9,
    tiltX: tilt ? index % 4 : 0,
    tiltY: tilt ? -(index % 5) : 0,
  }));
}

function stroke(samples: StrokePoint[]): Stroke {
  return {
    id: 'stroke-a', targetId: 'board:doc-a', layerId: 'tool:gel',
    brush: { id: 'gel', kind: 'gel', color: '#111111', size: 2, opacity: 1 },
    points: samples, bbox: { minX: 0, minY: 0, maxX: 500, maxY: 500 },
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 2,
  } as unknown as Stroke;
}

describe('compact stroke points v1', () => {
  it('round-trips quantized coordinates within 0.01 px', () => {
    const source = points(120);
    const decoded = decodeCompactPoints(encodeCompactPoints(source));
    expect(decoded).toHaveLength(source.length);
    decoded.forEach((point, index) => {
      expect(Math.abs(point.x - source[index].x)).toBeLessThanOrEqual(0.01);
      expect(Math.abs(point.y - source[index].y)).toBeLessThanOrEqual(0.01);
      expect(point.pressure).toBeCloseTo(Math.round(source[index].pressure * 1000) / 1000, 3);
      expect(point.timestamp).toBe(Math.round(source[index].timestamp));
    });
  });

  it('omits zero tilt and preserves non-zero quantized tilt', () => {
    expect(encodeCompactPoints(points(4)).tilt).toBeUndefined();
    const source = points(4, true);
    expect(decodeCompactPoints(encodeCompactPoints(source)).map(({ tiltX, tiltY }) => [tiltX, tiltY]))
      .toEqual(source.map(({ tiltX, tiltY }) => [Math.round(tiltX * 10) / 10, Math.round(tiltY * 10) / 10]));
  });

  it('prefers legacy points when present and decodes compact points otherwise', () => {
    const legacy = stroke(points(3));
    expect(decodeStrokeFromWire({ ...legacy, compactPoints: encodeCompactPoints(points(5)) }).points).toBe(legacy.points);
    const wire = encodeStrokeForWire(stroke(points(5))) as Record<string, unknown>;
    expect('points' in wire).toBe(false);
    expect(decodeStrokeFromWire(wire).points).toHaveLength(5);
  });

  it('reduces realistic stroke JSON by at least 70 percent for 150 points', () => {
    const source = stroke(points(150));
    const wire = encodeStrokeForWire(source);
    const legacyBytes = new TextEncoder().encode(JSON.stringify(source)).length;
    const compactBytes = new TextEncoder().encode(JSON.stringify(wire)).length;
    expect(compactBytes).toBeLessThanOrEqual(legacyBytes * 0.3);
  });

  it('creates tiny metadata patches and merges them without replacing geometry', () => {
    const source = stroke(points(130));
    const operation = createSyncPatchOperation('strokes', 'doc-a', source.id, {
      id: source.id, targetId: source.targetId, updatedAt: 3, cluster_id: 'ocr:a', dirty: false,
      transcription: { clusterId: 'ocr:a', text: 'hello', updatedAt: 3, source: 'local-ocr' },
    });
    const serialized = JSON.stringify(operation);
    expect(operation.action).toBe('patch');
    expect(serialized.length).toBeLessThan(500);
    expect(serialized).not.toContain('compactPoints');
    expect(serialized).not.toContain('points');
    const merged = mergeStrokeMetadata(source, operation.value as Record<string, unknown>);
    expect(merged.points).toBe(source.points);
    expect(merged.brush).toBe(source.brush);
    expect(merged.transcription?.text).toBe('hello');
    expect(merged.cluster_id).toBe('ocr:a');
    expect(merged.dirty).toBe(false);
  });
});
