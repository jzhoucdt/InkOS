import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../inkDb';
import { classifyAuthRevocation, finishAccountLogin, getAccountGuardState, prepareAccountCache,
  restoreAccountSessionGuard, revokeAccountSession, signOutAccount } from '../accountSessionGuard';
import { initializeLibrary, newDocument, openTab, refreshLibrary } from '../../store/library';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { createSyncClient, createSyncOperation, subscribeAuthenticatedSyncError } from '../../sync/syncClient';
import { countPendingAccountSyncOps } from '../../sync/workspaceSync';

const serverUrl = 'https://sync.example.test';
const sessionA = { ...defaultWorkspaceSettings, authToken: 'test-a', accountId: 'account-a', serverUrl };
const sessionB = { ...defaultWorkspaceSettings, authToken: 'test-b', accountId: 'account-b', serverUrl };
const target = 'board:private' as const;
const note = { id: 'private-note', targetId: target, content: 'Private notebook' };
const source = 'a'.repeat(64);

async function seed(ownerAccountId?: string) {
  const document = { ...newDocument('board', 'Private canvas', 'private'), sourceSha256: source,
    syncState: 'synced' as const, folderId: 'private-folder', ownerAccountId };
  await Promise.all([
    inkDb.documents.bulkPut([document, { ...newDocument('board', 'Device canvas', 'device'), syncState: 'local-only', ownerAccountId: undefined }]),
    inkDb.folders.put({ id: 'private-folder', name: 'Private folder', parentId: null, createdAt: 1, updatedAt: 2, ownerAccountId }),
    inkDb.notes.put(note as never),
    inkDb.syncOps.put(createSyncOperation('notes', document.id, note.id, note)),
    inkDb.blobs.put({ sha256: source, blob: new Blob(['private PDF']) }),
    inkDb.blob_chunks.put({ sha256: source, chunkIndex: 0, cachedAt: 1, lastAccessedAt: 1, totalLength: 4, data: new Blob(['page']) }),
    inkDb.thumbnails.put({ key: 'preview-1', sha256: source, page: 1, dataUrl: 'data:image/png;base64,AAAA' }),
    inkDb.workspaceSnapshots.put({ id: 'snapshot', workspaceId: document.id, createdAt: 1, kind: 'manual', label: 'Private',
      storageSource: 'cloud', cloudOnly: true }),
    inkDb.kv.bulkPut([
      { key: 'workspace-sync:scope-a', value: { cursor: 9, remoteHydratedWorkspaces: { [document.id]: 9 } } },
      { key: 'workspace-sync-owner:scope-a', value: sessionA.accountId },
      { key: 'workspace-snapshot-meta:v1:snapshot', value: { workspaceId: document.id, label: 'Private' } },
    ]),
  ]);
  return document;
}

describe('account session guard', () => {
  const local = new Map<string, string>();
  const cacheDelete = vi.fn(async () => true);
  beforeEach(async () => {
    local.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => local.set(key, value),
      removeItem: (key: string) => local.delete(key),
    });
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('caches', { keys: async () => ['inkos-private-cache'], delete: cacheDelete });
    cacheDelete.mockClear();
    finishAccountLogin();
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.unstubAllGlobals();
  });

  it('keeps A locked when logged out and when B signs in, then reuses A’s cached annotations', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    const document = await seed();
    await initializeLibrary();
    expect(await inkDb.documents.get(document.id)).toMatchObject({ ownerAccountId: sessionA.accountId });
    expect(await inkDb.folders.get('private-folder')).toMatchObject({ ownerAccountId: sessionA.accountId });
    openTab(document.id);
    await useInkStore.getState().hydrateWorkspace(document.id);
    expect(useInkStore.getState().notesByTarget[target]).toHaveLength(1);

    await signOutAccount('keep-locked');
    expect(useInkStore.getState()).toMatchObject({ activeTabId: null, notesByTarget: {}, openTabIds: [] });
    expect((await inkDb.blobs.get(source))?.blob).toBeDefined();
    await initializeLibrary();
    openTab(document.id);
    await useInkStore.getState().hydrateWorkspace(document.id);
    expect(useInkStore.getState().documents.map(({ id }) => id)).toEqual(['device']);
    expect(useInkStore.getState().folders).toEqual([]);
    expect(useInkStore.getState().notesByTarget).toEqual({});

    useInkStore.setState({ workspaceSettings: sessionB });
    await prepareAccountCache(sessionB);
    await refreshLibrary();
    expect(useInkStore.getState().documents.map(({ id }) => id)).toEqual(['device']);
    expect(await countPendingAccountSyncOps(sessionB)).toBe(0);

    useInkStore.setState({ workspaceSettings: sessionA });
    await prepareAccountCache(sessionA);
    await refreshLibrary();
    openTab(document.id);
    await useInkStore.getState().hydrateWorkspace(document.id);
    expect(useInkStore.getState().notesByTarget[target]?.[0]).toMatchObject(note);
    expect(await countPendingAccountSyncOps(sessionA)).toBe(1);
  });

  it('purges abandoned legacy account rows before a tokenless library can display them', async () => {
    await seed();
    useInkStore.setState({ hydrated: true });
    await initializeLibrary();
    expect(useInkStore.getState().documents.map(({ id }) => id)).toEqual(['device']);
    expect(await inkDb.notes.count()).toBe(0);
    expect(await inkDb.blobs.count()).toBe(0);
    expect(await inkDb.folders.count()).toBe(0);
  });

  it('wipes cached sources, snapshots, metadata and queued operations and preserves device workspaces', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    await seed(sessionA.accountId);
    await initializeLibrary();
    await signOutAccount('wipe');
    expect(await inkDb.documents.toCollection().primaryKeys()).toEqual(['device']);
    for (const table of [inkDb.folders, inkDb.notes, inkDb.blobs, inkDb.blob_chunks, inkDb.thumbnails,
      inkDb.syncOps, inkDb.workspaceSnapshots]) expect(await table.count()).toBe(0);
    expect(await inkDb.kv.get('workspace-sync:scope-a')).toBeUndefined();
    expect(await inkDb.kv.get('workspace-snapshot-meta:v1:snapshot')).toBeUndefined();
    expect(cacheDelete).toHaveBeenCalledWith('inkos-private-cache');
    expect(useInkStore.getState().documents).toEqual([]);
    expect(useInkStore.getState().workspaceSettings.authToken).toBe('');
  });

  it('keeps editing on a transient error and immediately locks on an authenticated 401', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    await seed(sessionA.accountId);
    await initializeLibrary();
    openTab('private');
    const unsubscribe = subscribeAuthenticatedSyncError((error, config) => { revokeAccountSession(error, config); });
    const fetch = vi.fn(async () => Response.json({}, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(createSyncClient(sessionA).getMe()).rejects.toMatchObject({ status: 503 });
      expect(useInkStore.getState().activeTabId).toBe('private');
      expect(await inkDb.notes.count()).toBe(1);
      fetch.mockImplementation(async () => Response.json({}, { status: 401 }));
      await expect(createSyncClient(sessionA).getMe()).rejects.toMatchObject({ status: 401 });
      expect(getAccountGuardState()).toBe('revoked');
      expect(useInkStore.getState()).toMatchObject({ documents: [], activeTabId: null, notesByTarget: {} });
      await restoreAccountSessionGuard();
      expect(await inkDb.blobs.count()).toBe(0);
      expect(await inkDb.notes.count()).toBe(0);
    } finally { unsubscribe(); }
  });

  it('classifies account revocation separately from cloud access restrictions', () => {
    for (const problem of [401, 4401, { status: 403, detail: 'ACCOUNT_BANNED' },
      { status: 403, detail: 'ACCOUNT_SUSPENDED' }, { status: 403, code: 'USER_BANNED' },
      { status: 403, code: 'SESSION_REVOKED' }]) {
      expect(classifyAuthRevocation(problem)).toBe(true);
    }
    for (const problem of [402, 403, 426, 4402, 4403, 4426, 429, 502, 503, 504,
      { status: 403, code: 'ENTITLEMENT_DISABLED' }, { status: 403, detail: 'forbidden' },
      { status: 402 }, { status: 426 }, new DOMException('Aborted', 'AbortError'), new TypeError('Offline')]) {
      expect(classifyAuthRevocation(problem)).toBe(false);
    }
    expect(revokeAccountSession(401, {})).toBe(false);
  });

  it('never wipes IndexedDB for entitlement, payment, forbidden, or upgrade restrictions', async () => {
    useInkStore.setState({ workspaceSettings: sessionA, hydrated: true });
    const document = await seed(sessionA.accountId);
    const restrictions = [4403, 4402, 4426, 403, { status: 403, code: 'ENTITLEMENT_DISABLED' },
      { status: 402 }, { status: 426 }];
    for (const restriction of restrictions) {
      expect(revokeAccountSession(restriction, sessionA)).toBe(false);
    }
    expect(getAccountGuardState()).toBe('ready');
    expect(await inkDb.documents.get(document.id)).toBeDefined();
    expect(await inkDb.blobs.get(source)).toBeDefined();
    expect(await inkDb.blob_chunks.count()).toBe(1);
    expect(await inkDb.thumbnails.count()).toBe(1);
    expect(await inkDb.notes.count()).toBe(1);
  });
});
