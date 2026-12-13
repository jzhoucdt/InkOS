// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderPaper } from '../../canvas/paperRenderer';
import { InkTileCache } from '../../canvas/tileCache';
import { StrokeSpatialIndex } from '../../engine/spatialIndex';
import { hashStrokeIds } from '../../engine/transcriptionFingerprint';
import { InkOSDB, inkDb } from '../inkDb';
import { runLegacyDiskCleanupNow } from '../legacyStrokeCleanup';
import { readWorkspaceContent } from '../workspaceContent';
import { putCoalescedSyncOps, readLatestPendingSyncOps } from '../../sync/pendingSyncOps';
import { createSyncOperation, type SyncOperation } from '../../sync/syncClient';
import { readPopoutInkCheckpoint, writePopoutInkCheckpoint } from '../../store/popoutInkCheckpoint';
import { pruneAllWorkspaceSnapshots, syncWorkspaceDiskSnapshots } from '../../store/timeMachine';
import type { InkDocument, Stroke, WorkspaceSnapshot } from '../../types/ink';

function makeBloatedStroke(id: string, workspaceId: string, strokeIds: string[], updatedAt = 1_700_000_000_000): Stroke {
  return {
    id,
    targetId: `board:${workspaceId}`,
    layerId: 'tool:gel',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.2 },
    points: [
      { x: 10, y: 20, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: updatedAt },
      { x: 40, y: 50, pressure: 0.6, tiltX: 0, tiltY: 0, timestamp: updatedAt + 10 },
    ],
    bbox: { minX: 10, minY: 20, maxX: 40, maxY: 50 },
    cluster_id: 'cluster-1',
    dirty: false,
    createdAt: updatedAt - 100,
    updatedAt,
    transcription: {
      clusterId: 'cluster-1',
      text: 'x^2 + y^2 = r^2',
      source: 'local-ocr',
      bbox: { minX: 10, minY: 20, maxX: 40, maxY: 50 },
      updatedAt,
      strokeIds,
    },
  };
}

function makeDoc(id: string): InkDocument {
  return {
    id,
    kind: 'board',
    title: 'OOM Regression Workspace',
    folderId: null,
    tags: [],
    starred: false,
    pinned: false,
    trashedAt: null,
    coverDataUrl: null,
    sourceSha256: null,
    pageCount: 1,
    syncState: 'unsynced',
    readingState: { page: 1, scrollY: 0, zoom: 1, cameraX: 0, cameraY: 0, scratchpadOpen: false, scratchpadSplitRatio: 0.34 },
    lastOpenedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

let tempDb: InkOSDB | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  if (tempDb) {
    tempDb.close();
    await tempDb.delete();
    tempDb = undefined;
  }
  await inkDb.workspaceSnapshots.clear();
  await inkDb.strokes.clear();
  await inkDb.syncOps.clear();
  await inkDb.kv.clear();
});

describe('OOM protection and legacy strokeIds disk slimming', () => {
  it('streams strokes without strokes.toArray() and slims bloated strokes & syncOpsV2 losslessly without creating new syncOps', async () => {
    tempDb = new InkOSDB(`oom-cleanup-${crypto.randomUUID()}`);
    await tempDb.open();
    const wsId = 'ws-oom-test';
    const legacyIds = Array.from({ length: 120 }, (_, i) => `legacy-${i}`);
    const s1 = makeBloatedStroke('s-1', wsId, legacyIds, 1_700_000_001_000);
    const s2 = makeBloatedStroke('s-2', wsId, legacyIds, 1_700_000_002_000);
    await tempDb.documents.put(makeDoc(wsId));
    await tempDb.strokes.bulkPut([s1, s2]);
    // Insert a legacy unstripped syncOp directly into syncOpsV2 to simulate pre-fix disk bloat.
    const bloatedOp: SyncOperation = {
      opId: '0001700000001000-op-1',
      documentId: wsId,
      collection: 'strokes',
      entityId: s1.id,
      action: 'put',
      timestamp: s1.updatedAt,
      value: s1,
    };
    await tempDb.syncOps.put(bloatedOp);

    const toArraySpy = vi.spyOn(tempDb.strokes, 'toArray');
    const content = await readWorkspaceContent(wsId, tempDb);
    expect(toArraySpy).not.toHaveBeenCalled();
    expect(content.strokes).toHaveLength(2);
    for (const stroke of content.strokes) {
      expect('strokeIds' in (stroke.transcription ?? {})).toBe(false);
      expect(stroke.transcription?.strokeCount).toBe(legacyIds.length);
      expect(stroke.transcription?.strokeHash).toBe(hashStrokeIds(legacyIds));
    }

    // Delete s2 before cleanup runs to verify cleanup never resurrects deleted strokes.
    await tempDb.strokes.delete('s-2');
    const syncOpCountBefore = await tempDb.syncOps.count();

    await runLegacyDiskCleanupNow(tempDb);

    expect(await tempDb.strokes.get('s-2')).toBeUndefined();
    const cleanedStroke = await tempDb.strokes.get('s-1');
    expect(cleanedStroke).toBeDefined();
    expect(cleanedStroke?.createdAt).toBe(s1.createdAt);
    expect(cleanedStroke?.updatedAt).toBe(s1.updatedAt);
    expect(cleanedStroke?.points).toEqual(s1.points);
    expect(cleanedStroke?.bbox).toEqual(s1.bbox);
    expect(cleanedStroke?.transcription?.text).toBe(s1.transcription?.text);
    expect('strokeIds' in (cleanedStroke?.transcription ?? {})).toBe(false);
    expect(cleanedStroke?.transcription?.strokeCount).toBe(legacyIds.length);

    // Zero new syncOps created; existing bloated syncOp slimmed in place.
    expect(await tempDb.syncOps.count()).toBe(syncOpCountBefore);
    const cleanedOp = await tempDb.syncOps.get(bloatedOp.opId);
    expect(cleanedOp?.action).toBe('put');
    const opVal = cleanedOp?.value as Stroke;
    expect('strokeIds' in (opVal.transcription ?? {})).toBe(false);
    expect(opVal.points).toEqual(s1.points);
    expect((await tempDb.kv.get('maintenance:legacy-stroke-ids-cleaned:v1'))?.value).toBe(true);
  });

  it('strips legacy strokeIds across createSyncOperation, putCoalescedSyncOps, readLatestPendingSyncOps, and popout checkpoint replay', async () => {
    tempDb = new InkOSDB(`oom-ops-${crypto.randomUUID()}`);
    await tempDb.open();
    const wsId = 'ws-ops-test';
    const bloated = makeBloatedStroke('stroke-a', wsId, ['a', 'b', 'c'], 5000);

    const created = createSyncOperation('strokes', wsId, bloated.id, bloated, bloated.updatedAt);
    expect('strokeIds' in ((created.value as Stroke).transcription ?? {})).toBe(false);

    // Bypass helper to seed an unstripped row in syncOpsV2.
    await tempDb.syncOps.put({
      opId: '0000000000005000-raw',
      documentId: wsId,
      collection: 'strokes',
      entityId: bloated.id,
      action: 'put',
      timestamp: 5000,
      value: bloated,
    });
    const latest = await readLatestPendingSyncOps(tempDb.syncOps, wsId);
    expect(latest).toHaveLength(1);
    expect('strokeIds' in ((latest[0].value as Stroke).transcription ?? {})).toBe(false);

    // Coalescing also strips any legacy value passed directly.
    await putCoalescedSyncOps([{
      opId: '0000000000006000-raw',
      documentId: wsId,
      collection: 'strokes',
      entityId: bloated.id,
      action: 'put',
      timestamp: 6000,
      value: bloated,
    }], tempDb.syncOps);
    const storedOp = await tempDb.syncOps.get('0000000000006000-raw');
    expect('strokeIds' in ((storedOp?.value as Stroke).transcription ?? {})).toBe(false);

    // Popout checkpoint replay strips legacy strokeIds before writing to strokes & syncOps.
    writePopoutInkCheckpoint({ winId: 'pop-1', writerId: 'w-1', revision: 1 }, [{
      revision: 1,
      targetIds: [`board:${wsId}`],
      ops: [{
        opId: '0000000000007000-pop',
        documentId: wsId,
        collection: 'strokes',
        entityId: bloated.id,
        action: 'put',
        timestamp: 7000,
        value: bloated,
      }],
    }]);
    await readPopoutInkCheckpoint('pop-1');
    const replayedStroke = await inkDb.strokes.get(bloated.id);
    expect(replayedStroke).toBeDefined();
    expect('strokeIds' in (replayedStroke?.transcription ?? {})).toBe(false);
    const replayedOp = await inkDb.syncOps.get('0000000000007000-pop');
    expect('strokeIds' in ((replayedOp?.value as Stroke).transcription ?? {})).toBe(false);
  });

  it('performs zero workspaceSnapshots payload reads during pruneAllWorkspaceSnapshots (<=40) and cloud sync for local auto/remote snapshots', async () => {
    const wsId = 'ws-snap-zero-read';
    const makeSnap = (id: string, kind: 'auto' | 'manual', createdAt: number): WorkspaceSnapshot => ({
      id,
      workspaceId: wsId,
      kind,
      label: kind === 'auto' ? 'Auto' : 'Manual',
      createdAt,
      summary: { strokesDelta: 0, notesDelta: 0, clipsDelta: 0, linksDelta: 0, totalStrokes: 1, totalNotes: 0, totalClips: 0, totalLinks: 0 },
      payload: {
        rootDoc: { id: wsId, title: 'Snapshot Test' },
        childDocs: [],
        strokesByTarget: { [`board:${wsId}`]: [makeBloatedStroke('snap-s1', wsId, ['x', 'y'])] },
        notesByTarget: {},
        clipsByTarget: {},
        imagesByTarget: {},
        spatialLinks: [],
      },
    });
    await inkDb.workspaceSnapshots.bulkPut([
      makeSnap('auto-1', 'auto', 1000),
      makeSnap('auto-2', 'auto', 2000),
      makeSnap('manual-remote-1', 'manual', 3000),
    ]);

    const getSpy = vi.spyOn(inkDb.workspaceSnapshots, 'get');
    const eachSpy = vi.spyOn(inkDb.workspaceSnapshots, 'each');
    const openCursorSpy = vi.spyOn(inkDb.workspaceSnapshots.core, 'openCursor');

    await pruneAllWorkspaceSnapshots();
    expect(getSpy).not.toHaveBeenCalled();
    expect(eachSpy).not.toHaveBeenCalled();
    expect(openCursorSpy).not.toHaveBeenCalled();

    // Cloud sync returns manual-remote-1 as already present on server; auto-1 and auto-2 are local-only auto snapshots.
    // Neither local auto snapshots nor already-synced remote snapshots should ever be read via .get() or .each().
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/snapshots')) {
        return new Response(JSON.stringify({
          snapshots: [{
            id: 'manual-remote-1', workspaceId: wsId, kind: 'manual', label: 'Manual',
            createdAt: 3000, summary: { strokesDelta: 0, notesDelta: 0, clipsDelta: 0, linksDelta: 0, totalStrokes: 1, totalNotes: 0, totalClips: 0, totalLinks: 0 },
            storageSource: 'cloud',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    await syncWorkspaceDiskSnapshots({ serverUrl: 'http://127.0.0.1:19999', authToken: 'tok', accountId: 'acc-1' });
    expect(getSpy).not.toHaveBeenCalled();
    expect(eachSpy).not.toHaveBeenCalled();
    expect(openCursorSpy).not.toHaveBeenCalled();
  });

  it('bounds extreme camera zoom and coordinates in InkTileCache and drawPaperBackground without hanging or exploding', () => {
    const cache = new InkTileCache();
    cache.setContent({
      strokes: [],
      index: new StrokeSpatialIndex([]),
      order: new Map(),
      layers: new Set(['main']),
      hidden: new Set(),
      darkPaper: false,
    });
    const ctx = {
      canvas: { width: 1920, height: 1080 },
      clearRect: vi.fn(),
      resetTransform: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      setTransform: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      fillStyle: '#fff',
      strokeStyle: '#000',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D;

    const start = performance.now();
    // Previously zoom=0.0001 demanded 791M tile records and cameraX=-5e18 caused an infinite col++ float loop.
    cache.paint(ctx, { x: 0, y: 0, zoom: 0.0001 }, 1, 1, vi.fn());
    cache.paint(ctx, { x: -5e18, y: 5e18, zoom: 1 }, 1, 1, vi.fn());
    renderPaper(ctx, { pattern: 'grid', spacing: 24, tone: 'white', opacity: 0.5 }, { x: -5e18, y: 5e18, zoom: 1 }, 1);
    renderPaper(ctx, { pattern: 'dot', spacing: 24, tone: 'white', opacity: 0.5 }, { x: 0, y: 0, zoom: 0.0001 }, 1);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
