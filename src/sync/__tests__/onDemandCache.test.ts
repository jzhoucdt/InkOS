import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument, flushLibrary } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { clearOnDemandCache, evictOnDemandCacheLru, getOnDemandCacheStats, recordOnDemandCacheAccess,
  touchWorkspaceOnDemandCache } from '../onDemandCache';

const day = 86_400_000;
const now = 100 * day;

describe('on-demand workspace cache', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });
  afterEach(async () => {
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
  });

  async function cached(id: string, bytes: number, at: number, hash = id) {
    const doc = { ...newDocument('pdf', id, id), syncState: 'cloud-only' as const, sourceSha256: hash };
    await inkDb.documents.put(doc);
    await inkDb.blobs.put({ sha256: hash, blob: new Blob([new Uint8Array(bytes)]) });
    await recordOnDemandCacheAccess(id, hash, bytes, 'pdf', at);
    return doc;
  }

  it('evicts oldest access first until under the size cap, retaining a newly touched file', async () => {
    await cached('old', 6, now - day);
    await cached('new', 6, now);
    await cached('touched', 6, now - 2 * day);
    await touchWorkspaceOnDemandCache('touched', now + 1);
    const result = await evictOnDemandCacheLru({ maxBytes: 7, now });
    expect(result).toEqual({ evictedSha256s: ['old', 'new'], freedBytes: 12, remainingBytes: 6 });
    expect(await inkDb.blobs.get('touched')).toBeDefined();
  });

  it('expires files after 14 days while preserving a file exactly at the TTL boundary', async () => {
    await cached('expired', 7, now - 14 * day - 1);
    await cached('boundary', 9, now - 14 * day);
    expect((await evictOnDemandCacheLru({ now })).evictedSha256s).toEqual(['expired']);
    expect((await getOnDemandCacheStats()).totalBytes).toBe(9);
    expect((await inkDb.documents.get('expired'))?.onDemandCachedAt).toBeNull();
  });

  it('never evicts pinned workspaces or active workspace blobs', async () => {
    await cached('pinned', 10, 0);
    await inkDb.documents.update('pinned', { pinnedOffline: true, syncState: 'pinned-offline' });
    await cached('active', 10, 0);
    expect((await evictOnDemandCacheLru({ maxBytes: 0, now, activeWorkspaceId: 'active' })).evictedSha256s).toEqual([]);
    expect(await inkDb.blobs.count()).toBe(2);
    expect((await getOnDemandCacheStats()).itemCount).toBe(1);
  });

  it('protects shared hashes referenced by local-only documents and children of pinned workspaces', async () => {
    await cached('shared-cloud', 10, 0, 'shared');
    await inkDb.documents.put({ ...newDocument('pdf', 'local', 'local'), sourceSha256: 'shared', syncState: 'local-only' });
    await cached('cloud-child', 12, 0, 'child-hash');
    await inkDb.documents.put({ ...newDocument('board', 'pinned-root', 'pinned-root'), syncState: 'pinned-offline' });
    await inkDb.documents.put({ ...newDocument('pdf', 'child', 'child'), parentWorkspaceId: 'pinned-root',
      syncState: 'cloud-only', sourceSha256: 'child-hash' });
    expect((await clearOnDemandCache()).evictedSha256s).toEqual([]);
    expect(await inkDb.blobs.count()).toBe(2);
  });

  it('deletes heavy chunks and preserves vector strokes, notes and lightweight metadata', async () => {
    await cached('ink', 10, 0);
    const stroke = { id: 'stroke', targetId: 'pdf-page:ink:1', points: [{ x: 1, y: 2 }] };
    await inkDb.strokes.put(stroke as never);
    const note = { id: 'note', targetId: 'pdf-page:ink:1', text: 'keep this' };
    await inkDb.notes.put(note as never);
    await inkDb.blob_chunks.put({ sha256: 'ink', chunkIndex: 0, totalLength: 10,
      data: new Blob(['chunk']), cachedAt: 0, lastAccessedAt: 0 });
    await clearOnDemandCache();
    expect(await inkDb.blob_chunks.count()).toBe(0);
    expect(await inkDb.strokes.get('stroke')).toEqual(stroke);
    expect(await inkDb.notes.get('note')).toEqual(note);
    expect((await inkDb.documents.get('ink'))?.syncState).toBe('cloud-only');
  });

  it('clear removes only eligible cached items and tolerates concurrent registry writes', async () => {
    await Promise.all([cached('one', 8, now), cached('two', 9, now)]);
    await inkDb.documents.update('two', { pinnedOffline: true });
    const result = await clearOnDemandCache();
    expect(result.evictedSha256s).toEqual(['one']);
    expect(await inkDb.blobs.get('two')).toBeDefined();
    expect(await getOnDemandCacheStats()).toEqual({ totalBytes: 0, itemCount: 0, items: [] });
  });
});
