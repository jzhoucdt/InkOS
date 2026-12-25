import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { readWorkspaceContent } from '../../db/workspaceContent';
import { flushLibrary, newDocument, refreshLibrary } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import type { CanvasPageFrame, CanvasTargetId, DocRefCard, Folder, RemoteSessionState, SpatialLink, Stroke, ToolSet } from '../../types/ink';
import { listDeviceRecords, resetDeviceSyncState } from '../deviceSyncState';
import { multiWindowSync } from '../multiWindowSync';
import { REQUEST_TIMEOUT_MS } from '../requestTimeout';
import { decodeStrokeFromWire } from '../strokeCompactCodec';
import { REMOTE_SESSION_KV_KEY } from '../sessionHandoff';
import { createSyncClient, createSyncOperation, type MetadataBootstrapResponse,
  type SyncOperation, type WorkspaceSyncResponse } from '../syncClient';
import { ensureWorkspaceSynced, ownerRoomVersionScope, prepareOwnerRoomOperation, syncWorkspace, workspaceDownloadState } from '../workspaceSync';
import { registerWorkspacePreview, WorkspaceSyncStateMachine } from '../workspaceSyncUiState';

const config = { serverUrl: 'https://sync.example.com', authToken: 'test-token', accountId: 'test-account' };
const defaultMetadata: MetadataBootstrapResponse = {
  cursor: 30, folders: [], documents: [], toolPresets: [], sessionState: null,
};
const workspace = { ...newDocument('board', 'Study', 'study'), updatedAt: 10 };
const other = { ...newDocument('board', 'Other', 'other'), updatedAt: 10 };
const emptyWorkspace: WorkspaceSyncResponse = {
  cursor: 35, workspaceId: workspace.id, documentIds: [workspace.id],
  strokes: [], notes: [], images: [], clips: [], spatialLinks: [],
};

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
    if (url.searchParams.get('mode') === 'meta') return Response.json({ snapshot_available: false, head_cursor: 35 });
    if (url.pathname.endsWith('/stream')) return new Response(null, { status: 404 });
    return handler(url, request);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('metadata-first workspace sync', () => {
  let scope: string;
  let stateKey: string;

  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    await useInkStore.getState().hydrateFromDb();
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getInitialState().workspaceSettings, ...config } });
    scope = await ownerRoomVersionScope(config);
    stateKey = `workspace-sync:${scope}`;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all([useInkStore.getState().flushPersistence(), flushLibrary()]);
    vi.restoreAllMocks();
    await inkDb.delete();
  });

  async function putSyncState(cursor: number, metadataBootstrapped?: boolean) {
    await inkDb.kv.put({ key: stateKey, value: {
      cursor, metadataBootstrapped, ...(metadataBootstrapped && { metadataReconcileVersion: 1 }),
      dirtySnapshots: {}, snapshotDates: {},
    } });
  }

  it('waits for the open workspace and reports pending edits made after the push', async () => {
    const stages: string[] = [];
    let release!: () => void;
    const download = new Promise<void>((resolve) => { release = resolve; });
    mockApi(async (url) => {
      if (url.pathname === '/api/sync/bootstrap-metadata') {
        return Response.json({ ...defaultMetadata, documents: [workspace] });
      }
      expect(url.pathname).toBe('/api/sync/workspace/study');
      await download;
      return Response.json({ ...emptyWorkspace, strokes: [stroke('from-cloud', 'board:study', 20)] });
    });
    const finishOpenWorkspace = vi.fn(async () => {
      await ensureWorkspaceSynced(config, workspace.id);
    });
    const syncing = syncWorkspace(config, undefined, {
      onProgress: ({ stage }) => stages.push(stage), finishOpenWorkspace,
    });
    await vi.waitFor(() => expect(finishOpenWorkspace).toHaveBeenCalledOnce());
    expect(await workspaceDownloadState(config, workspace.id)).toBe('required');
    expect(await workspaceDownloadState(config, 'unpublished')).toBe('ready');
    expect(stages).not.toContain('done');
    const edit = stroke('after-push', 'board:study', 40);
    await inkDb.syncOps.put(createSyncOperation('strokes', workspace.id, edit.id, edit, 40));
    release();
    await syncing;
    expect(stages.at(-1)).toBe('pending');
    expect(stages).not.toContain('done');
    expect(await inkDb.strokes.get('from-cloud')).toBeDefined();
    expect(await workspaceDownloadState(config, workspace.id)).toBe('ready');
  });

  it('lets a sync cancellation stop an already running first download and allows an immediate retry', async () => {
    await putSyncState(30, true);
    const abort = new AbortController();
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (++requests === 1) return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
      if (new URL(input).searchParams.get('mode') === 'meta') return Response.json({ snapshot_available: false, head_cursor: 35 });
      return new Response([
        JSON.stringify({ type: 'meta', workspaceId: workspace.id, documentIds: [workspace.id], cursor: 35, snapshotCursor: 35, mode: 'bundle' }),
        JSON.stringify({ type: 'done', cursor: 35, snapshotCursor: 35, deltaIncluded: true }),
      ].join('\n'));
    }));
    const first = ensureWorkspaceSynced(config, workspace.id);
    await vi.waitFor(() => expect(requests).toBe(1));
    const subscribed = vi.spyOn(abort.signal, 'addEventListener');
    const second = ensureWorkspaceSynced(config, workspace.id, { signal: abort.signal });
    const cancelled = Promise.allSettled([first, second]);
    await vi.waitFor(() => expect(subscribed).toHaveBeenCalledWith('abort', expect.any(Function), { once: true }));
    abort.abort();
    const retry = ensureWorkspaceSynced(config, workspace.id);
    expect((await cancelled).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(await retry).toBe(true);
    expect(requests).toBe(3);
  });

  it('publishes shelf metadata, versions, and session before uploading offline changes', async () => {
    const starter = { ...newDocument('board', '无限白板', 'default'), updatedAt: 0, ownerAccountId: undefined };
    const offline = { ...workspace, title: 'Offline title', updatedAt: 50 };
    const deleted: Folder = { id: 'old-folder', name: 'Old', parentId: null, createdAt: 1, updatedAt: 2 };
    const folder: Folder = { ...deleted, id: 'new-folder', name: 'New' };
    const preset: ToolSet = { id: 'preset', name: 'Preset', icon: 'custom', wheelSlots: [], brushSlots: [], createdAt: 1, updatedAt: 2 };
    const sessionState: RemoteSessionState = {
      id: '__session_state__', kind: 'session-state', view: 'library',
      activeWorkspaceId: null, openWorkspaceIds: [], deviceId: 'remote', updatedAt: 30,
    };
    const offlineOp = createSyncOperation('documents', offline.id, offline.id, offline, offline.updatedAt);
    await inkDb.documents.bulkPut([starter, offline]);
    await inkDb.folders.put(deleted);
    await inkDb.syncOps.put(offlineOp);
    await useInkStore.getState().hydrateFromDb();

    const requestLog: string[] = [];
    mockApi((url, request) => {
      requestLog.push(`${request?.method} ${url.pathname}${url.search}`);
      if (url.pathname === '/api/sync/bootstrap-metadata') {
        return Response.json({
          ...defaultMetadata, documents: [workspace, other], folders: [folder], toolPresets: [preset], sessionState,
          versions: {
            documents: { study: { timestamp: 20, opId: 'remote-study' }, other: { timestamp: 25, opId: 'remote-other' } },
            folders: { [folder.id]: { timestamp: 5, opId: 'remote-folder' }, [deleted.id]: { timestamp: 10, opId: 'delete-folder' } },
            toolPresets: { [preset.id]: { timestamp: 2, opId: 'remote-preset' } },
          },
        } satisfies MetadataBootstrapResponse);
      }
      if (request?.method === 'POST' && url.pathname === '/api/sync/ops') {
        const body = JSON.parse(String(request.body)) as { operations: SyncOperation[] };
        expect(body.operations).toEqual([expect.objectContaining({ opId: offlineOp.opId })]);
        return Response.json({ cursors: [31] });
      }
      if (url.pathname === '/api/sync/ops') {
        return Response.json({ cursor: 31, operations: [], hasMore: false });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    });

    const onShelfPulled = vi.fn(async () => {
      requestLog.push('shelf');
      await refreshLibrary();
      expect(useInkStore.getState().documents).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: other.id, updatedAt: 25 }),
        expect.objectContaining({ id: offline.id, title: offline.title }),
      ]));
      expect(useInkStore.getState().hydratedWorkspaceIds).toEqual([]);
      expect(useInkStore.getState().strokesByTarget).toEqual({});
      expect(await inkDb.documents.get(starter.id)).toBeUndefined();
      expect(await inkDb.folders.get(deleted.id)).toBeUndefined();
      expect(await inkDb.folders.get(folder.id)).toMatchObject({ updatedAt: 5 });
      expect(await inkDb.toolSets.get(preset.id)).toEqual(preset);
      expect(await inkDb.syncVersions.get(`${scope}:documents:${other.id}`)).toMatchObject({ timestamp: 25, opId: 'remote-other' });
      expect(await inkDb.syncVersions.get(`${scope}:documents:${workspace.id}`)).toBeUndefined();
      expect(await inkDb.syncVersions.get(`${scope}:folders:${deleted.id}`)).toMatchObject({ timestamp: 10, opId: 'delete-folder' });
      expect(await inkDb.syncVersions.get(`${scope}:toolPresets:${preset.id}`)).toMatchObject({ timestamp: 2, opId: 'remote-preset' });
      expect(await inkDb.kv.get(REMOTE_SESSION_KV_KEY)).toMatchObject({ value: sessionState });
      expect(await inkDb.kv.get(`workspace-sync-owner:${scope}`)).toMatchObject({
        value: JSON.stringify([config.serverUrl, config.accountId]),
      });
      expect(await inkDb.kv.get(stateKey)).toMatchObject({ value: { cursor: 30, metadataBootstrapped: true, remoteHydratedWorkspaces: {} } });
    });

    await expect(syncWorkspace(config, onShelfPulled)).resolves.toEqual({ cursor: 31, changed: true });
    expect(onShelfPulled).toHaveBeenCalledOnce();
    expect(requestLog).toEqual(['GET /api/sync/bootstrap-metadata', 'shelf', 'POST /api/sync/ops', 'GET /api/sync/ops?since=30&limit=1000']);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('bootstraps the full bookshelf after an unbound legacy scope cannot seed another account', async () => {
    const legacyConfig = { ...config, accountId: undefined };
    const legacyScope = await ownerRoomVersionScope(legacyConfig);
    const folders: Folder[] = ['期末周周周周周周', '高三物化', '家教', '燕燕', '生活', '实验室', '柳才权', '沈轩']
      .map((name, index) => ({ id: `folder-${index}`, name, parentId: null, createdAt: 1, updatedAt: index + 1 }));
    const documents = Array.from({ length: 205 }, (_, index) => {
      const id = index === 0 ? 'b49501a7' : `d660-${String(index).padStart(3, '0')}`;
      const document = { ...newDocument(index < 162 ? 'board' : index < 192 ? 'pdf' : 'board', `Document ${index}`, id),
        updatedAt: index + 10, folderId: folders[index % folders.length].id };
      if (index >= 162 && index < 192) document.parentWorkspaceId = 'd660-000';
      if (index >= 192) document.trashedAt = 176000 + index;
      return document;
    });
    const versions = {
      documents: Object.fromEntries(documents.map((doc) => [doc.id, { timestamp: doc.updatedAt, opId: `remote-${doc.id}` }])),
      folders: Object.fromEntries(folders.map((folder) => [folder.id, { timestamp: folder.updatedAt, opId: `remote-${folder.id}` }])),
    };
    await inkDb.kv.put({ key: `workspace-sync:${legacyScope}`, value: {
      cursor: 176021, metadataBootstrapped: false, dirtySnapshots: {}, snapshotDates: {},
    } });
    // These newer versions came from an earlier token-only session. b49501a7
    // is the only metadata row that does not collide with that stale scope.
    await inkDb.syncVersions.bulkPut([
      ...documents.filter(({ id }) => id !== 'b49501a7').map((doc) => ({
        key: `${legacyScope}:documents:${doc.id}`, timestamp: 999999, opId: 'old-session-newer', documentId: doc.id,
      })),
      ...folders.map((folder) => ({
        key: `${legacyScope}:folders:${folder.id}`, timestamp: 999999, opId: 'old-session-newer', documentId: folder.id,
      })),
    ]);
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ...config, syncMode: 'cloud' } });
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, syncMode: 'self-hosted' } });
    mockApi((url, request) => {
      if (url.pathname === '/api/sync/cursor-window') return Response.json({ oldestRetainedCursor: 1, headCursor: 176021 });
      if (url.pathname === '/api/sync/bootstrap-metadata') {
        return Response.json({ cursor: 176021, folders, documents, toolPresets: [], sessionState: null, versions });
      }
      if (url.pathname === '/api/sync/ops' && request?.method === 'POST') return Response.json({ cursors: [176022] });
      if (url.pathname === '/api/sync/ops') return Response.json({ cursor: 176021, operations: [], hasMore: false });
      if (url.pathname === '/api/sync/session') return Response.json({ sessionState: null });
      throw new Error(`Unexpected request ${url.pathname}`);
    });

    await expect(syncWorkspace(config, refreshLibrary)).resolves.toMatchObject({ cursor: 176021, changed: true });
    const visible = useInkStore.getState().documents.filter((doc) => doc.trashedAt === null && !doc.parentWorkspaceId);
    expect(visible).toHaveLength(162);
    expect(visible.map(({ id }) => id)).toContain('b49501a7');
    expect(useInkStore.getState().folders.map(({ name }) => name).sort()).toEqual(folders.map(({ name }) => name).sort());
    expect(await inkDb.documents.count()).toBe(205);
    expect(await inkDb.folders.count()).toBe(8);
    expect(await inkDb.kv.get(`workspace-sync:${scope}`)).toMatchObject({ value: { cursor: 176021, metadataBootstrapped: true } });
  });

  it('self-heals an already-poisoned v0.9.0 scope when cursor equals headCursor and restores missing docs/folders once', async () => {
    const folders: Folder[] = ['期末周周周周周周', '高三物化', '家教', '燕燕', '生活', '实验室', '柳才权', '沈轩']
      .map((name, index) => ({ id: `folder-${index}`, name, parentId: null, createdAt: 1, updatedAt: index + 1 }));
    const documents = Array.from({ length: 205 }, (_, index) => {
      const id = index === 0 ? 'b49501a7' : `d660-${String(index).padStart(3, '0')}`;
      const document = { ...newDocument(index < 162 ? 'board' : index < 192 ? 'pdf' : 'board', `Document ${index}`, id),
        updatedAt: index + 10, folderId: folders[index % folders.length].id };
      if (index >= 162 && index < 192) document.parentWorkspaceId = 'd660-000';
      if (index >= 192) document.trashedAt = 176000 + index;
      return document;
    });
    const versions = {
      documents: Object.fromEntries(documents.map((doc) => [doc.id, { timestamp: doc.updatedAt, opId: `remote-${doc.id}` }])),
      folders: Object.fromEntries(folders.map((folder) => [folder.id, { timestamp: folder.updatedAt, opId: `remote-${folder.id}` }])),
    };
    const owner = JSON.stringify([config.serverUrl, config.accountId]);
    // Reproduce exact live founder PC state: already cursor=176021 === headCursor,
    // metadataBootstrapped=true, no metadataReconcileVersion, only b49501a7 in IDB,
    // and stale newer syncVersions poisoning the other 204 docs + 8 folders.
    await inkDb.kv.put({ key: stateKey, value: {
      cursor: 176021, metadataBootstrapped: true, dirtySnapshots: {}, snapshotDates: {}, remoteHydratedWorkspaces: { b49501a7: 1 },
    } });
    await inkDb.documents.put({ ...documents[0], ownerAccountId: owner });
    await inkDb.syncVersions.bulkPut([
      ...documents.filter(({ id }) => id !== 'b49501a7').map((doc) => ({
        key: `${scope}:documents:${doc.id}`, timestamp: 999999, opId: 'poisoned-newer', documentId: doc.id,
      })),
      ...folders.map((folder) => ({
        key: `${scope}:folders:${folder.id}`, timestamp: 999999, opId: 'poisoned-newer', documentId: folder.id,
      })),
    ]);
    // Add one pending local delete that must NOT be resurrected by self-heal.
    await inkDb.syncOps.put({
      opId: 'pending-del', collection: 'documents', entityId: 'd660-005', documentId: 'd660-005',
      action: 'delete', timestamp: 1000, ownerAccountId: owner,
    });
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings, ...config, syncMode: 'cloud' } });
    const requests: string[] = [];
    mockApi((url, request) => {
      requests.push(url.pathname);
      if (url.pathname === '/api/sync/cursor-window') return Response.json({ oldestRetainedCursor: 1, headCursor: 176021 });
      if (url.pathname === '/api/sync/bootstrap-metadata') {
        return Response.json({ cursor: 176021, folders, documents, toolPresets: [], sessionState: null, versions });
      }
      if (url.pathname === '/api/sync/ops' && request?.method === 'POST') return Response.json({ cursors: [176022] });
      if (url.pathname === '/api/sync/ops') return Response.json({ cursor: 176021, operations: [], hasMore: false });
      if (url.pathname === '/api/sync/session') return Response.json({ sessionState: null });
      throw new Error(`Unexpected request ${url.pathname}`);
    });

    await expect(syncWorkspace(config, refreshLibrary)).resolves.toMatchObject({ cursor: 176021, changed: true });
    expect(requests).toContain('/api/sync/bootstrap-metadata');
    const visible = useInkStore.getState().documents.filter((doc) => doc.trashedAt === null && !doc.parentWorkspaceId);
    expect(visible).toHaveLength(161); // 162 minus d660-005 with pending local delete
    expect(useInkStore.getState().folders.map(({ name }) => name).sort()).toEqual(folders.map(({ name }) => name).sort());
    expect(await inkDb.documents.get('d660-005')).toBeUndefined();
    expect(await inkDb.kv.get(stateKey)).toMatchObject({ value: {
      cursor: 176021, metadataBootstrapped: true, metadataReconcileVersion: 1, remoteHydratedWorkspaces: { b49501a7: 1 },
    } });
    // Second sync must NOT re-call bootstrap-metadata
    requests.length = 0;
    await syncWorkspace(config, refreshLibrary);
    expect(requests).not.toContain('/api/sync/bootstrap-metadata');
  });

  it.each([404, 405])('falls back to the full operation history when metadata returns HTTP %i', async (status) => {
    const fetchMock = mockApi((url) => {
      if (url.pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status });
      expect(url.searchParams.get('since')).toBe('0');
      const op = createSyncOperation('documents', workspace.id, workspace.id, workspace, workspace.updatedAt);
      return Response.json({ cursor: 4, operations: [{ ...op, cursor: 4 }], hasMore: false, sessionState: null });
    });

    await expect(syncWorkspace(config)).resolves.toEqual({ cursor: 4, changed: true });
    expect(await inkDb.documents.get(workspace.id)).toMatchObject({ title: workspace.title });
    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(false);
    expect(fetchMock.mock.calls.map(([input]) => new URL(input).pathname))
      .toEqual(['/api/sync/bootstrap-metadata', '/api/sync/ops', '/api/snapshots']);
  });

  it('keeps a cloud default board and ignores remote metadata older than a recorded version', async () => {
    const cloudDefault = { ...newDocument('board', '无限白板', 'default'), updatedAt: 0 };
    const existing = { ...workspace, title: 'Newer local metadata', updatedAt: 50 };
    await inkDb.documents.put(existing);
    await inkDb.syncVersions.put({ key: `${scope}:documents:study`, timestamp: 50, opId: 'newer-stored' });
    mockApi((url) => {
      expect(url.pathname).toBe('/api/sync/bootstrap-metadata');
      return Response.json({
        ...defaultMetadata, documents: [cloudDefault, workspace],
        versions: { documents: { default: { timestamp: 0, opId: 'remote-default' }, study: { timestamp: 10, opId: 'remote-study' } } },
      } satisfies MetadataBootstrapResponse);
    });

    await expect(syncWorkspace(config)).resolves.toEqual({ cursor: 30, changed: true });
    expect(await inkDb.documents.get(cloudDefault.id)).toMatchObject({ title: cloudDefault.title });
    expect(await inkDb.documents.get(existing.id)).toEqual({
      ...existing, ownerAccountId: JSON.stringify([config.serverUrl, config.accountId]),
    });
    expect(await inkDb.syncVersions.get(`${scope}:documents:${existing.id}`)).toMatchObject({ timestamp: 50, opId: 'newer-stored' });
  });

  it('continues incremental sync on a legacy device with a saved cursor', async () => {
    await putSyncState(17);
    await inkDb.documents.put(workspace);
    const existing = stroke('existing', 'board:study', 11);
    await inkDb.strokes.put(existing);
    const incoming = stroke('incoming', 'board:study', 18);
    const fetchMock = mockApi((url) => {
      if (['/api/sync/cursor-window', '/api/sync/bootstrap-metadata'].includes(url.pathname)) return new Response(null, { status: 404 });
      expect(url.pathname).toBe('/api/sync/ops');
      expect(url.searchParams.get('since')).toBe('17');
      const op = createSyncOperation('strokes', workspace.id, incoming.id, incoming, incoming.updatedAt);
      return Response.json({ cursor: 18, operations: [{ ...op, cursor: 18 }], hasMore: false, sessionState: null });
    });
    await expect(syncWorkspace(config)).resolves.toEqual({ cursor: 18, changed: true });
    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(false);
    expect(fetchMock.mock.calls.map(([input]) => new URL(input).pathname))
      .toEqual(['/api/sync/cursor-window', '/api/sync/bootstrap-metadata', '/api/sync/ops', '/api/snapshots']);
    expect(await inkDb.strokes.bulkGet([existing.id, incoming.id])).toEqual([existing, incoming]);
  });

  it.each([100, 7000])('realigns cursor %i and retains groups through a newer queued layout edit', async (cursor) => {
    const groups = [{ id: 'research', name: 'Research', order: 0 }];
    const oldLayout = resolveStudyWorkspace(workspace, []);
    const remote = { ...workspace, workspace: { ...oldLayout, groups }, updatedAt: 40 };
    const offline = { ...workspace, workspace: { ...oldLayout, focusedPaneId: 'p1' }, updatedAt: 70 };
    const pending = createSyncOperation('documents', workspace.id, workspace.id, offline, offline.updatedAt);
    await inkDb.documents.put(offline);
    await inkDb.syncOps.put(pending);
    await inkDb.kv.put({ key: stateKey, value: { cursor, metadataBootstrapped: true,
      dirtySnapshots: {}, snapshotDates: {}, remoteHydratedWorkspaces: { study: cursor }, localWorkspaces: { 'local-only': 7 } } });
    const latest = stroke('latest-stroke', 'board:study', 4500);
    const fetchMock = mockApi((url, request) => {
      switch (url.pathname) {
        case '/api/sync/cursor-window':
          return Response.json({ headCursor: 5000, oldestRetainedCursor: 1 });
        case '/api/sync/bootstrap-metadata':
          return Response.json({ ...defaultMetadata, cursor: 5000, documents: [remote, other] });
        case '/api/sync/workspace/study':
          return Response.json({ ...emptyWorkspace, mode: 'bundle', cursor: 5000, strokes: [latest] });
        case '/api/sync/ops':
          if (request?.method === 'POST') {
            expect(JSON.parse(String(request.body)).operations).toEqual([expect.objectContaining({ opId: pending.opId,
              value: expect.objectContaining({ workspace: expect.objectContaining({ groups, focusedPaneId: 'p1' }) }),
            })]);
            return Response.json({ cursors: [5001] });
          }
          expect(url.searchParams.get('since')).toBe('5000');
          return Response.json({ operations: [], cursor: 5001, hasMore: false });
        default: throw new Error(`Unexpected request ${url.pathname}`);
      }
    });

    await expect(syncWorkspace(config, async () => {
      expect(await inkDb.syncOps.get(pending.opId)).toEqual(pending);
      expect(await inkDb.strokes.get(latest.id)).toBeUndefined();
      expect(await inkDb.documents.get(other.id)).toBeDefined();
      expect(await inkDb.kv.get(stateKey)).toMatchObject({ value: {
        cursor: 5000, remoteHydratedWorkspaces: {}, localWorkspaces: { 'local-only': 7 },
      } });
    })).resolves.toEqual({ cursor: 5001, changed: true });
    expect(fetchMock.mock.calls.slice(0, 2).map(([input]) => new URL(input).pathname))
      .toEqual(['/api/sync/cursor-window', '/api/sync/bootstrap-metadata']);
    expect(await workspaceDownloadState(config, workspace.id)).toBe('cached');
    expect(await workspaceDownloadState(config, other.id)).toBe('required');
    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(true);
    expect(await inkDb.strokes.get(latest.id)).toEqual(latest);
    expect(await inkDb.kv.get(stateKey)).toMatchObject({ value: { cursor: 5001, remoteHydratedWorkspaces: { study: 5000 } } });
  });

  it.each([true, false])('recovers an expired cursor with metadata endpoint available=%s', async (available) => {
    await inkDb.kv.put({ key: stateKey, value: { cursor: 100, metadataBootstrapped: true, metadataReconcileVersion: 1,
      remoteHydratedWorkspaces: { study: 100 }, dirtySnapshots: {}, snapshotDates: {} } });
    const pulled: string[] = [];
    mockApi((url) => {
      if (url.pathname === '/api/sync/cursor-window') return new Response(null, { status: 404 });
      if (url.pathname === '/api/sync/bootstrap-metadata') return available
        ? Response.json({ ...defaultMetadata, cursor: 5000 }) : new Response(null, { status: 404 });
      expect(url.pathname).toBe('/api/sync/ops');
      const since = url.searchParams.get('since')!;
      pulled.push(since);
      return since === '100'
        ? Response.json({ detail: { code: 'cursor_expired', oldestRetainedCursor: 500, headCursor: 5000 } }, { status: 409 })
        : Response.json({ operations: [], cursor: 5000, hasMore: false, sessionState: null });
    });
    await expect(syncWorkspace(config)).resolves.toEqual({ cursor: 5000, changed: true });
    expect(pulled).toEqual(available ? ['100'] : ['100', '0']);
    const state = (await inkDb.kv.get(stateKey))?.value;
    expect(state).not.toHaveProperty('needsReplay');
    if (available) expect(state).toMatchObject({ remoteHydratedWorkspaces: {} });
  });

  it.each([
    ['missing notes', { notes: undefined }],
    ['malformed strokes', { strokes: {} }],
    ['missing document IDs', { documentIds: undefined }],
    ['invalid cursor', { cursor: '35' }],
    ['invalid docRefs', { docRefs: null }],
    ['invalid pageFrames', { pageFrames: false }],
  ] as const)('keeps a bundle with %s blocked until a complete retry', async (_reason, invalid) => {
    await putSyncState(30, true);
    await inkDb.syncVersions.put({ key: `${scope}:documents:study`, timestamp: 10, opId: 'remote-study' });
    const incoming = stroke('incoming', 'board:study', 32);
    const complete = { ...emptyWorkspace, mode: 'bundle', strokes: [incoming] };
    mockApi(() => Response.json({ ...complete, ...invalid }));

    await expect(ensureWorkspaceSynced(config, workspace.id)).rejects.toThrow('同步返回的工作区数据不完整');
    expect(await inkDb.strokes.count()).toBe(0);
    expect(await inkDb.syncOps.count()).toBe(0);
    expect((await inkDb.kv.get(stateKey))?.value).not.toHaveProperty('remoteHydratedWorkspaces.study');
    expect(await workspaceDownloadState(config, workspace.id)).toBe('required');

    mockApi(() => Response.json(complete));
    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(true);
    expect(await inkDb.strokes.get(incoming.id)).toEqual(incoming);
    expect(await workspaceDownloadState(config, workspace.id)).toBe('ready');
  });

  it('rejects incomplete snapshot content before applying ink or requesting deltas', async () => {
    await putSyncState(30, true);
    await inkDb.syncVersions.put({ key: `${scope}:documents:study`, timestamp: 10, opId: 'remote-study' });
    const payload = { ...emptyWorkspace, strokes: [stroke('partial', 'board:study', 32)], notes: undefined };
    const fetchMock = mockApi(() => Response.json({
      mode: 'snapshot', workspaceId: workspace.id, documentIds: [workspace.id], cursor: 40,
      snapshot: { id: 'checkpoint', cursor: 35, payload },
    }));

    await expect(ensureWorkspaceSynced(config, workspace.id)).rejects.toThrow('同步返回的工作区数据不完整');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await inkDb.strokes.count()).toBe(0);
    expect((await inkDb.kv.get(stateKey))?.value).not.toHaveProperty('remoteHydratedWorkspaces.study');
    expect(await workspaceDownloadState(config, workspace.id)).toBe('required');
  });

  it.each([25, 80])('bounds snapshot deltas to the workspace and leaves the global cursor at %i', async (cursor) => {
    await putSyncState(cursor, true);
    const child = 'child-doc';
    const relevant = stroke('delta-child', `pdf-page:${child}:2`, 32);
    const unrelated = stroke('delta-other', 'board:other', 33);
    const late = stroke('delta-late', 'board:study', 41);
    mockApi((url) => {
      if (url.pathname === '/api/sync/workspace/study') return Response.json({
        mode: 'snapshot', workspaceId: workspace.id, documentIds: [workspace.id, child], cursor: 40,
        snapshot: { id: 'checkpoint', cursor: 30, payload: emptyWorkspace },
      });
      expect(url.pathname).toBe('/api/sync/ops');
      expect(Object.fromEntries(url.searchParams)).toMatchObject({ since: '30', until: '40', workspaceId: workspace.id });
      const rows = [[relevant, child], [unrelated, other.id], [late, workspace.id]] as const;
      const operations = rows.map(([row, docId]) => ({
        ...createSyncOperation('strokes', docId, row.id, row, row.updatedAt), cursor: row.updatedAt,
      }));
      return Response.json({ operations, cursor: 41, hasMore: false });
    });

    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(true);
    expect(await inkDb.strokes.toArray()).toEqual([relevant]);
    expect(await inkDb.kv.get(stateKey)).toMatchObject({ value: { cursor, remoteHydratedWorkspaces: { study: 40 } } });
  });

  it('falls back to a workspace bundle when the snapshot cursor has expired', async () => {
    await putSyncState(40, true);
    const incoming = stroke('bundle-stroke', 'board:study', 38);
    const requests: string[] = [];
    mockApi((url) => {
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === '/api/sync/ops') return Response.json({
        detail: { code: 'cursor_expired', oldestRetainedCursor: 35, headCursor: 40 },
      }, { status: 409 });
      if (url.searchParams.get('mode') === 'snapshot') return Response.json({
        mode: 'snapshot', workspaceId: workspace.id, documentIds: [workspace.id], cursor: 40,
        snapshot: { id: 'old', cursor: 30, payload: emptyWorkspace },
      });
      return Response.json({ ...emptyWorkspace, cursor: 40, strokes: [incoming] });
    });
    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(true);
    expect(requests).toEqual([
      '/api/sync/workspace/study?mode=snapshot',
      '/api/sync/ops?since=30&limit=1000&until=40&workspaceId=study',
      '/api/sync/workspace/study',
    ]);
    expect(await inkDb.strokes.get(incoming.id)).toEqual(incoming);
    expect(await inkDb.kv.get(stateKey)).toMatchObject({ value: { cursor: 40, remoteHydratedWorkspaces: { study: 40 } } });
  });

  it('deduplicates a targeted workspace pull, applies tombstones, and preserves newer local edits', async () => {
    await putSyncState(30, true);
    const child = { ...newDocument('pdf', 'Article', 'article'), parentWorkspaceId: workspace.id };
    await inkDb.documents.bulkPut([workspace, other, child]);
    const local = stroke('pending-newer', 'board:study', 70);
    const pendingDelete = stroke('pending-delete', 'board:study', 70);
    const gone = stroke('remote-deleted', 'board:study', 4);
    const incoming = stroke('new-child-stroke', 'pdf-page:article:2', 10);
    const docRef: DocRefCard = {
      id: 'incoming-doc-ref', targetId: incoming.targetId, docId: other.id, titleSnapshot: other.title,
      x: 100, y: 100, width: 160, height: 96, previewMode: 'crop', createdAt: 2, updatedAt: 45,
    };
    const pageFrame: CanvasPageFrame = {
      id: 'incoming-page-frame', targetId: incoming.targetId, docId: child.id, page: 3,
      x: 12, y: 24, w: 160, h: 240, z: 0, createdAt: 2,
    };
    const pageFrameWithInlineData = { ...pageFrame, imageDataUrl: 'extra-field' };
    const unrelated = stroke('unrelated', 'board:other', 19);
    const anchor = { docId: workspace.id, targetId: 'board:study', bbox: gone.bbox, kind: 'canvas-selection' } as const;
    const link: SpatialLink = { id: 'link', workspaceId: workspace.id, from: anchor, to: anchor, kind: 'link', createdAt: 4 };
    await inkDb.strokes.bulkPut([local, gone, unrelated]);
    await inkDb.spatialLinks.put(link);
    const pending = [createSyncOperation('strokes', workspace.id, local.id, local, local.updatedAt),
      createSyncOperation('strokes', workspace.id, pendingDelete.id, undefined, pendingDelete.updatedAt)];
    await inkDb.syncOps.bulkPut(pending);
    await useInkStore.getState().hydrateWorkspace(workspace.id);
    const publish = vi.spyOn(multiWindowSync, 'publish');

    const fetchMock = mockApi(async (url) => {
      expect(url.pathname).toBe('/api/sync/workspace/study');
      return Response.json({
        ...emptyWorkspace, documentIds: [workspace.id, child.id],
        strokes: [incoming, { ...local, updatedAt: 30 }, { ...pendingDelete, updatedAt: 30 }],
        docRefs: [docRef],
        pageFrames: [pageFrameWithInlineData],
        versions: {
          strokes: {
            [local.id]: { timestamp: 30, opId: 'older-put' },
            [pendingDelete.id]: { timestamp: 30, opId: 'older-than-delete' },
            [incoming.id]: { timestamp: 45, opId: 'incoming', documentId: child.id },
            [gone.id]: { timestamp: 45, opId: 'delete' },
          },
          docRefs: { [docRef.id]: { timestamp: 45, opId: 'incoming-doc-ref', documentId: child.id } },
          pageFrames: { [pageFrame.id]: { timestamp: 45, opId: 'incoming-page-frame', documentId: child.id } },
          spatialLinks: { [link.id]: { timestamp: 45, opId: 'delete-link' } },
        },
      } satisfies WorkspaceSyncResponse);
    });

    await expect(Promise.all([ensureWorkspaceSynced(config, workspace.id), ensureWorkspaceSynced(config, workspace.id)]))
      .resolves.toEqual([true, true]);
    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(false);
    expect(fetchMock.mock.calls.map(([input]) => new URL(input))).toMatchObject([
      { pathname: '/api/sync/workspace/study', search: '?mode=meta' },
      { pathname: '/api/sync/workspace/study/stream' },
      { pathname: '/api/sync/workspace/study', search: '?mode=snapshot' },
    ]);
    expect(publish.mock.calls).toEqual([
      [expect.objectContaining({ type: 'ink-target-updated', workspaceId: workspace.id, targetId: incoming.targetId })],
      [expect.objectContaining({ type: 'ink-target-updated', workspaceId: workspace.id, targetId: gone.targetId })],
      [{ type: 'spatial-links-updated', workspaceId: workspace.id }],
    ]);
    expect(await inkDb.strokes.bulkGet([local.id, pendingDelete.id, gone.id, incoming.id, unrelated.id]))
      .toEqual([local, undefined, undefined, incoming, unrelated]);
    expect(await inkDb.syncOps.bulkGet(pending.map(({ opId }) => opId))).toEqual(pending);
    expect(await inkDb.spatialLinks.get(link.id)).toBeUndefined();
    expect(await inkDb.docRefs.get(docRef.id)).toEqual(docRef);
    expect(await inkDb.pageFrames.get(pageFrame.id)).toEqual(pageFrame);
    expect(await inkDb.syncVersions.get(`${scope}:pageFrames:${pageFrame.id}`)).toMatchObject({ timestamp: 45, opId: 'incoming-page-frame' });
    expect(await inkDb.syncVersions.get(`${scope}:strokes:${incoming.id}`)).toMatchObject({ timestamp: 45, opId: 'incoming' });
    expect(await inkDb.syncVersions.get(`${scope}:strokes:${gone.id}`)).toMatchObject({ timestamp: 45, opId: 'delete' });
    expect(await inkDb.syncVersions.get(`${scope}:spatialLinks:${link.id}`)).toMatchObject({ timestamp: 45, opId: 'delete-link' });
    expect(await inkDb.kv.get(stateKey)).toMatchObject({ value: { cursor: 30, remoteHydratedWorkspaces: { study: 35 } } });
    const state = useInkStore.getState();
    expect(state.strokesByTarget).toMatchObject({ 'board:study': [local], 'pdf-page:article:2': [incoming] });
    expect(state.strokesByTarget['board:other']).toBeUndefined();
    expect(state.docRefsByTarget[docRef.targetId]).toEqual([docRef]);
    expect(state.pageFramesByTarget[pageFrame.targetId]).toEqual([pageFrame]);
    expect(state.spatialLinks).toEqual([]);
  });

  it('strips legacy stroke IDs on outgoing and lazy workspace hydration paths', async () => {
    await putSyncState(30, true);
    await inkDb.documents.put(workspace);
    const transcription = {
      clusterId: 'cluster-legacy', text: 'recognized', latex: 'x^2',
      bbox: { minX: 1, minY: 2, maxX: 3, maxY: 4 }, source: 'local-ocr' as const, updatedAt: 42,
      strokeCount: 900, strokeHash: '0123456789abcdef', strokeIds: Array.from({ length: 900 }, (_, index) => `stroke-${index}`),
    };
    const { strokeIds: _legacyIds, ...cleanTranscription } = transcription;
    const incoming = { ...stroke('legacy-incoming', 'board:study', 42), cluster_id: 'cluster-legacy', transcription };
    const outgoing = createSyncOperation('strokes', workspace.id, 'legacy-outgoing', incoming, 42);
    const prepared = await prepareOwnerRoomOperation(config, outgoing);
    expect('points' in (prepared.value as Record<string, unknown>)).toBe(false);
    const decodedOutgoing = decodeStrokeFromWire(prepared.value as Record<string, unknown>);
    expect(decodedOutgoing).toEqual({ ...incoming, transcription: cleanTranscription });
    expect(decodedOutgoing.transcription).not.toHaveProperty('strokeIds');

    mockApi((url) => {
      expect(url.pathname).toBe('/api/sync/workspace/study');
      return Response.json({ ...emptyWorkspace, strokes: [incoming] } satisfies WorkspaceSyncResponse);
    });
    await expect(ensureWorkspaceSynced(config, workspace.id)).resolves.toBe(true);
    const stored = await inkDb.strokes.get(incoming.id);
    expect(stored?.transcription).toEqual(cleanTranscription);
    expect(stored?.transcription).not.toHaveProperty('strokeIds');

    const content = await readWorkspaceContent(workspace.id);
    expect(content.strokes[0].transcription).toEqual(cleanTranscription);
    await useInkStore.getState().hydrateWorkspace(workspace.id, { force: true });
    expect(useInkStore.getState().strokesByTarget['board:study'][0].transcription).not.toHaveProperty('strokeIds');
    expect(useInkStore.getState().strokesByTarget['board:study'][0].transcription).toMatchObject({
      text: transcription.text, latex: transcription.latex, bbox: transcription.bbox,
      clusterId: transcription.clusterId, source: transcription.source, updatedAt: transcription.updatedAt,
      strokeCount: transcription.strokeCount, strokeHash: transcription.strokeHash,
    });
  });

  it.each([404, 405])('leaves a workspace eligible for retry when its endpoint returns HTTP %i', async (status) => {
    await putSyncState(30, true);
    const fetchMock = mockApi((url) => {
      expect(url.pathname).toBe('/api/sync/workspace/new-local');
      return new Response(null, { status });
    });
    await expect(ensureWorkspaceSynced(config, 'new-local')).resolves.toBe(false);
    expect(fetchMock.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
      '/api/sync/workspace/new-local', '/api/sync/workspace/new-local/stream', '/api/sync/workspace/new-local',
    ]);
    expect((await inkDb.kv.get(stateKey))?.value).not.toHaveProperty('remoteHydratedWorkspaces');
  });

  it('defers the incremental IDB merge until pen-up and fades only inserted IDs after refresh', async () => {
    await putSyncState(30, true);
    await inkDb.documents.put(workspace);
    const old = stroke('existing', 'board:study', 12);
    const incoming = stroke('from-cloud', 'board:study', 32);
    await inkDb.strokes.put(old);
    await useInkStore.getState().hydrateWorkspace(workspace.id);
    const machine = new WorkspaceSyncStateMachine(() => new Set(
      useInkStore.getState().strokesByTarget['board:study'].map(({ id }) => id)));
    const unregister = registerWorkspacePreview(machine, new Set([workspace.id]));
    const begin = vi.spyOn(machine, 'begin');
    const up = machine.beginStroke();
    mockApi((url) => {
      if (url.pathname === '/api/sync/cursor-window') return Response.json({ headCursor: 32, oldestRetainedCursor: 1 });
      expect(url.pathname).toBe('/api/sync/ops');
      const operations = [{ ...old, updatedAt: 31 }, incoming].map((row) => ({
        ...createSyncOperation('strokes', workspace.id, row.id, row, row.updatedAt), cursor: row.updatedAt,
      }));
      return Response.json({ cursor: 32, operations, hasMore: false, sessionState: null });
    });
    try {
      const pending = syncWorkspace(config, async () => {
        expect(machine.getState().phase).toBe('CATCHING_UP');
        await useInkStore.getState().refreshContent();
      });
      await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce());
      expect(machine.getState().phase).toBe('EDITING');
      expect(await inkDb.strokes.get(incoming.id)).toBeUndefined();
      up();
      await pending;
      expect(machine.getState()).toMatchObject({ phase: 'FADE_IN_NEW', newStrokeIds: new Set([incoming.id]) });
    } finally {
      up();
      unregister();
    }
  });

  it('keeps incremental annotations for unopened workspaces out of memory', async () => {
    await putSyncState(30, true);
    await inkDb.documents.bulkPut([workspace, other]);
    await useInkStore.getState().hydrateWorkspace(workspace.id);
    const active = stroke('visible', 'board:study', 31);
    const inactive = stroke('unopened', 'board:other', 32);
    mockApi((url) => {
      if (url.pathname === '/api/sync/cursor-window') return Response.json({ headCursor: 32, oldestRetainedCursor: 1 });
      expect(url.pathname).toBe('/api/sync/ops');
      expect(url.searchParams.get('since')).toBe('30');
      const operations = [active, inactive].map((row, index) => ({
        ...createSyncOperation('strokes', [workspace.id, other.id][index], row.id, row, row.updatedAt), cursor: 31 + index,
      }));
      return Response.json({ cursor: 32, operations, hasMore: false, sessionState: null });
    });

    await syncWorkspace(config, () => useInkStore.getState().refreshContent());
    expect(await inkDb.strokes.bulkGet([active.id, inactive.id])).toEqual([active, inactive]);
    expect(useInkStore.getState().hydratedWorkspaceIds).toEqual([workspace.id]);
    expect(useInkStore.getState().strokesByTarget).toEqual({ 'board:study': [active] });
  });

  it('encodes the workspace route segment', async () => {
    const id = 'study / article';
    mockApi((url) => {
      expect(url.pathname).toBe(`/api/sync/workspace/${encodeURIComponent(id)}`);
      return Response.json({ ...emptyWorkspace, workspaceId: id });
    });
    await expect(createSyncClient(config).pullWorkspace(id)).resolves.toMatchObject({ workspaceId: id });
  });

  it('lets sync transfers complete beyond the default request deadline', async () => {
    vi.useFakeTimers();
    try {
      const delay = REQUEST_TIMEOUT_MS + 1;
      const signal = new AbortController().signal;
      const fetchMock = mockApi(async (url, request) => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        request?.signal?.throwIfAborted();
        if (url.pathname === '/api/sync/workspace/study') return Response.json(emptyWorkspace);
        if (url.pathname === '/api/sync/ops' && request?.method === 'POST') return Response.json({ cursors: [] });
        if (url.pathname === '/api/sync/ops') return Response.json({ operations: [], cursor: 0, hasMore: false });
        if (url.pathname === '/api/sync/cursor-window') return Response.json({ oldestRetainedCursor: 0, headCursor: 0 });
        return Response.json({});
      });
      const client = createSyncClient(config);
      const transfers = Promise.allSettled([
        client.pushOperations([], undefined, signal),
        client.pullOperations(0, signal),
        client.bootstrapMetadata(signal),
        client.pullWorkspace(workspace.id, signal),
      ]);

      await vi.advanceTimersByTimeAsync(delay);
      expect(await transfers).toEqual([{ cursors: [] }, { operations: [], cursor: 0, hasMore: false }, {}, emptyWorkspace]
        .map((value) => ({ status: 'fulfilled', value })));
      for (const [, request] of fetchMock.mock.calls) {
        expect(request?.signal).toBeInstanceOf(AbortSignal);
        expect(request?.signal).not.toBe(signal);
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([false, true])('reconciles missing acknowledged entities with lazy metadata=%s', async (lazy) => {
    const child = { ...newDocument('board', 'Child', 'child'), parentWorkspaceId: workspace.id };
    await inkDb.documents.bulkPut([workspace, other, child]);
    const live = stroke('resurrected', `board:${workspace.id}`, 5);
    await inkDb.strokes.put(live);
    await inkDb.syncVersions.bulkPut([
      { key: `${scope}:strokes:gone`, documentId: child.id, timestamp: 100, opId: 'ack-gone' },
      { key: `${scope}:strokes:remote-only`, documentId: other.id, timestamp: 100, opId: 'ack-remote' },
      { key: `${scope}:folders:missing`, documentId: 'missing', timestamp: 100, opId: 'ack-folder' },
      { key: `${scope}:strokes:resurrected`, documentId: workspace.id, timestamp: Date.now() + 10_000, opId: 'ack-delete', deleted: true },
      { key: `${scope}:documents:${workspace.id}`, timestamp: workspace.updatedAt, opId: 'old-document' },
    ]);
    await inkDb.kv.put({ key: stateKey, value: { cursor: 30, seeded: false, metadataBootstrapped: lazy,
      remoteHydratedWorkspaces: { [workspace.id]: 30 }, dirtySnapshots: {}, snapshotDates: {} } });
    const pushed: SyncOperation[] = [];
    mockApi((url, request) => {
      if (['/api/sync/cursor-window', '/api/sync/bootstrap-metadata'].includes(url.pathname)) return new Response(null, { status: 404 });
      if (request?.method === 'POST' && url.pathname === '/api/sync/ops') {
        const ops = JSON.parse(String(request.body)).operations as SyncOperation[];
        pushed.push(...ops);
        return Response.json({ cursors: ops.map((_, index) => 31 + index) });
      }
      return Response.json({ cursor: 40, operations: [], hasMore: false });
    });
    await syncWorkspace(config);
    expect(pushed).toEqual(expect.arrayContaining([
      expect.objectContaining({ collection: 'strokes', entityId: 'gone', action: 'delete', documentId: child.id }),
      expect.objectContaining({ collection: 'folders', entityId: 'missing', action: 'delete' }),
      expect.objectContaining({ entityId: 'resurrected', action: 'put' }),
    ]));
    expect(pushed.find((op) => op.entityId === 'resurrected')!.timestamp).toBeGreaterThan(Date.now());
    expect(pushed.some((op) => op.entityId === 'remote-only')).toBe(!lazy);
    expect(await inkDb.syncVersions.get(`${scope}:documents:${workspace.id}`)).toMatchObject({ documentId: workspace.id });
  });

  it('reconciles lost deletes on a locally created workspace under lazy metadata bootstrap', async () => {
    await putSyncState(10, true);
    const created = newDocument('board', 'Local Created', 'local-ws');
    const oldStroke = stroke('old-p1', `workspace-canvas:${created.id}:main`, 50);
    const newStroke = stroke('new-p2', `workspace-canvas:${created.id}:main`, 80);
    await inkDb.documents.put(created);
    await inkDb.strokes.put(oldStroke);
    await inkDb.syncOps.bulkPut([
      createSyncOperation('documents', created.id, created.id, created, 50),
      createSyncOperation('strokes', created.id, oldStroke.id, oldStroke, 51),
    ]);
    const pushed: SyncOperation[] = [];
    mockApi((url, request) => {
      if (request?.method === 'POST' && url.pathname === '/api/sync/ops') {
        const ops = JSON.parse(String(request.body)).operations as SyncOperation[];
        pushed.push(...ops);
        return Response.json({ cursors: ops.map((_, index) => 11 + index) });
      }
      if (url.pathname === '/api/sync/cursor-window') return Response.json({ oldestRetainedCursor: 1, headCursor: 15 });
      return Response.json({ cursor: 15, operations: [], hasMore: false });
    });
    await syncWorkspace(config);
    pushed.length = 0;

    // Simulate cut+paste + dropped delete syncOp (seeded: false)
    await inkDb.strokes.delete(oldStroke.id);
    await inkDb.strokes.put(newStroke);
    await inkDb.syncOps.clear();
    const state = (await inkDb.kv.get(stateKey))!.value as Record<string, unknown>;
    await inkDb.kv.put({ key: stateKey, value: { ...state, seeded: false } });

    await syncWorkspace(config);
    expect(pushed).toEqual(expect.arrayContaining([
      expect.objectContaining({ collection: 'strokes', entityId: oldStroke.id, action: 'delete', documentId: created.id }),
      expect.objectContaining({ collection: 'strokes', entityId: newStroke.id, action: 'put', documentId: created.id }),
    ]));
  });

  it.each([false, true])('reports lock only while waiting for acquisition, waiting=%s', async (waiting) => {
    resetDeviceSyncState();
    await putSyncState(30, true);
    const stages: string[] = [];
    let releaseRequest!: () => void;
    const response = new Promise<void>((resolve) => { releaseRequest = resolve; });
    const requested = vi.fn();
    mockApi(async (url) => {
      if (url.pathname === '/api/sync/cursor-window') return Response.json({ oldestRetainedCursor: 1, headCursor: 30 });
      requested(); await response; return Response.json({ cursor: 30, operations: [], hasMore: false });
    });
    let acquire!: () => void;
    const lockRequest = vi.fn((_name: string, callback: () => Promise<unknown>) => {
      if (!waiting) return callback();
      return new Promise<unknown>((resolve) => { acquire = () => resolve(callback()); });
    });
    vi.stubGlobal('navigator', { locks: { request: lockRequest } });
    // Fake only timeout APIs so IndexedDB can continue processing real events.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const syncing = syncWorkspace(config, undefined, { onProgress: ({ stage }) => stages.push(stage) });
      await vi.waitFor(() => expect(lockRequest).toHaveBeenCalled(), { interval: 1 });
      if (!waiting) await vi.waitFor(() => expect(requested).toHaveBeenCalled(), { interval: 1 });
      await vi.advanceTimersByTimeAsync(5_100);
      expect(stages.includes('lock')).toBe(waiting);
      if (waiting) {
        acquire();
        await vi.waitFor(() => expect(requested).toHaveBeenCalled(), { interval: 1 });
      }
      expect(listDeviceRecords()[0]).toMatchObject({ status: 'syncing', pendingCount: 0 });
      releaseRequest();
      await syncing;
      expect(stages).toContain('snapshot');
      expect(listDeviceRecords()[0]).toMatchObject({ status: 'idle', pendingCount: 0 });
    } finally { vi.useRealTimers(); }
  });

});
