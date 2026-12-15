import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasTargetId, Stroke } from '../../types/ink';
import { sha256Bytes } from '../../utils/folderDropImport';
import { createSyncClient, createSyncOperation, type WorkspaceSyncResponse } from '../syncClient';
import { ensureWorkspaceSynced, ownerRoomVersionScope } from '../workspaceSync';
import { registerWorkspacePreview, WorkspaceSyncStateMachine } from '../workspaceSyncUiState';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-token', accountId: 'test-account' };
const workspace = { ...newDocument('board', 'Study', 'study'), updatedAt: 10 };

function stroke(id: string, targetId: CanvasTargetId, updatedAt: number): Stroke {
  return {
    id, targetId, updatedAt, createdAt: 1, layerId: 'main', brush: useInkStore.getState().activeBrushPreset,
    points: [{ x: 0, y: 0, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
    bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, cluster_id: null, dirty: true,
  };
}

function mockApi(handler: (url: URL, request?: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: string, request?: RequestInit) => {
    expect(new Headers(request?.headers).get('Authorization')).toBe(`Bearer ${config.authToken}`);
    const url = new URL(input);
    if (url.pathname === '/api/snapshots') return Response.json({ snapshots: [] });
    if (url.searchParams.get('mode') === 'meta') return new Response(null, { status: 404 });
    if (url.pathname.endsWith('/stream')) return new Response(null, { status: 404 });
    return handler(url, request);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('snapshot-first workspace bootstrap', () => {
  let scope: string;
  let stateKey: string;

  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    scope = await ownerRoomVersionScope(config);
    stateKey = `workspace-sync:${scope}`;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all([useInkStore.getState().flushPersistence(), flushLibrary()]);
    vi.restoreAllMocks();
    await inkDb.delete();
  });

  async function putSyncState(cursor: number) {
    await inkDb.kv.put({ key: stateKey, value: { cursor, metadataBootstrapped: true, dirtySnapshots: {}, snapshotDates: {} } });
  }

  const path = '/api/sync/workspace/study';
  const signedUrl = 'https://objects.example.test/baseline.json.gz?signature=abc';
  const base = {
    cursor: 20, workspaceId: workspace.id, documentIds: [workspace.id],
    notes: [], clips: [], images: [], spatialLinks: [],
  };

  async function snapshotBytes() {
    const baseline = { ...base, strokes: [stroke('baseline', 'board:study', 15)] };
    const raw = new TextEncoder().encode(JSON.stringify(baseline, null, 2));
    const gzip = await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const meta = {
      snapshot_available: true, snapshot_cursor: 20, head_cursor: 30, checksum_sha256: await sha256Bytes(raw.buffer),
      download_url: signedUrl, size: gzip.byteLength, storage_backend: 'oss', ops_namespace: 'personal',
      expires_at: Date.now() / 1000 + 1800,
    };
    return { baseline, gzip, meta };
  }

  it('verifies the uncompressed baseline, then replays only the scoped tail up to head', async () => {
    await putSyncState(42);
    const child = { ...newDocument('pdf', 'New PDF', 'child'), parentWorkspaceId: workspace.id };
    await inkDb.documents.bulkPut([workspace, child]);
    const { baseline, gzip, meta } = await snapshotBytes();
    const tail = stroke('tail', 'pdf-page:child:1', 25);
    const ops = [stroke('duplicate', 'board:study', 20), tail, stroke('future', 'board:study', 31)];
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === signedUrl) return new Response(gzip);
      if (input.endsWith('?mode=meta')) return Response.json(meta);
      if (new URL(input).pathname === '/api/sync/ops') {
        expect(await inkDb.strokes.get('baseline')).toEqual(baseline.strokes[0]);
        const operations = ops.map((row) => ({
          ...createSyncOperation('strokes', row === tail ? child.id : workspace.id, row.id, row, row.updatedAt),
          cursor: row.updatedAt,
        }));
        return Response.json({ operations, cursor: 30, hasMore: false });
      }
      throw new Error(`Unexpected request ${input}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await ensureWorkspaceSynced(config, workspace.id)).toBe(true);
    expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([
      `${config.serverUrl}${path}?mode=meta`, signedUrl,
      `${config.serverUrl}/api/sync/ops?since=20&limit=1000&until=30&workspaceId=study`,
    ]);
    expect(fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization')))
      .toEqual(['Bearer test-token', null, 'Bearer test-token']);
    expect(fetchMock.mock.calls[1][1]?.credentials).toBe('omit');
    expect(await inkDb.strokes.toArray()).toEqual([...baseline.strokes, tail]);
    expect((await inkDb.kv.get(stateKey))?.value).toMatchObject({ cursor: 42, remoteHydratedWorkspaces: { study: 30 } });
    expect(await ensureWorkspaceSynced(config, workspace.id)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('uses the CDN for a warm workspace and keeps one preview across the baseline and delta pages', async () => {
    await putSyncState(42);
    await inkDb.documents.put(workspace);
    const local = stroke('local', 'board:study', 40);
    await inkDb.strokes.put(local);
    const { baseline, gzip, meta } = await snapshotBytes();
    const tail = stroke('tail', 'board:study', 30);
    const machine = new WorkspaceSyncStateMachine(() => new Set([local.id]));
    const begin = vi.spyOn(machine, 'begin');
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      requests.push(input);
      if (input.endsWith('?mode=meta')) return Response.json(meta);
      if (input === signedUrl) return new Response(gzip);
      const url = new URL(input);
      if (url.pathname !== '/api/sync/ops') throw new Error(`Unexpected request ${input}`);
      expect(machine.getState().phase).toBe('CATCHING_UP');
      expect(await inkDb.strokes.get('baseline')).toEqual(baseline.strokes[0]);
      if (url.searchParams.get('since') === '20') return Response.json({ operations: [], cursor: 25, hasMore: true });
      const op = createSyncOperation('strokes', workspace.id, tail.id, tail, tail.updatedAt);
      return Response.json({ operations: [{ ...op, cursor: 30 }], cursor: 30, hasMore: false });
    }));
    const unregister = registerWorkspacePreview(machine, new Set([workspace.id]));
    try {
      expect(await ensureWorkspaceSynced(config, workspace.id)).toBe(true);
      expect(begin).toHaveBeenCalledOnce();
      expect(machine.getState().phase).toBe('EDITING');
    } finally {
      unregister();
    }
    expect(requests).toEqual([
      `${config.serverUrl}${path}?mode=meta`, signedUrl,
      `${config.serverUrl}/api/sync/ops?since=20&limit=1000&until=30&workspaceId=study`,
      `${config.serverUrl}/api/sync/ops?since=25&limit=1000&until=30&workspaceId=study`,
    ]);
    expect(await inkDb.strokes.toArray()).toEqual([...baseline.strokes, local, tail]);
    expect((await inkDb.kv.get(stateKey))?.value).toMatchObject({ cursor: 42, remoteHydratedWorkspaces: { study: 30 } });
  });

  it('uses the authenticated server download and gzip fallback without requesting an empty tail', async () => {
    await putSyncState(20);
    const { baseline, gzip, meta } = await snapshotBytes();
    const download = `${path}/snapshots/snap-20/download`;
    vi.stubGlobal('DecompressionStream', undefined);
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('?mode=meta')) return Response.json({
        ...meta, head_cursor: 20, storage_backend: 'local', download_url: download, checksum_sha256: undefined,
      });
      if (input === config.serverUrl + download && new Headers(init?.headers).get('Authorization') === 'Bearer test-token') {
        return new Response(gzip);
      }
      throw new Error(`Unexpected request ${input}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await ensureWorkspaceSynced(config, workspace.id)).toBe(true);
    expect(await inkDb.strokes.toArray()).toEqual(baseline.strokes);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  const failures = ['miss', 'unsupported', 'download', 'checksum', 'gzip', 'cursor'];
  it.each(failures.flatMap((failure) => [true, false].map((cold) => ({ failure, cold }))))(
    'falls back to the stream on $failure without applying an invalid baseline (cold=$cold)', async ({ failure, cold }) => {
      await putSyncState(30);
      if (!cold) await inkDb.strokes.put(stroke('local', 'board:study', 40));
      const { gzip, meta } = await snapshotBytes();
      if (failure === 'checksum') meta.checksum_sha256 = '0'.repeat(64);
      if (failure === 'cursor') meta.snapshot_cursor++;
      const requests: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (input: string) => {
        requests.push(input);
        if (input.endsWith('?mode=meta')) {
          if (failure === 'miss') return Response.json({ snapshot_available: false, head_cursor: 30 });
          if (failure === 'unsupported') return new Response(null, { status: 501 });
          return Response.json(meta);
        }
        if (input === signedUrl) {
          if (failure === 'download') return new Response(null, { status: 404 });
          return new Response(failure === 'gzip' ? 'unreadable' : gzip);
        }
        if (new URL(input).pathname === path + '/stream') return new Response([
          JSON.stringify({ type: 'meta', workspaceId: workspace.id, documentIds: [workspace.id], cursor: 30, snapshotCursor: 30, mode: 'bundle' }),
          JSON.stringify({ type: 'batch', priority: 'focus', collection: 'strokes', items: [stroke('streamed', 'board:study', 25)] }),
          JSON.stringify({ type: 'done', cursor: 30, snapshotCursor: 30, deltaIncluded: true }),
        ].join('\n'));
        throw new Error(`Unexpected request ${input}`);
      }));
      expect(await ensureWorkspaceSynced(config, workspace.id)).toBe(true);
      expect(requests[0]).toBe(`${config.serverUrl}${path}?mode=meta`);
      expect(requests.includes(signedUrl)).toBe(!['miss', 'unsupported'].includes(failure));
      const stream = new URL(requests.at(-1)!);
      expect(stream.pathname).toBe(path + '/stream');
      expect(stream.searchParams.get('cold')).toBe(String(cold));
      expect(await inkDb.strokes.toCollection().primaryKeys()).toEqual(cold ? ['streamed'] : ['local', 'streamed']);
    },
  );

  it('先取快照渲染首屏，再从 snapshot.cursor 分页增量补齐，不重复 apply', async () => {
    await putSyncState(20);
    await inkDb.documents.put(workspace);

    const snapshotStroke = stroke('s1', 'board:study', 10);
    const pageOne = stroke('s2', 'board:study', 25);
    const pageTwo = stroke('s3', 'board:study', 28);

    const snapshotEnvelope = {
      mode: 'snapshot' as const,
      workspaceId: workspace.id,
      documentIds: [workspace.id],
      cursor: 28,
      snapshot: {
        id: 'auto-snap',
        createdAt: 10,
        cursor: 20,
        payload: {
          cursor: 20, workspaceId: workspace.id, documentIds: [workspace.id],
          strokes: [snapshotStroke], notes: [], clips: [], images: [], spatialLinks: [],
          versions: {
            strokes: { s1: { timestamp: 10, opId: 'op-s1', documentId: workspace.id } },
          },
        },
      },
    };

    const requestLog: string[] = [];
    const fetchMock = mockApi((url) => {
      if (url.pathname === `/api/sync/workspace/${workspace.id}`) {
        expect(url.searchParams.get('mode')).toBe('snapshot');
        requestLog.push(`GET ${url.pathname}${url.search}`);
        return Response.json(snapshotEnvelope);
      }
      if (url.pathname === '/api/sync/ops') {
        const since = Number(url.searchParams.get('since'));
        requestLog.push(`GET /api/sync/ops?since=${since}`);
        if (since === 20) {
          const op = createSyncOperation('strokes', workspace.id, pageOne.id, pageOne, pageOne.updatedAt);
          return Response.json({ cursor: 25, operations: [{ ...op, cursor: 25 }], hasMore: true, sessionState: null });
        }
        const op = createSyncOperation('strokes', workspace.id, pageTwo.id, pageTwo, pageTwo.updatedAt);
        return Response.json({ cursor: 28, operations: [{ ...op, cursor: 28 }], hasMore: false, sessionState: null });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    });

    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(true);

    // 请求顺序：快照 → ops(since=snapshot.cursor) → 继续分页到 head。
    expect(requestLog).toEqual([
      `GET /api/sync/workspace/${workspace.id}?mode=snapshot`,
      'GET /api/sync/ops?since=20',
      'GET /api/sync/ops?since=25',
    ]);

    // 快照 + 两段增量合并后与全量收敛一致，每条只落库一次（不重复 apply）。
    const stored = await inkDb.strokes.bulkGet([snapshotStroke.id, pageOne.id, pageTwo.id]);
    expect(stored).toEqual([snapshotStroke, pageOne, pageTwo]);
    expect(await inkDb.strokes.count()).toBe(3);
    expect(await inkDb.syncVersions.get(`${scope}:strokes:s1`)).toMatchObject({ timestamp: 10, opId: 'op-s1' });
    expect(await inkDb.syncVersions.get(`${scope}:strokes:s2`)).toMatchObject({ timestamp: 25 });
    expect(await inkDb.syncVersions.get(`${scope}:strokes:s3`)).toMatchObject({ timestamp: 28 });

    // 二次进入已水化，不再重复请求。
    requestLog.length = 0;
    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(false);
    expect(requestLog).toEqual([]);
  });

  it('无快照信封时降级为既有 bundle 全量加载', async () => {
    await putSyncState(30);
    await inkDb.documents.put(workspace);
    const incoming = stroke('b1', 'board:study', 12);

    const fetchMock = mockApi((url) => {
      if (url.pathname === `/api/sync/workspace/${workspace.id}`) {
        const bundle: WorkspaceSyncResponse = {
          cursor: 30, workspaceId: workspace.id, documentIds: [workspace.id],
          strokes: [incoming], notes: [], clips: [], images: [], spatialLinks: [],
        };
        return Response.json(bundle);
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    });

    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(true);
    const calls = fetchMock.mock.calls.map(([input]) => new URL(input).pathname);
    expect(calls).toEqual([path, path + '/stream', path]);
    expect(await inkDb.strokes.get(incoming.id)).toEqual(incoming);
  });

  it('快照游标与增量不重叠：快照已含的实体不在增量段重复出现', async () => {
    await putSyncState(20);
    await inkDb.documents.put(workspace);
    const snapshotStroke = stroke('s1', 'board:study', 10);
    const duplicate = stroke('s1-duplicate', 'board:study', 10);

    mockApi((url) => {
      if (url.pathname === `/api/sync/workspace/${workspace.id}`) {
        return Response.json({
          mode: 'snapshot', workspaceId: workspace.id, documentIds: [workspace.id], cursor: 25,
          snapshot: {
            id: 'auto-snap', createdAt: 10, cursor: 20,
            payload: {
              cursor: 20, workspaceId: workspace.id, documentIds: [workspace.id],
              strokes: [snapshotStroke], notes: [], clips: [], images: [], spatialLinks: [],
              versions: { strokes: { s1: { timestamp: 10, opId: 'op-s1', documentId: workspace.id } } },
            },
          },
        });
      }
      if (url.pathname === '/api/sync/ops') {
        // 增量段误带一条同实体旧操作：LWW 归一后不得复活旧值。
        const stale = createSyncOperation('strokes', workspace.id, snapshotStroke.id, duplicate, 9);
        return Response.json({ cursor: 25, operations: [{ ...stale, cursor: 25 }], hasMore: false, sessionState: null });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    });

    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(true);
    expect(await inkDb.strokes.get(snapshotStroke.id)).toEqual(snapshotStroke);
  });
});
