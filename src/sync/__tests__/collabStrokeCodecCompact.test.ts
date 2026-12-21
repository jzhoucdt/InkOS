import { describe, expect, it } from 'vitest';
import type { Stroke, StrokePoint } from '../../types/ink';
import { decodeRoomOperation, serializeRoomOperation } from '../collabStrokeCodec';
import { encodeStrokeForWire } from '../strokeCompactCodec';
import { createSyncOperation } from '../syncClient';

describe('WebSocket stroke codec with compactPoints wires', () => {
  it('uses the existing d1 frame codec for a compact wire stroke', () => {
    const points: StrokePoint[] = Array.from({ length: 12_000 }, (_, index) => ({
      x: index / 10, y: Math.sin(index / 12) * 20, pressure: 0.5,
      tiltX: 0, tiltY: 0, timestamp: index,
    }));
    const stroke = { id: 'long-stroke', targetId: 'board:doc-a', points } as unknown as Stroke;
    const operation = createSyncOperation('strokes', 'doc-a', stroke.id, encodeStrokeForWire(stroke));
    const serialized = serializeRoomOperation(operation, true);
    expect(serialized).toBeDefined();
    expect(new TextEncoder().encode(serialized!).length).toBeLessThan(65_536);
    const wire = JSON.parse(serialized!) as { op: typeof operation };
    expect(wire.op.value).not.toHaveProperty('compactPoints');
    expect(wire.op.value).toHaveProperty('points.d1');
    const decoded = decodeRoomOperation(wire.op);
    expect((decoded?.value as Stroke).points.length).toBeGreaterThan(0);
  });
});
