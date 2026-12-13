import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument, updateReadingState } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { createSyncOperation, type RemoteOperation, type SyncOperation } from '../syncClient';
import { waitForShareSync } from '../syncForShare';
import { ownerRoomVersionScope, pushPendingOpsForShare, syncWorkspace } from '../workspaceSync';

afterEach(() => vi.useRealTimers());

describe('waitForShareSync', () => {
  it('surfaces fast sync errors and clears the deadline after settlement', async () => {
    vi.useFakeTimers();
    await expect(waitForShareSync(async () => { throw new Error('登录已过期'); })).rejects.toThrow('登录已过期');
    await expect(waitForShareSync(async () => undefined)).resolves.toEqual({ timedOut: false });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('pushPendingOpsForShare', () => {
  const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session', accountId: 'test-account' };
  const workspaceId = 'study';
  const shareSync = () => waitForShareSync((signal) => pushPendingOpsForShare(config, workspaceId, signal));

  beforeEach(async () => {
    useInkStore.setState({ ...useInkStore.getInitialState(), hydrated: true }, true);
    await inkDb.open();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
  });

  it('flushes and pushes local edits while the second background pull page is blocked', async () => {
    const workspace = newDocument('board', 'Study', workspaceId);
    let startSecondPage!: () => void;
    let finishSecondPage!: (value: Response) => void;
    const secondPageStarted = new Promise<void>((resolve) => { startSecondPage = resolve; });
    const secondPage = new Promise<Response>((resolve) => { finishSecondPage = resolve; });
    const pushed: SyncOperation[] = [];
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
      if (url.pathname === '/api/snapshots') return Response.json({ snapshots: [] });
      if (url.pathname !== '/api/sync/ops') throw new Error(`Unexpected request ${url.pathname}`);
      if (init?.method === 'POST') {
        const { operations } = JSON.parse(String(init.body)) as { operations: SyncOperation[] };
        pushed.push(...operations);
        return Response.json({ cursors: operations.map((_, index) => 500 + index) });
      }
      if (url.searchParams.get('since') === '0') {
        const document = createSyncOperation('documents', workspaceId, workspaceId, workspace, workspace.updatedAt);
        return Response.json({ operations: [{ ...document, cursor: 19 }], cursor: 19, hasMore: true, sessionState: null });
      }
      expect(url.searchParams.get('since')).toBe('19');
      startSecondPage();
      return secondPage;
    });
    vi.stubGlobal('fetch', fetchMock);
    const background = syncWorkspace(config);
    try {
      await Promise.race([secondPageStarted, background.then(() => { throw new Error('Expected a second pull page'); })]);
      useInkStore.setState({ documents: [workspace], activeTabId: workspaceId });
      const store = useInkStore.getState();
      expect(store.addStroke({
        id: 'stroke', targetId: `board:${workspaceId}`, layerId: 'main', brush: store.activeBrushPreset,
        points: [{ x: 0, y: 0, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
        bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
      })).toBe(true);
      updateReadingState(workspaceId, { zoom: 1.5 });

      await expect(shareSync()).resolves.toEqual({ timedOut: false });
      expect(pushed).toHaveLength(2);
      expect(pushed).toEqual(expect.arrayContaining([
        expect.objectContaining({ collection: 'strokes', entityId: 'stroke' }),
        expect.objectContaining({ collection: 'documents', value: expect.objectContaining({ readingState: expect.objectContaining({ zoom: 1.5 }) }) }),
      ]));
      expect(await inkDb.syncOps.count()).toBe(0);
      const scope = await ownerRoomVersionScope(config);
      expect(await inkDb.kv.get(`workspace-sync:${scope}`)).toMatchObject({ value: { cursor: 19 } });
      expect(await inkDb.syncVersions.get(`${scope}:strokes:stroke`)).toMatchObject({ opId: pushed.find(({ entityId }) => entityId === 'stroke')?.opId });

      await expect(shareSync()).resolves.toEqual({ timedOut: false });
      expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'GET', 'POST']);
    } finally {
      finishSecondPage(Response.json({ operations: [], cursor: 20, hasMore: false }));
      await background;
    }
    await expect(background).resolves.toMatchObject({ cursor: 20 });
  });

  it('bootstraps only the target document and leaves unrelated metadata for regular sync', async () => {
    await inkDb.documents.bulkPut([
      newDocument('board', 'Study', workspaceId),
      newDocument('board', 'Unrelated', 'unrelated'),
    ]);
    const pushed: RemoteOperation[] = [];
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
      if (url.pathname === '/api/snapshots') return Response.json({ snapshots: [] });
      if (url.pathname !== '/api/sync/ops') throw new Error(`Unexpected request ${url.pathname}`);
      if (init?.method === 'POST') {
        const { operations } = JSON.parse(String(init.body)) as { operations: SyncOperation[] };
        const cursors = operations.map((operation) => pushed.push({ ...operation, cursor: pushed.length + 1 }));
        return Response.json({ cursors });
      }
      const since = Number(url.searchParams.get('since'));
      const operations = pushed.filter(({ cursor }) => cursor > since);
      return Response.json({ operations, cursor: operations.at(-1)?.cursor ?? since, hasMore: false, sessionState: null });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(shareSync()).resolves.toEqual({ timedOut: false });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${config.serverUrl}/api/sync/ops`, expect.objectContaining({ method: 'POST' }));
    expect(pushed).toEqual([expect.objectContaining({ collection: 'documents', entityId: workspaceId })]);
    expect(await inkDb.syncOps.count()).toBe(0);

    await expect(syncWorkspace(config)).resolves.toMatchObject({ cursor: 2 });
    expect(pushed.map(({ entityId }) => entityId)).toEqual([workspaceId, 'unrelated']);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('aborts the in-flight POST at 4000ms and releases the share request', async () => {
    const workspace = newDocument('board', 'Study', workspaceId);
    const operation = createSyncOperation('documents', workspaceId, workspaceId, workspace, workspace.updatedAt);
    await inkDb.documents.put(workspace);
    await inkDb.syncOps.put(operation);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let startPush!: (signal: AbortSignal) => void;
    const pushStarted = new Promise<AbortSignal>((resolve) => { startPush = resolve; });
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Expected a push abort signal');
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        startPush(signal);
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const saveShare = vi.fn();
    const saving = shareSync().then(saveShare);

    const requestSignal = await Promise.race([pushStarted, saving.then(() => { throw new Error('Expected a push request'); })]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${config.serverUrl}/api/sync/ops`, expect.objectContaining({ method: 'POST' }));
    await vi.advanceTimersByTimeAsync(3999);
    expect(requestSignal.aborted).toBe(false);
    expect(saveShare).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await saving;
    expect(requestSignal.aborted).toBe(true);
    expect(requestSignal.reason).toEqual(new Error('请求超时，请检查网络连接后重试'));
    expect(saveShare).toHaveBeenCalledWith({ timedOut: true });
    expect(await inkDb.syncOps.get(operation.opId)).toEqual(operation);
  });

  it.each([401, 403])('propagates HTTP %i and keeps the pending operation for a retry', async (status) => {
    const workspace = newDocument('board', 'Study', workspaceId);
    const operation = createSyncOperation('documents', workspaceId, workspaceId, workspace, workspace.updatedAt);
    await inkDb.documents.put(workspace);
    await inkDb.syncOps.put(operation);
    const fetchMock = vi.fn(async () => Response.json({ detail: 'Session expired' }, { status }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(shareSync()).rejects.toMatchObject({ name: 'SyncHttpError', status, detail: 'Session expired' });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${config.serverUrl}/api/sync/ops`, expect.objectContaining({ method: 'POST' }));
    expect(await inkDb.syncOps.get(operation.opId)).toEqual(operation);
  });
});
