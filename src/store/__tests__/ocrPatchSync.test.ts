import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { addBoard, flushLibrary } from '../library';
import { useInkStore } from '../useInkStore';
import type { Stroke } from '../../types/ink';

const makeStroke = (targetId: Stroke['targetId']): Stroke => ({
  id: 'ocr-stroke', targetId, layerId: 'tool:gel',
  brush: { ...useInkStore.getState().activeBrushPreset },
  points: Array.from({ length: 160 }, (_, index) => ({ x: index * 1.2, y: Math.sin(index / 9) * 4,
    pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: index * 8 })),
  bbox: { minX: 0, minY: -4, maxX: 191, maxY: 4 },
  cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
});

describe('OCR metadata sync patches', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    await useInkStore.getState().flushPersistence();
    await flushLibrary();
    await inkDb.delete();
  });

  it('queues a metadata-only patch for OCR writeback without stroke samples', async () => {
    const document = await addBoard();
    const targetId = `board:${document.id}` as Stroke['targetId'];
    const initial = makeStroke(targetId);
    expect(useInkStore.getState().addStroke(initial)).toBe(true);
    await useInkStore.getState().flushPersistence();
    await inkDb.syncOps.clear();

    const current = useInkStore.getState().strokesByTarget[targetId];
    const recognizedAt = Date.now();
    expect(useInkStore.getState().saveLocalTranscription(current, {
      clusterId: 'ocr:ocr-stroke', text: 'x + 2', bbox: initial.bbox, updatedAt: recognizedAt,
      strokeCount: 1, strokeHash: '0123456789abcdef', source: 'local-ocr',
    })).toBe(true);
    await useInkStore.getState().flushPersistence();

    const [operation] = await inkDb.syncOps.toArray();
    expect(operation).toMatchObject({ collection: 'strokes', action: 'patch', entityId: initial.id });
    const serialized = JSON.stringify(operation);
    expect(serialized.length, serialized).toBeLessThan(500);
    expect(serialized).not.toContain('points');
    expect(serialized).not.toContain('compactPoints');
    expect(operation.value).toMatchObject({ cluster_id: 'ocr:ocr-stroke', dirty: true, transcription: { text: 'x + 2' } });
  });
});
