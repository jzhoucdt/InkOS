import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { addBoard, flushLibrary, newDocument, updateDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { sha256Bytes } from '../../utils/folderDropImport';
import { createSyncOperation } from '../syncClient';
import { readLatestPendingSyncOps } from '../pendingSyncOps';
import { evictWorkspaceLocalBlobs, pinWorkspaceOffline, setWorkspaceLocalOnly } from '../workspaceCloudState';

const config = { serverUrl: 'https://example.test' };
describe('workspace cloud state data safety', () => {
  beforeEach(async () => { useInkStore.setState(useInkStore.getInitialState(), true); await inkDb.open(); });
  afterEach(async () => {
    vi.unstubAllGlobals(); await flushLibrary(); await useInkStore.getState().flushPersistence(); await inkDb.delete();
  });

  async function source(id: string, state: 'synced' | 'cloud-only' | 'local-only' = 'synced') {
    const blob = new Blob([new TextEncoder().encode('document source')]);
    const hash = await sha256Bytes(await blob.arrayBuffer());
    const doc = { ...newDocument('pdf', id, id), sourceSha256: hash, syncState: state };
    await inkDb.documents.put(doc); useInkStore.setState({ documents: [doc] });
    return { doc, blob, hash };
  }

  it('downloads and verifies a missing source before evicting the remote copy', async () => {
    const { doc, blob, hash } = await source('document', 'cloud-only');
    const fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/url?')) return new Response('{}', { status: 404 });
      if (url.endsWith(`/api/blobs/${hash}`)) return new Response(blob);
      expect(await inkDb.blobs.get(hash)).toBeDefined();
      return new Response('{}');
    });
    vi.stubGlobal('fetch', fetch);
    await inkDb.syncOps.put(createSyncOperation('notes', doc.id, 'note', { id: 'note' }));
    await setWorkspaceLocalOnly(doc.id, config);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `https://example.test/api/blobs/${hash}/url?ttl=1800&purpose=export`,
      `https://example.test/api/blobs/${hash}`, 'https://example.test/api/workspaces/document/evict-cloud',
    ]);
    expect((await inkDb.documents.get(doc.id))?.syncState).toBe('local-only');
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('aborts withdrawal on a checksum mismatch and preserves remote state', async () => {
    const { doc } = await source('document', 'cloud-only');
    const fetch = vi.fn().mockImplementation((url: string) => Promise.resolve(url.includes('/url?')
      ? new Response('{}', { status: 404 }) : new Response('corrupted')));
    vi.stubGlobal('fetch', fetch);
    await expect(setWorkspaceLocalOnly(doc.id, config)).rejects.toThrow('SHA-256');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await inkDb.documents.get(doc.id))?.syncState).toBe('cloud-only');
  });

  it('restores cloud state after failed withdrawal while preserving an edit made during the request', async () => {
    const { doc, blob, hash } = await source('document');
    await inkDb.blobs.put({ sha256: hash, blob });
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
      await inkDb.documents.update(doc.id, { title: 'edited while withdrawing' });
      return new Response('{}', { status: 500 });
    }));
    await expect(setWorkspaceLocalOnly(doc.id, config)).rejects.toThrow();
    expect(await inkDb.documents.get(doc.id)).toMatchObject({ syncState: 'synced', title: 'edited while withdrawing' });
  });

  it('evicts only uploaded heavy files while preserving strokes and protected shared hashes', async () => {
    const { doc, blob, hash } = await source('document');
    await inkDb.blobs.put({ sha256: hash, blob });
    await inkDb.documents.put({ ...newDocument('pdf', 'other', 'other'), syncState: 'local-only', sourceSha256: hash });
    const stroke = { id: 'ink', targetId: 'pdf-page:document:1' };
    await inkDb.strokes.put(stroke as never);
    await evictWorkspaceLocalBlobs(doc.id);
    expect(await inkDb.blobs.get(hash)).toBeDefined();
    expect(await inkDb.strokes.get('ink')).toEqual(stroke);
    expect((await inkDb.documents.get(doc.id))?.syncState).toBe('cloud-only');
    await expect(evictWorkspaceLocalBlobs('other')).rejects.toThrow('完整上传');
  });

  it('downloads and pins offline files', async () => {
    const { doc, blob, hash } = await source('document', 'cloud-only');
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => Promise.resolve(url.includes('/url?')
      ? new Response('{}', { status: 404 }) : new Response(blob))));
    await pinWorkspaceOffline(doc.id, config);
    expect((await inkDb.documents.get(doc.id))).toMatchObject({ pinnedOffline: true, syncState: 'pinned-offline' });
    expect(await inkDb.blobs.get(hash)).toBeDefined();
  });

  it('creates local-only workspaces under the local default and keeps them local after edits', async () => {
    useInkStore.getState().setWorkspaceSettings({ defaultSyncMode: 'local' });
    const doc = await addBoard('local board');
    await updateDocument(doc.id, { title: 'edited' });
    expect((await inkDb.documents.get(doc.id))?.syncState).toBe('local-only');
    expect((await readLatestPendingSyncOps()).filter((operation) => operation.documentId === doc.id)).toEqual([]);
  });

  it('filters previously queued content belonging to a local-only parent workspace', async () => {
    const root = { ...newDocument('board', 'local', 'local'), syncState: 'local-only' as const };
    const child = { ...newDocument('pdf', 'child', 'child'), parentWorkspaceId: root.id };
    await inkDb.documents.bulkPut([root, child]);
    await inkDb.syncOps.put(createSyncOperation('strokes', child.id, 'ink', { id: 'ink' }));
    expect(await readLatestPendingSyncOps()).toEqual([]);
  });
});
