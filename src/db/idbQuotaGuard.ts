import { create } from 'zustand';
import type { InkDocument } from '../types/ink';
import { inkDb } from './inkDb';

export interface QuotaCacheRegistryItem {
  sha256: string;
  lastOpenedAt: number;
  cachedAt: number;
  workspaceIds: string[];
  bytes: number;
  kind?: string;
}

export interface IdbQuotaGuardDeps {
  getActiveTabId: () => string | null;
  documentBlobHashes: (doc: InkDocument) => string[];
  localDocumentBlobHashes: (doc: InkDocument) => string[];
  onDemandCacheRegistryKey: string;
  pdfCacheBytesKey: string;
}

const quotaGuardDeps: IdbQuotaGuardDeps = {
  getActiveTabId: () => null,
  documentBlobHashes: () => [],
  localDocumentBlobHashes: () => [],
  onDemandCacheRegistryKey: 'onDemandCacheRegistry',
  pdfCacheBytesKey: 'pdf-chunk-cache-bytes',
};

export function registerIdbQuotaGuardDeps(deps: Partial<IdbQuotaGuardDeps>): void {
  Object.assign(quotaGuardDeps, deps);
}

const recovered = '本地存储空间不足，已自动清理部分按需缓存以保护笔记';
const exhausted = '本地存储空间已满，请清理浏览器缓存后重试';

export const useIdbQuotaNotice = create<{ message: string; dismiss(): void }>((set) => ({
  message: '',
  dismiss: () => set({ message: '' }),
}));

export function isQuotaExceededError(error: unknown): boolean {
  const pending = [error];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    const value = item as { name?: string; code?: number; inner?: unknown; cause?: unknown; failures?: unknown[] };
    if (value.name === 'QuotaExceededError' || value.code === 22) return true;
    pending.push(value.inner, value.cause, ...(Array.isArray(value.failures) ? value.failures : []));
  }
  return false;
}

async function evictQuotaCaches(db: typeof inkDb) {
  const active = quotaGuardDeps.getActiveTabId();
  const { documentBlobHashes, localDocumentBlobHashes, onDemandCacheRegistryKey, pdfCacheBytesKey } = quotaGuardDeps;
  await db.transaction('rw', [db.blob_chunks, db.thumbnails, db.blobs, db.documents, db.syncOps, db.kv], async () => {
    const [documents, dirtyIds, cacheRegistry] = await Promise.all([
      db.documents.toArray(), db.syncOps.orderBy('documentId').uniqueKeys(), db.kv.get(onDemandCacheRegistryKey),
    ]);
    const dirty = new Set(dirtyIds);
    const protectedRoots = new Set(documents.filter((doc) => doc.id === active || doc.pinnedOffline ||
      doc.syncState !== 'cloud-only' || dirty.has(doc.id)).map((doc) => doc.parentWorkspaceId ?? doc.id));
    const activeHashes = new Set(documents.filter((doc) => active && (doc.parentWorkspaceId ?? doc.id) === active).flatMap(documentBlobHashes));
    const protectedHashes = new Set(documents.flatMap((doc) => protectedRoots.has(doc.parentWorkspaceId ?? doc.id)
      ? documentBlobHashes(doc) : localDocumentBlobHashes(doc)));
    const chunks = await db.blob_chunks.orderBy('lastAccessedAt').filter(({ sha256 }) => !activeHashes.has(sha256)).limit(32).primaryKeys();
    if (chunks.length) {
      await db.blob_chunks.bulkDelete(chunks);
      await db.kv.delete(pdfCacheBytesKey);
    }
    const thumbnails = await db.thumbnails.filter(({ sha256 }) => !activeHashes.has(sha256)).limit(32).primaryKeys();
    await db.thumbnails.bulkDelete(thumbnails);

    // Only the on-demand registry identifies replaceable source blobs. Local or dirty sources can be unique.
    const items = Array.isArray(cacheRegistry?.value) ? cacheRegistry.value as QuotaCacheRegistryItem[] : [];
    const oldest = items.filter(({ sha256 }) => !protectedHashes.has(sha256))
      .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt).slice(0, 8);
    if (oldest.length) {
      const hashes = new Set(oldest.map(({ sha256 }) => sha256));
      await db.blobs.bulkDelete([...hashes]);
      await db.kv.put({ key: onDemandCacheRegistryKey, value: items.filter(({ sha256 }) => !hashes.has(sha256)) });
    }
  });
}

export async function withIdbQuotaRetry<T>(operation: () => Promise<T>,
  { onNotice }: { onNotice?: (message: string) => void } = {}): Promise<T> {
  const db = inkDb;
  const notice = (message: string) => {
    useIdbQuotaNotice.setState({ message });
    onNotice?.(message);
  };
  try {
    return await operation();
  } catch (error) {
    if (!isQuotaExceededError(error)) throw error;
    try { await evictQuotaCaches(db); } catch { /* A retry can still succeed after a concurrent cache eviction. */ }
    try {
      const result = await operation();
      notice(recovered);
      return result;
    } catch (retryError) {
      if (isQuotaExceededError(retryError)) notice(exhausted);
      throw retryError;
    }
  }
}
