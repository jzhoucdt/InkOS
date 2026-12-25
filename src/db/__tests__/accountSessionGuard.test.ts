import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../inkDb';
import { accountOwnerScope } from '../../sync/accountOwnerScope';
import { classifyAuthRevocation, filterAccountDocuments, filterAccountFolders, finishAccountLogin, getAccountGuardState,
  installAccountSessionGuard, isAccountRecordVisible, prepareAccountCache, restoreAccountSessionGuard, revokeAccountSession, signOutAccount } from '../accountSessionGuard';
import { initializeLibrary, newDocument, openTab, refreshLibrary } from '../../store/library';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { createSyncClient, createSyncOperation, subscribeAuthenticatedSyncError, SyncHttpError } from '../../sync/syncClient';
import { countPendingAccountSyncOps, readAccountSyncOperations } from '../../sync/workspaceSync';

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
    const expectedOwner = accountOwnerScope(sessionA.serverUrl, sessionA.accountId);
    expect(await inkDb.documents.get(document.id)).toMatchObject({ ownerAccountId: expectedOwner });
    expect(await inkDb.folders.get('private-folder')).toMatchObject({ ownerAccountId: expectedOwner });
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

  describe('authenticated cursor refresh', () => {
    const accountProfile = { name: 'Test User', username: 'test-user', avatarUrl: `${serverUrl}/avatar` };
    const session = { ...sessionA, accountId: '11111111-2222-4333-8444-555555555555', refreshToken: 'refresh-a', accountProfile };
    const cursorUrl = `${serverUrl}/api/sync/cursor-window`;
    const refreshUrl = `${serverUrl}/api/id/refresh`;
    const cursor = { oldestRetainedCursor: 1, headCursor: 9 };
    const initialGet = ['GET', cursorUrl, `Bearer ${session.authToken}`];
    const refreshPost = ['POST', refreshUrl, null];
    const refresh = vi.fn<() => Promise<Response>>();
    const rawFetch = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input) === refreshUrl) return refresh();
      if (String(input) === cursorUrl && new Headers(init?.headers).get('Authorization') === 'Bearer rotated-a') {
        return Response.json(cursor);
      }
      return Response.json({}, { status: 401 });
    });
    let cleanup: () => void;

    function requests() {
      return rawFetch.mock.calls.map(([input, init]) => [init?.method, String(input), new Headers(init?.headers).get('Authorization')]);
    }

    beforeEach(() => {
      useInkStore.setState({ workspaceSettings: session, hydrated: true });
      refresh.mockReset().mockResolvedValue(Response.json({}, { status: 401 }));
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('fetch', rawFetch.mockClear());
      const uninstall = installAccountSessionGuard();
      const unsubscribe = subscribeAuthenticatedSyncError((error, config) => { revokeAccountSession(error, config); });
      cleanup = () => { unsubscribe(); uninstall(); };
    });

    afterEach(async () => {
      cleanup();
      await restoreAccountSessionGuard();
    });

    it('rotates both tokens for a UUID account and retries with a live signal without losing the profile', async () => {
      refresh.mockResolvedValueOnce(Response.json({ access_token: 'rotated-a', refresh_token: 'rotated-refresh-a' }));
      await expect(createSyncClient(session).cursorWindow()).resolves.toEqual(cursor);
      expect(requests()).toEqual([initialGet, refreshPost, ['GET', cursorUrl, 'Bearer rotated-a']]);
      const [initial, post, retry] = rawFetch.mock.calls;
      expect(JSON.parse(String(post[1]?.body))).toEqual({ refresh_token: session.refreshToken });
      expect(initial[1]?.signal?.aborted).toBe(false);
      expect(retry[1]?.signal?.aborted).toBe(false);
      expect(useInkStore.getState().workspaceSettings).toMatchObject({
        accountId: session.accountId, authToken: 'rotated-a', refreshToken: 'rotated-refresh-a', accountProfile,
      });
      expect(getAccountGuardState()).toBe('ready');
    });

    it('shares one refresh across blob HEAD, URL and presign requests', async () => {
      rawFetch.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === refreshUrl) return refresh();
        if (new Headers(init?.headers).get('Authorization') !== 'Bearer rotated-a') {
          return Response.json({}, { status: 401 });
        }
        if (url.endsWith('/api/blobs/hash') && init?.method === 'HEAD') {
          return new Response(null, { status: 200, headers: { 'Content-Length': '4', 'Accept-Ranges': 'bytes' } });
        }
        if (url.endsWith('/api/blobs/hash/url?ttl=1800&purpose=export')) {
          return Response.json({ direct: true, url: 'https://cdn.example.test/hash', expires_at: Math.ceil(Date.now() / 1000) + 600,
            supports_range: true, size: 4 });
        }
        if (url.endsWith('/api/blobs/hash/presign-upload')) return Response.json({ already_exists: true });
        return Response.json({}, { status: 404 });
      });
      refresh.mockResolvedValueOnce(Response.json({ access_token: 'rotated-a', refresh_token: 'rotated-refresh-a' }));
      const client = createSyncClient(session);
      const [head, url, plan] = await Promise.all([
        client.headBlob('hash'), client.getBlobUrl('hash', 'export'),
        client.presignBlobUpload('hash', { size: 4, content_type: 'application/pdf', multipart_threshold: 1 }),
      ]);
      expect(head).toMatchObject({ exists: true, contentLength: 4, acceptRanges: true });
      expect(url?.size).toBe(4);
      expect(plan).toEqual({ already_exists: true });
      expect(refresh).toHaveBeenCalledOnce();
      expect(rawFetch.mock.calls.filter(([input]) => String(input) === refreshUrl)).toHaveLength(1);
      expect(rawFetch.mock.calls.filter(([input, init]) => String(input).includes('/api/blobs/') &&
        new Headers(init?.headers).get('Authorization') === 'Bearer rotated-a')).toHaveLength(3);
    });

    it('retries an in-flight blob 401 with the already-rotated token without re-refreshing', async () => {
      let releaseSlowBlob401!: () => void;
      const slowBlob401 = new Promise<void>((resolve) => { releaseSlowBlob401 = resolve; });
      rawFetch.mockImplementation(async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get('Authorization');
        if (url === refreshUrl) return refresh();
        if (url.endsWith('/api/blobs/slow-hash') && init?.method === 'HEAD' && auth !== 'Bearer rotated-a') {
          await slowBlob401;
          return Response.json({}, { status: 401 });
        }
        if (auth !== 'Bearer rotated-a') return Response.json({}, { status: 401 });
        if (url.endsWith('/api/blobs/slow-hash') && init?.method === 'HEAD') {
          return new Response(null, { status: 200, headers: { 'Content-Length': '8', 'Accept-Ranges': 'bytes' } });
        }
        return Response.json({ ok: true });
      });
      refresh.mockResolvedValueOnce(Response.json({ access_token: 'rotated-a', refresh_token: 'rotated-refresh-a' }));
      const client = createSyncClient(session);
      const slowHead = client.headBlob('slow-hash');
      await fetch(`${session.serverUrl}/api/sync/pull`, { headers: { Authorization: `Bearer ${session.authToken}` } });
      expect(useInkStore.getState().workspaceSettings.authToken).toBe('rotated-a');
      releaseSlowBlob401();
      await expect(slowHead).resolves.toMatchObject({ exists: true, contentLength: 8, acceptRanges: true });
      expect(refresh).toHaveBeenCalledOnce();
      expect(getAccountGuardState()).toBe('ready');
    });

    it.each(['HTTP 500', 'network error'])('shares a deferred refresh on %s without retrying or revoking either request', async (failure) => {
      let started!: () => void;
      let release!: () => void;
      const refreshing = new Promise<void>((resolve) => { started = resolve; });
      const deferred = new Promise<void>((resolve) => { release = resolve; });
      refresh.mockImplementation(async () => {
        started();
        await deferred;
        if (failure === 'network error') throw new TypeError('Failed to fetch');
        return Response.json({}, { status: 500 });
      });
      const client = createSyncClient(session);
      const pending = Promise.allSettled([client.cursorWindow(), client.cursorWindow()]);
      await Promise.race([refreshing, pending]);
      release();
      const results = await pending;
      expect(requests()).toEqual([initialGet, initialGet, refreshPost]);
      for (const result of results) {
        expect(result).toMatchObject({ status: 'rejected', reason: expect.any(SyncHttpError) });
        expect(result).toMatchObject({ reason: { status: 401 } });
      }
      expect(getAccountGuardState()).toBe('ready');
      expect(useInkStore.getState().workspaceSettings).toMatchObject({
        authToken: session.authToken, refreshToken: session.refreshToken, accountProfile,
      });
    });

    it('revokes the UUID session when refresh returns 401', async () => {
      await expect(createSyncClient(session).cursorWindow()).rejects.toMatchObject({ status: 401 });
      expect(requests()).toEqual([initialGet, refreshPost]);
      expect(getAccountGuardState()).toBe('revoked');
    });

    it('revokes a legacy PAT or self-hosted password session on 401 without refreshing', async () => {
      useInkStore.setState({ workspaceSettings: sessionA });
      await expect(createSyncClient(sessionA).cursorWindow()).rejects.toMatchObject({ status: 401 });
      expect(requests()).toEqual([initialGet]);
      expect(getAccountGuardState()).toBe('revoked');
    });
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

  it('strictly isolates the same accountId across different server origins and preserves bare legacy owners', async () => {
    const cloudSession = { ...defaultWorkspaceSettings, authToken: 'tok-cloud', accountId: 'same-id', serverUrl: 'https://cloud.a.test' };
    const selfSession = { ...defaultWorkspaceSettings, authToken: 'tok-self', accountId: 'same-id', serverUrl: 'https://self.b.test' };
    const cloudOwner = accountOwnerScope(cloudSession.serverUrl, cloudSession.accountId)!;
    const selfOwner = accountOwnerScope(selfSession.serverUrl, selfSession.accountId)!;
    const cloudDoc = { ...newDocument('board', 'Cloud doc', 'cloud-doc'), syncState: 'synced' as const, ownerAccountId: cloudOwner };
    const selfDoc = { ...newDocument('board', 'Self doc', 'self-doc'), syncState: 'synced' as const, ownerAccountId: selfOwner };
    const legacyDoc = { ...newDocument('board', 'Legacy doc', 'legacy-doc'), syncState: 'synced' as const, ownerAccountId: 'same-id' };
    const cloudFolder = { id: 'f-cloud', name: 'Cloud', parentId: null, createdAt: 1, updatedAt: 1, ownerAccountId: cloudOwner };
    const selfFolder = { id: 'f-self', name: 'Self', parentId: null, createdAt: 1, updatedAt: 1, ownerAccountId: selfOwner };
    const legacyFolder = { id: 'f-legacy', name: 'Legacy', parentId: null, createdAt: 1, updatedAt: 1, ownerAccountId: 'same-id' };

    expect(isAccountRecordVisible(cloudDoc, cloudSession)).toBe(true);
    expect(isAccountRecordVisible(selfDoc, cloudSession)).toBe(false);
    expect(isAccountRecordVisible(cloudDoc, selfSession)).toBe(false);
    expect(isAccountRecordVisible(legacyDoc, cloudSession)).toBe(true);
    expect(isAccountRecordVisible(legacyDoc, selfSession)).toBe(true);

    expect(filterAccountDocuments([cloudDoc, selfDoc, legacyDoc], cloudSession).map(({ id }) => id))
      .toEqual(['cloud-doc', 'legacy-doc']);
    expect(filterAccountDocuments([cloudDoc, selfDoc, legacyDoc], selfSession).map(({ id }) => id))
      .toEqual(['self-doc', 'legacy-doc']);
    expect(filterAccountFolders([cloudFolder, selfFolder, legacyFolder], cloudSession).map(({ id }) => id))
      .toEqual(['f-cloud', 'f-legacy']);

    await inkDb.documents.bulkPut([cloudDoc, selfDoc, legacyDoc]);
    await inkDb.syncOps.bulkPut([
      { ...createSyncOperation('documents', cloudDoc.id, cloudDoc.id, cloudDoc, 1), ownerAccountId: cloudOwner },
      { ...createSyncOperation('documents', selfDoc.id, selfDoc.id, selfDoc, 2), ownerAccountId: selfOwner },
      { ...createSyncOperation('documents', legacyDoc.id, legacyDoc.id, legacyDoc, 3), ownerAccountId: 'same-id' },
    ]);
    expect((await readAccountSyncOperations(cloudSession)).map(({ documentId }) => documentId).sort())
      .toEqual(['cloud-doc', 'legacy-doc']);
    expect((await readAccountSyncOperations(selfSession)).map(({ documentId }) => documentId).sort())
      .toEqual(['legacy-doc', 'self-doc']);
  });
});
