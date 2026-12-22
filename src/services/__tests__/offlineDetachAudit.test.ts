import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InkOSDB, inkDb } from '../../db/inkDb';
import { isAccountRecordVisible, prepareAccountCache } from '../../db/accountSessionGuard';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { createOfflineDetachSafetySnapshot, listLocalSafetySnapshots } from '../../sync/localSafetySnapshot';
import { createSyncOperation } from '../../sync/syncClient';
import { sha256Bytes } from '../../utils/folderDropImport';
import type { CanvasImage } from '../../types/ink';
import { auditOfflineDetachReadiness, executeSafeOfflineDetach, hydrateAllWorkspacesForOffline,
  type OfflineDetachDependencies, type OfflineDetachOptions } from '../offlineDetachAudit';

const config = { serverUrl: 'https://sync.example.test', authToken: 'session', accountId: 'own-account' };
const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);

describe('safe offline return', () => {
  let db: InkOSDB;
  let deps: OfflineDetachDependencies;
  let options: OfflineDetachOptions;
  let states: Map<string, string>;

  beforeEach(async () => {
    db = new InkOSDB(`offline-detach-${crypto.randomUUID()}`);
    await db.open();
    states = new Map();
    deps = {
      db,
      flush: vi.fn(async () => undefined),
      workspaceState: vi.fn(async (_config, id) => states.get(id) ?? 'ready'),
      hydrateWorkspace: vi.fn(async (_config, id, signal) => { signal?.throwIfAborted(); states.set(id, 'ready'); }),
      downloadBlob: vi.fn(async (_config, _hash, signal, progress) => {
        signal?.throwIfAborted();
        progress(4, 4);
        return new Blob(['file']);
      }),
      snapshot: vi.fn(async () => undefined),
      stopSync: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      refresh: vi.fn(async () => undefined),
    };
    options = { config, deps };
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network request'); }));
  });

  afterEach(async () => {
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
    vi.unstubAllGlobals();
    await db.delete();
  });

  it('audits payloads, unique source/image blobs, estimates, outbox and shared workspaces', async () => {
    const complete = { ...newDocument('board', 'Complete', 'complete'), ownerAccountId: config.accountId };
    const stub = { ...newDocument('board', 'Remote', 'stub'), syncState: 'cloud-only' as const };
    const missing = { ...newDocument('pdf', 'Missing', 'missing'), sourceSha256: hashA };
    const duplicate = { ...newDocument('pdf', 'Same source', 'duplicate'), sourceSha256: hashA };
    const child = { ...newDocument('pdf', 'Child', 'child'), parentWorkspaceId: 'missing', sourceSha256: hashB };
    await db.documents.bulkPut([complete, stub, missing, duplicate, child,
      { ...newDocument('board', 'Trashed', 'trashed'), trashedAt: 1 },
      { ...newDocument('board', 'Foreign', 'foreign'), ownerAccountId: 'different-account' },
      { ...newDocument('board', 'Shared', 'shared'), syncState: 'cloud-only' }]);
    await db.syncOps.put(createSyncOperation('documents', 'complete', 'complete', complete));
    await db.images.put({ id: 'image', targetId: 'board:complete', imageSha256: hashB } as unknown as CanvasImage);
    states.set('stub', 'required');
    const result = await auditOfflineDetachReadiness({ ...options,
      estimatedBlobBytes: { [hashA]: 100, [hashB]: 200 }, estimatedWorkspaceBytes: { stub: 50 },
      sharedWorkspaces: [{ workspace_id: 'shared', title: 'Shared', owner_user_id: 'friend', role: 'editor' },
        { workspace_id: 'absent-share', title: 'Other', role: 'viewer' }],
    });
    expect(result).toMatchObject({ localCompleteCount: 0, cloudOnlyCount: 4, missingBlobCount: 2,
      estimatedMissingBytes: 350, pendingUploadCount: 1, sharedWithMeCount: 2,
      remoteStubWorkspaceIds: ['stub'], remoteSharedWorkspaceIds: ['shared'] });
    expect(result.missingBlobs.find((item) => item.hash === hashA)?.workspaceIds.sort()).toEqual(['duplicate', 'missing']);
    expect(result.missingBlobs.find((item) => item.hash === hashB)?.workspaceIds.sort()).toEqual(['complete', 'missing']);
  });

  it('recognizes all local rows and present blobs without treating child documents as workspaces', async () => {
    await db.documents.bulkPut([newDocument('board', 'Canvas', 'canvas'),
      { ...newDocument('pdf', 'Child', 'child'), parentWorkspaceId: 'canvas', sourceSha256: hashA }]);
    await db.blobs.put({ sha256: hashA, blob: new Blob(['source']) });
    expect(await auditOfflineDetachReadiness(options)).toMatchObject({ localCompleteCount: 1,
      cloudOnlyCount: 0, missingBlobCount: 0, localCompleteWorkspaceIds: ['canvas'] });
  });

  it('marks a workspace complete when only its optional cover thumbnail is missing', async () => {
    await db.documents.put({ ...newDocument('board', 'Canvas', 'canvas'), coverBlobSha256: hashA });
    const audit = await auditOfflineDetachReadiness(options);
    expect(await hydrateAllWorkspacesForOffline(config, audit, options)).toMatchObject({ localCompleteCount: 1, cloudOnlyCount: 0,
      missingBlobCount: 0, missingBlobs: [], localCompleteWorkspaceIds: ['canvas'] });
    expect(deps.downloadBlob).not.toHaveBeenCalled();
  });

  it('treats a metadata-only workspace and absent referenced document as incomplete', async () => {
    const doc = newDocument('board', 'Metadata', 'metadata');
    await db.documents.put({ ...doc, workspace: { version: 1, isStudyWorkspace: true, layout: 'single',
      ratios: { 'split-2': [0.5, 0.5], 'split-3-t': { leftWidth: 0.5, leftTopHeight: 0.5 }, 'split-3-col': [0.3, 0.4, 0.3] },
      panes: [], focusedPaneId: '', focusedDocId: null,
      resources: [{ id: 'resource', kind: 'pdf', label: 'Source', docId: 'absent', createdAt: 1 }] } });
    expect(await auditOfflineDetachReadiness(options)).toMatchObject({ cloudOnlyCount: 1, remoteStubWorkspaceIds: ['metadata'] });
  });

  it('uses sourceBytes for attachment estimates and counts shared blobs once', async () => {
    const doc = newDocument('board', 'Files', 'files');
    await db.documents.put({ ...doc, workspace: { version: 1, isStudyWorkspace: true, layout: 'single',
      ratios: { 'split-2': [0.5, 0.5], 'split-3-t': { leftWidth: 0.5, leftTopHeight: 0.5 }, 'split-3-col': [0.3, 0.4, 0.3] },
      panes: [], focusedPaneId: '', focusedDocId: null,
      resources: [{ id: 'resource', kind: 'image', label: 'Image', blobId: hashA, sourceBytes: 512, createdAt: 1 }] } });
    expect(await auditOfflineDetachReadiness(options)).toMatchObject({ missingBlobCount: 1, estimatedMissingBytes: 512 });
  });

  it('downloads remote payloads and newly discovered attachments before checkpointing and detaching', async () => {
    await db.documents.put({ ...newDocument('pdf', 'Remote PDF', 'remote'), syncState: 'cloud-only' });
    states.set('remote', 'required');
    deps.hydrateWorkspace = vi.fn(async (_config, id) => {
      states.set(id, 'ready');
      await db.documents.update(id, { sourceSha256: hashA, syncState: 'synced' });
    });
    const progress = vi.fn();
    const result = await executeSafeOfflineDetach({ ...options, mode: 'download-all', onProgress: progress });
    expect(result).toMatchObject({ localCompleteCount: 1, cloudOnlyCount: 0, missingBlobCount: 0 });
    expect(deps.hydrateWorkspace).toHaveBeenCalledOnce();
    expect(deps.downloadBlob).toHaveBeenCalledOnce();
    expect((await db.blobs.get(hashA))?.blob.size).toBe(4);
    expect(deps.snapshot).toHaveBeenCalledOnce();
    expect(deps.detach).toHaveBeenCalledOnce();
    expect(vi.mocked(deps.snapshot).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.detach).mock.invocationCallOrder[0]);
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ completed: 2, total: 2, downloadedBytes: 4 }));
    expect(await db.documents.count()).toBe(1);
  });

  it('preserves the connection on a partial attachment network failure and supports retry', async () => {
    await db.documents.bulkPut([{ ...newDocument('pdf', 'First', 'first'), sourceSha256: hashA },
      { ...newDocument('pdf', 'Second', 'second'), sourceSha256: hashB }]);
    vi.mocked(deps.downloadBlob).mockResolvedValueOnce(new Blob(['first'])).mockRejectedValueOnce(new Error('Network unavailable'));
    await expect(executeSafeOfflineDetach({ ...options, mode: 'download-all' })).rejects.toThrow('下载未完成，请检查网络后重试。Network unavailable');
    expect(deps.detach).not.toHaveBeenCalled();
    expect(deps.snapshot).not.toHaveBeenCalled();
    expect(await db.documents.count()).toBe(2);
    expect(await db.blobs.get(hashA)).toBeDefined();
    await executeSafeOfflineDetach({ ...options, mode: 'download-all' });
    expect(deps.detach).toHaveBeenCalledOnce();
  });

  it('rejects incomplete payload verification even when the network pull resolves', async () => {
    await db.documents.put({ ...newDocument('board', 'Incomplete', 'incomplete'), syncState: 'cloud-only' });
    deps.hydrateWorkspace = vi.fn(async () => undefined);
    await expect(executeSafeOfflineDetach({ ...options, mode: 'download-all' })).rejects.toThrow('工作区内容尚未完整下载');
    expect(deps.detach).not.toHaveBeenCalled();
  });

  it('fails closed when metadata bootstrap is missing and the workspace pull resolves without payload proof', async () => {
    await db.documents.put({ ...newDocument('board', 'Metadata unavailable', 'missing-metadata'), syncState: 'cloud-only' });
    deps.workspaceState = vi.fn(async () => 'ready');
    deps.hydrateWorkspace = vi.fn(async () => false);
    await expect(executeSafeOfflineDetach({ ...options, mode: 'download-all' })).rejects.toThrow('工作区内容尚未完整下载');
    expect(deps.detach).not.toHaveBeenCalled();
    expect((await db.documents.get('missing-metadata'))?.syncState).toBe('cloud-only');
  });

  it('cancels a running payload pull through AbortSignal and keeps the account attached', async () => {
    await db.documents.put(newDocument('board', 'Remote', 'remote'));
    states.set('remote', 'required');
    const controller = new AbortController();
    deps.hydrateWorkspace = vi.fn(async (_config, _id, signal) => {
      controller.abort(new DOMException('Cancelled', 'AbortError'));
      signal?.throwIfAborted();
    });
    await expect(executeSafeOfflineDetach({ ...options, mode: 'download-all', signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(deps.detach).not.toHaveBeenCalled();
    expect(deps.snapshot).not.toHaveBeenCalled();
  });

  it('cancels a blob download without checkpointing or detaching', async () => {
    await db.documents.put({ ...newDocument('pdf', 'Remote', 'remote'), sourceSha256: hashA });
    const controller = new AbortController();
    deps.downloadBlob = vi.fn(async (_config, _hash, signal) => {
      controller.abort();
      signal?.throwIfAborted();
      return new Blob();
    });
    const audit = await auditOfflineDetachReadiness(options);
    await expect(hydrateAllWorkspacesForOffline(config, audit, { ...options, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(deps.detach).not.toHaveBeenCalled();
    expect(deps.snapshot).not.toHaveBeenCalled();
  });

  it('fails closed when the safety checkpoint cannot be saved', async () => {
    await db.documents.put(newDocument('board', 'Local', 'local'));
    deps.snapshot = vi.fn(async () => { throw new Error('Disk full'); });
    await expect(executeSafeOfflineDetach({ ...options, mode: 'download-all' })).rejects.toThrow('Disk full');
    expect(deps.detach).not.toHaveBeenCalled();
  });

  it('keeps complete workspaces and removes incomplete own and remote shared local cache records', async () => {
    await db.documents.bulkPut([newDocument('board', 'Complete', 'complete'),
      { ...newDocument('pdf', 'Missing', 'missing'), sourceSha256: hashA },
      { ...newDocument('board', 'Remote', 'stub'), syncState: 'cloud-only' },
      { ...newDocument('board', 'Shared', 'shared'), syncState: 'cloud-only' },
      { ...newDocument('board', 'Child', 'child'), parentWorkspaceId: 'stub' }]);
    await db.notes.bulkPut([{ id: 'keep-note', targetId: 'board:complete' }, { id: 'remove-note', targetId: 'board:child' }] as never[]);
    await executeSafeOfflineDetach({ ...options, mode: 'keep-local-only',
      sharedWorkspaces: [{ workspace_id: 'shared', title: 'Shared', role: 'viewer' }] });
    expect((await db.documents.toArray()).map((doc) => doc.id)).toEqual(['complete']);
    expect((await db.notes.toArray()).map((note) => note.id)).toEqual(['keep-note']);
    expect(deps.downloadBlob).not.toHaveBeenCalled();
    expect(deps.hydrateWorkspace).not.toHaveBeenCalled();
    expect(deps.detach).toHaveBeenCalledOnce();
    expect(deps.refresh).toHaveBeenCalledOnce();
  });

  it('rechecks completeness after stopping background sync before detaching', async () => {
    await db.documents.put(newDocument('board', 'Initially local', 'local'));
    deps.stopSync = vi.fn(async () => { await db.documents.update('local', { sourceSha256: hashA }); });
    await expect(executeSafeOfflineDetach({ ...options, mode: 'download-all' })).rejects.toThrow('本机内容仍未完整保存');
    expect(deps.detach).not.toHaveBeenCalled();
  });

  it('wipes every local content table and checkpoints on shared-device exit without downloading', async () => {
    await db.documents.put({ ...newDocument('pdf', 'Remote', 'remote'), sourceSha256: hashA });
    await db.folders.put({ id: 'folder', name: 'Folder', parentId: null, createdAt: 1, updatedAt: 1 });
    await db.blobs.put({ sha256: hashB, blob: new Blob(['private']) });
    await db.kv.bulkPut([{ key: 'settings', value: {} }, { key: 'local-safety-snapshots:record:private', value: {} }]);
    await executeSafeOfflineDetach({ ...options, mode: 'download-all', wipeLocalDevice: true });
    expect(await db.documents.count()).toBe(0);
    expect(await db.folders.count()).toBe(0);
    expect(await db.blobs.count()).toBe(0);
    expect(await db.kv.toArray()).toEqual([{ key: 'settings', value: {} }]);
    expect(deps.snapshot).not.toHaveBeenCalled();
    expect(deps.downloadBlob).not.toHaveBeenCalled();
    expect(deps.detach).toHaveBeenCalledOnce();
  });
});

describe('offline checkpoint and account unlock integration', () => {
  const request = vi.fn<typeof fetch>();
  beforeEach(async () => {
    request.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);
    await inkDb.open();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await inkDb.delete();
  });

  it('creates a fresh SHA-256 verified checkpoint for every offline return', async () => {
    await inkDb.documents.put(newDocument('board', 'First title', 'workspace'));
    const first = await createOfflineDetachSafetySnapshot(config);
    await inkDb.documents.update('workspace', { title: 'Updated title' });
    const second = await createOfflineDetachSafetySnapshot(config);
    expect(first?.id).not.toBe(second?.id);
    expect(first?.checksum).not.toBe(second?.checksum);
    expect(await listLocalSafetySnapshots()).toHaveLength(2);
  });

  it('detaches with real account guard, persists local ownership and leaves documents editable after reboot audit', async () => {
    const doc = { ...newDocument('board', 'Owned', 'owned'), ownerAccountId: config.accountId, syncState: 'synced' as const };
    await inkDb.documents.put(doc);
    await inkDb.folders.put({ id: 'owned-folder', name: 'Folder', parentId: null, createdAt: 1, updatedAt: 1,
      ownerAccountId: config.accountId });
    await inkDb.kv.put({ key: 'workspace-sync:scope', value: { remoteHydratedWorkspaces: { owned: 1 } } });
    await inkDb.kv.put({ key: 'workspace-sync-owner:scope', value: config.accountId });
    useInkStore.setState((state) => ({ workspaceSettings: { ...state.workspaceSettings, ...config,
      syncEnabled: true, syncMode: 'cloud' }, documents: [doc] }));
    await executeSafeOfflineDetach({ config, mode: 'keep-local-only', deps: {
      flush: async () => undefined, stopSync: async () => undefined, workspaceState: async () => 'ready', snapshot: async () => undefined,
    } });
    expect(useInkStore.getState().workspaceSettings).toMatchObject({ syncEnabled: false, authToken: '',
      syncMode: 'local', defaultSyncMode: 'local', accountId: undefined });
    expect(useInkStore.getState().documents.map((item) => item.id)).toContain('owned');
    expect(useInkStore.getState().libraryReady).toBe(true);
    const detached = await inkDb.documents.get('owned');
    expect(detached).toMatchObject({ syncState: 'local-only' });
    expect(detached?.ownerAccountId).toBeUndefined();
    expect(isAccountRecordVisible(detached!, {})).toBe(true);
    await prepareAccountCache({}, inkDb);
    expect(await inkDb.documents.get('owned')).toBeDefined();
    expect((await inkDb.folders.get('owned-folder'))?.ownerAccountId).toBeUndefined();
  });

  it('downloads a verified blob and detaches without server mutations beyond cookie logout', async () => {
    const blob = new Blob(['PDF source']);
    const hash = await sha256Bytes(await blob.arrayBuffer());
    const anonymousConfig = { serverUrl: 'https://sync.example.test' };
    const doc = { ...newDocument('pdf', 'Download source', 'downloaded'), sourceSha256: hash, syncState: 'synced' as const };
    await inkDb.documents.put(doc);
    useInkStore.setState((state) => ({ workspaceSettings: { ...state.workspaceSettings, ...anonymousConfig,
      authToken: '', accountId: undefined, syncEnabled: true, syncMode: 'self-hosted' }, documents: [doc] }));
    const logoutUrl = `${anonymousConfig.serverUrl}/api/id/logout`;
    request.mockImplementation(async (url) => {
      if (url === logoutUrl) return new Response(null, { status: 204 });
      return String(url).includes('/url?') ? new Response('{}', { status: 404 }) : new Response(blob);
    });
    await executeSafeOfflineDetach({ config: anonymousConfig, mode: 'download-all', deps: {
      flush: async () => undefined, stopSync: async () => undefined, workspaceState: async () => 'ready',
    } });
    expect((await inkDb.blobs.get(hash))?.blob.size).toBe(blob.size);
    expect(useInkStore.getState().documents[0]).toMatchObject({ id: 'downloaded', syncState: 'local-only' });
    expect(useInkStore.getState().libraryReady).toBe(true);
    expect(await listLocalSafetySnapshots()).toHaveLength(1);
    const mutations = request.mock.calls.filter(([, init]) => !['GET', 'HEAD'].includes(init?.method ?? 'GET'));
    expect(mutations).toEqual([[logoutUrl, expect.objectContaining({ method: 'POST', credentials: 'include' })]]);
    for (const [url] of request.mock.calls) expect(String(url)).not.toMatch(/purge|evict|tombstone|delete/);
  });

  it('broadcasts a device wipe and clears authenticated and local-only data through the real guard', async () => {
    const owned = { ...newDocument('board', 'Owned', 'owned'), ownerAccountId: config.accountId };
    const local = newDocument('board', 'Local', 'local');
    await inkDb.documents.bulkPut([owned, local]);
    useInkStore.setState((state) => ({ workspaceSettings: { ...state.workspaceSettings, ...config,
      syncEnabled: true, syncMode: 'cloud' }, documents: [owned, local] }));
    await executeSafeOfflineDetach({ config, mode: 'keep-local-only', wipeLocalDevice: true, deps: {
      flush: async () => undefined, stopSync: async () => undefined, workspaceState: async () => 'ready',
    } });
    expect(await inkDb.documents.count()).toBe(0);
    expect(useInkStore.getState().documents).toEqual([]);
    expect(useInkStore.getState().libraryReady).toBe(true);
    expect(useInkStore.getState().workspaceSettings).toMatchObject({ syncMode: 'local', authToken: '', syncEnabled: false });
    const logout = expect.objectContaining({ method: 'POST', credentials: 'include',
      headers: { Authorization: `Bearer ${config.authToken}` } });
    expect(request.mock.calls).toEqual([
      [`${config.serverUrl}/api/auth/logout`, logout],
      [`${config.serverUrl}/api/id/logout`, logout],
    ]);
  });
});
