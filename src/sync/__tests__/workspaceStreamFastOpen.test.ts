import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasTargetId, Stroke } from '../../types/ink';
import { createSyncOperation } from '../syncClient';
import { ensureWorkspaceSynced, ownerRoomVersionScope } from '../workspaceSync';

const config = { serverUrl: 'https://sync.example.com', authToken: 'test-token', accountId: 'fast-open' };
const workspace = { ...newDocument('board', 'Fast open', 'stream-ws'), updatedAt: 10 };

function makeStroke(id: string, targetId: CanvasTargetId, updatedAt = 20): Stroke {
  return {
    id, targetId, updatedAt, createdAt: updatedAt, layerId: 'main', brush: useInkStore.getState().activeBrushPreset,
    points: [{ x: 1, y: 1, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
    bbox: { minX: 1, minY: 1, maxX: 1, maxY: 1 }, cluster_id: null, dirty: true,
  };
}

const encoder = new TextEncoder();

describe('streamed workspace fast open', () => {
  let scope: string;
  let stateKey: string;

  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    scope = await ownerRoomVersionScope(config);
    stateKey = `workspace-sync:${scope}`;
    await inkDb.documents.put(workspace);
    await inkDb.kv.put({ key: stateKey, value: {
      cursor: 30, metadataBootstrapped: true, metadataBootstrapGeneration: 1, dirtySnapshots: {}, snapshotDates: {},
    } });
    useInkStore.getState().setActiveWorkspaceId(workspace.id);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useInkStore.getState().setActiveWorkspaceId(null);
    await Promise.all([useInkStore.getState().flushPersistence(), flushLibrary()]);
    await inkDb.delete();
  });

  it('paints the first focus batch before the next network batch and before background persistence completes', async () => {
    const first = Array.from({ length: 400 }, (_, index) => makeStroke(`focus-${index}`, 'board:stream-ws', index + 1));
    const localStroke = makeStroke('drawn-during-stream', 'board:stream-ws', 100);
    const second = [makeStroke('secondary', 'board:secondary'), { ...localStroke, updatedAt: 1 }];
    let releaseSecond!: () => void;
    let requestSecond!: () => void;
    const secondRequested = new Promise<void>((resolve) => { requestSecond = resolve; });
    let persistenceStarted!: () => void;
    const started = new Promise<void>((resolve) => { persistenceStarted = resolve; });
    const originalBulkPut = inkDb.strokes.bulkPut.bind(inkDb.strokes);
    vi.spyOn(inkDb.strokes, 'bulkPut').mockImplementation((rows, keys) => {
      persistenceStarted();
      return originalBulkPut(rows, keys);
    });
    const secondaryDocument = { ...newDocument('board', 'Secondary', 'secondary'), parentWorkspaceId: workspace.id };
    await inkDb.documents.put(secondaryDocument);
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${config.authToken}`);
      if (new URL(input).searchParams.get('mode') === 'meta') return Response.json({ snapshot_available: false, head_cursor: 40 });
      expect(new URL(input).pathname).toBe('/api/sync/workspace/stream-ws/stream');
      expect(new URL(input).searchParams.get('focusTarget')).toBe('board:stream-ws');
      expect(new URL(input).searchParams.get('cold')).toBe('true');
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode([
            JSON.stringify({ type: 'meta', workspaceId: workspace.id, documentIds: [workspace.id, secondaryDocument.id], cursor: 40, snapshotCursor: 40, mode: 'bundle' }),
            JSON.stringify({ type: 'batch', priority: 'focus', collection: 'strokes', items: first, versions: {}, deletes: [] }),
          ].join('\n') + '\n'));
        },
        async pull(controller) {
          requestSecond();
          await new Promise<void>((resolve) => { releaseSecond = resolve; });
          controller.enqueue(encoder.encode([
            JSON.stringify({ type: 'batch', priority: 'background', collection: 'strokes', items: second, versions: {}, deletes: [] }),
            JSON.stringify({ type: 'done', cursor: 40, snapshotCursor: 40, deltaIncluded: true }),
          ].join('\n') + '\n'));
          controller.close();
        },
      });
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const startedAt = performance.now();
    const syncing = ensureWorkspaceSynced(config, workspace.id);
    await vi.waitFor(() => expect(useInkStore.getState().strokesByTarget['board:stream-ws']).toHaveLength(400));
    const paintMs = performance.now() - startedAt;
    console.info(`stream first-batch paint: ${paintMs.toFixed(1)} ms`);
    expect(paintMs).toBeLessThan(200);
    await started;
    await secondRequested;
    expect(useInkStore.getState().strokesByTarget['board:stream-ws']).toHaveLength(400);
    expect(useInkStore.getState().addStroke(localStroke)).toBe(true);
    expect(useInkStore.getState().hasUnflushedWorkspaceEdit(workspace.id, 'strokes', localStroke.id)).toBe(true);
    expect(useInkStore.getState().strokesByTarget['board:stream-ws'].find(({ id }) => id === localStroke.id))
      .toMatchObject({ id: localStroke.id, updatedAt: localStroke.updatedAt });

    releaseSecond();
    await vi.waitFor(() => expect(useInkStore.getState().strokesByTarget['board:secondary']).toHaveLength(1));
    expect(useInkStore.getState().strokesByTarget['board:stream-ws'].find(({ id }) => id === localStroke.id))
      .toMatchObject({ id: localStroke.id, updatedAt: localStroke.updatedAt });
    await expect(syncing).resolves.toBe(true);
    expect(useInkStore.getState().strokesByTarget['board:stream-ws'].find(({ id }) => id === localStroke.id))
      .toMatchObject({ id: localStroke.id, updatedAt: localStroke.updatedAt });
    await useInkStore.getState().flushPersistence();
    expect(await inkDb.strokes.count()).toBe(402);
    expect((await inkDb.kv.get(stateKey))?.value).toMatchObject({ remoteHydratedWorkspaces: { [workspace.id]: 40 } });
  });

  it('leaves the hydration cursor unset when the stream ends before its done event', async () => {
    const partial = makeStroke('partial', 'board:stream-ws');
    vi.stubGlobal('fetch', vi.fn(async (input: string) => new URL(input).searchParams.get('mode') === 'meta'
      ? Response.json({ snapshot_available: false, head_cursor: 41 }) : new Response([
      JSON.stringify({ type: 'meta', workspaceId: workspace.id, documentIds: [workspace.id], cursor: 41, snapshotCursor: 41, mode: 'bundle' }),
      JSON.stringify({ type: 'batch', priority: 'focus', collection: 'strokes', items: [partial], versions: {}, deletes: [] }),
    ].join('\n') + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } })));
    await expect(ensureWorkspaceSynced(config, workspace.id)).rejects.toThrow('工作区同步流意外结束');
    expect((await inkDb.kv.get(stateKey))?.value).not.toHaveProperty('remoteHydratedWorkspaces');
  });

  it('bulk applies 8,000 puts and 6,900 tombstones with one version write and leaves exact storage state', async () => {
    const rows = Array.from({ length: 8_000 }, (_, index) => makeStroke(`live-${index}`, 'board:stream-ws', index + 1));
    const removed = Array.from({ length: 6_900 }, (_, index) => makeStroke(`removed-${index}`, 'board:stream-ws', index + 1));
    await inkDb.strokes.bulkPut(removed);
    const operations = [
      ...rows.map((row) => createSyncOperation('strokes', workspace.id, row.id, row, row.updatedAt)),
      ...removed.map((row) => createSyncOperation('strokes', workspace.id, row.id, undefined, 100_000 + row.updatedAt)),
    ];
    const versionPut = vi.spyOn(inkDb.syncVersions, 'bulkPut');
    const t0 = performance.now();
    const { applyRemoteOperations } = await import('../workspaceSync');
    const changed = await inkDb.transaction('rw', [
      inkDb.documents, inkDb.folders, inkDb.strokes, inkDb.notes, inkDb.clips, inkDb.images,
      inkDb.docRefs, inkDb.pageFrames, inkDb.spatialLinks, inkDb.toolSets, inkDb.syncOps, inkDb.syncVersions, inkDb.kv,
    ], () => applyRemoteOperations(scope, operations));
    const elapsedMs = performance.now() - t0;
    console.info(`batched apply 14,900 operations: ${elapsedMs.toFixed(1)} ms`);
    expect(changed).toBe(true);
    expect(elapsedMs).toBeLessThan(10_000);
    expect(versionPut).toHaveBeenCalledTimes(1);
    expect(await inkDb.strokes.count()).toBe(8_000);
    expect((await inkDb.strokes.bulkGet([rows[0].id, rows.at(-1)!.id, removed[0].id, removed.at(-1)!.id])))
      .toEqual([rows[0], rows.at(-1), undefined, undefined]);
    expect((await inkDb.syncVersions.get(`${scope}:strokes:${removed[0].id}`))?.deleted).toBe(true);
    expect((await inkDb.syncVersions.get(`${scope}:strokes:${rows[0].id}`))?.timestamp).toBe(rows[0].updatedAt);
  });
});
