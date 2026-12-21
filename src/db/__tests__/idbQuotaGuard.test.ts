import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../inkDb';
import { isQuotaExceededError, useIdbQuotaNotice, withIdbQuotaRetry } from '../idbQuotaGuard';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';

const quota = () => new DOMException('Storage exhausted', 'QuotaExceededError');

describe('IndexedDB quota recovery', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    useIdbQuotaNotice.getState().dismiss();
    await inkDb.open();
  });
  afterEach(async () => { await inkDb.delete(); });

  it('recognizes DOM, Dexie, legacy and nested quota errors', () => {
    expect(isQuotaExceededError(quota())).toBe(true);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError({ inner: { cause: { name: 'QuotaExceededError' } } })).toBe(true);
    expect(isQuotaExceededError({ failures: [quota()] })).toBe(true);
    expect(isQuotaExceededError(new DOMException('Stopped', 'AbortError'))).toBe(false);
  });

  it('evicts the oldest chunks and thumbnails, preserves active and dirty sources, and retries once with a notice', async () => {
    const data = new Blob(['data']);
    await inkDb.blob_chunks.bulkPut(Array.from({ length: 38 }, (_, index) => ({
      sha256: 'background', chunkIndex: index, lastAccessedAt: index, cachedAt: index, data, totalLength: 100,
    })).reverse());
    await inkDb.blob_chunks.put({ sha256: 'active', chunkIndex: 0, lastAccessedAt: -1, cachedAt: 0, data, totalLength: 4 });
    await inkDb.thumbnails.bulkPut([
      { key: 'background', sha256: 'background', page: 1, dataUrl: '' },
      { key: 'active', sha256: 'active', page: 1, dataUrl: '' },
    ]);
    useInkStore.setState({ activeTabId: 'active-workspace' });
    await inkDb.documents.bulkPut([
      { ...newDocument('pdf', 'Active', 'active-workspace'), syncState: 'cloud-only', sourceSha256: 'active' },
      { ...newDocument('pdf', 'Unsynced', 'dirty-workspace'), sourceSha256: 'dirty' },
    ]);
    await inkDb.blobs.bulkPut(['active', 'background', 'dirty'].map((sha256) => ({ sha256, blob: data })));
    await inkDb.kv.put({ key: 'onDemandCacheRegistry', value: ['active', 'background', 'dirty'].map((sha256) => ({
      sha256, lastOpenedAt: 1, cachedAt: 0, workspaceIds: [], bytes: 4, kind: 'pdf',
    })) });
    const write = vi.fn(async () => {
      if (write.mock.calls.length === 1) throw { inner: quota() };
      await inkDb.kv.put({ key: 'saved-ink', value: 'write succeeds' });
      return 'saved';
    });
    const onNotice = vi.fn();
    await expect(withIdbQuotaRetry(write, { onNotice })).resolves.toBe('saved');
    expect(write).toHaveBeenCalledTimes(2);
    expect(await inkDb.blob_chunks.get(['background', 0])).toBeUndefined();
    expect(await inkDb.blob_chunks.get(['background', 37])).toBeDefined();
    expect(await inkDb.blob_chunks.get(['active', 0])).toBeDefined();
    expect(await inkDb.thumbnails.toCollection().primaryKeys()).toEqual(['active']);
    expect(await inkDb.blobs.toCollection().primaryKeys()).toEqual(['active', 'dirty']);
    expect(onNotice).toHaveBeenCalledOnce();
    expect(useIdbQuotaNotice.getState().message).toContain('已自动清理');
  });

  it('surfaces a full store after one retry and leaves unrelated errors alone', async () => {
    const outOfSpace = vi.fn(async () => { throw quota(); });
    await expect(withIdbQuotaRetry(outOfSpace)).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(outOfSpace).toHaveBeenCalledTimes(2);
    expect(useIdbQuotaNotice.getState().message).toContain('本地存储空间已满');
    const other = vi.fn(async () => { throw new Error('transaction failed'); });
    await expect(withIdbQuotaRetry(other)).rejects.toThrow('transaction failed');
    expect(other).toHaveBeenCalledOnce();
  });

  it('retries a normal ink persistence transaction without losing the queued note', async () => {
    const doc = newDocument('board', 'Notes', 'notebook');
    await inkDb.documents.put(doc);
    await inkDb.thumbnails.put({ key: 'preview', sha256: 'non-active', page: 1, dataUrl: '' });
    useInkStore.setState({ documents: [doc], activeTabId: doc.id, hydrated: true });
    const write = vi.spyOn(inkDb.notes, 'bulkPut').mockRejectedValueOnce(quota());
    try {
      expect(useInkStore.getState().addNote({
        id: 'note', targetId: 'board:notebook', layerId: 'main', content: 'Keep this note', collapsed: false,
        x: 0, y: 0, width: 140, height: 100, createdAt: 1, updatedAt: 1,
      })).toBe(true);
      await useInkStore.getState().flushPersistence();
      expect(write).toHaveBeenCalledTimes(2);
      expect(await inkDb.notes.get('note')).toMatchObject({ content: 'Keep this note' });
      expect(await inkDb.thumbnails.get('preview')).toBeUndefined();
    } finally { write.mockRestore(); }
  });
});
