import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument, flushLibrary } from '../library';
import { useInkStore } from '../useInkStore';
import { getTrashCountdown, purgeExpiredTrash, purgeTrashWorkspaces, TRASH_RETENTION_MS } from '../trashRetention';

describe('30-day trash retention', () => {
  beforeEach(async () => { useInkStore.setState(useInkStore.getInitialState(), true); await inkDb.open(); });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
  });

  it('rounds partial days up and marks the final three days urgent', () => {
    expect(getTrashCountdown(0, 2 * 86_400_000)).toEqual({ remainingDays: 28, expired: false, urgent: false, label: '28 天后自动永久清理' });
    expect(getTrashCountdown(0, TRASH_RETENTION_MS - 1)).toMatchObject({ remainingDays: 1, urgent: true });
    expect(getTrashCountdown(0, TRASH_RETENTION_MS)).toEqual({ remainingDays: 0, expired: true, urgent: true, label: '今日自动永久清理' });
  });

  it('purges expired roots and exclusive blobs while retaining recent trash and shared files', async () => {
    const old = { ...newDocument('pdf', 'old', 'old'), trashedAt: 1, sourceSha256: 'exclusive' };
    const recent = { ...newDocument('pdf', 'recent', 'recent'), trashedAt: TRASH_RETENTION_MS, sourceSha256: 'shared' };
    const child = { ...newDocument('pdf', 'child', 'child'), parentWorkspaceId: old.id, sourceSha256: 'shared' };
    await inkDb.documents.bulkPut([old, recent, child]);
    useInkStore.setState({ documents: [old, recent, child] });
    await inkDb.blobs.bulkPut(['exclusive', 'shared'].map((sha256) => ({ sha256, blob: new Blob(['data']) })));
    expect(await purgeExpiredTrash(undefined, TRASH_RETENTION_MS + 1)).toEqual(['old']);
    expect(await inkDb.documents.get('old')).toBeUndefined();
    expect(await inkDb.documents.get('recent')).toBeDefined();
    expect(await inkDb.blobs.get('exclusive')).toBeUndefined();
    expect(await inkDb.blobs.get('shared')).toBeDefined();
  });

  it('purges remotely before deleting local trash, and retains local data if the API fails', async () => {
    const doc = { ...newDocument('board', 'old', 'old'), trashedAt: 1 };
    await inkDb.documents.put(doc);
    useInkStore.setState({ documents: [doc] });
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', fetch);
    await expect(purgeExpiredTrash({ serverUrl: 'https://example.test' }, TRASH_RETENTION_MS + 1)).rejects.toThrow();
    expect(fetch.mock.calls[0][0]).toBe('https://example.test/api/trash/purge');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ workspace_ids: ['old'] });
    expect(await inkDb.documents.get('old')).toBeDefined();
  });

  it('deletes a local-only trashed workspace and its queued operations without a cloud request', async () => {
    const local = { ...newDocument('board', 'Local', 'local'), trashedAt: 5, syncState: 'local-only' as const };
    const child = { ...newDocument('pdf', 'Child', 'child'), parentWorkspaceId: local.id };
    await inkDb.documents.bulkPut([local, child]);
    useInkStore.setState({ documents: [local, child] });
    await inkDb.syncOps.put({ opId: 'old', action: 'put', collection: 'documents', entityId: child.id,
      documentId: child.id, timestamp: 1, value: child });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await purgeTrashWorkspaces([local.id], { serverUrl: 'https://example.test' });
    expect(fetch).not.toHaveBeenCalled();
    expect(await inkDb.documents.bulkGet([local.id, child.id])).toEqual([undefined, undefined]);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('purges local trash cleanly when the server responds 404', async () => {
    const remote = { ...newDocument('board', 'Missing on cloud', 'gone'), trashedAt: 5, syncState: 'synced' as const };
    await inkDb.documents.put(remote);
    useInkStore.setState({ documents: [remote] });
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    await expect(purgeTrashWorkspaces([remote.id], { serverUrl: 'https://example.test' })).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
    expect(await inkDb.documents.get(remote.id)).toBeUndefined();
    expect(await inkDb.syncOps.count()).toBe(0);
  });
});
