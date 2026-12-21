import { inkDb } from '../db/inkDb';
import { getSyncStoreAdapter } from './syncStoreAdapter';
import { documentBlobHashes, localDocumentBlobHashes } from './workspaceBlobReferences';
import { PDF_CACHE_BYTES_KEY } from './pdfChunkCache';

export const DEFAULT_ON_DEMAND_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_ON_DEMAND_CACHE_TTL_DAYS = 14;
export const ON_DEMAND_CACHE_REGISTRY_KEY = 'onDemandCacheRegistry';

export interface OnDemandCacheItem {
  sha256: string;
  workspaceIds: string[];
  bytes: number;
  kind: 'pdf' | 'video' | 'blob';
  lastOpenedAt: number;
  cachedAt: number;
}

async function registry(): Promise<OnDemandCacheItem[]> {
  const value = (await inkDb.kv.get(ON_DEMAND_CACHE_REGISTRY_KEY))?.value;
  return Array.isArray(value) ? value as OnDemandCacheItem[] : [];
}

function save(items: OnDemandCacheItem[]) {
  return inkDb.kv.put({ key: ON_DEMAND_CACHE_REGISTRY_KEY, value: items });
}

export async function recordOnDemandCacheAccess(workspaceId: string, sha256: string, bytes: number,
  kind: OnDemandCacheItem['kind'], now = Date.now()): Promise<void> {
  await inkDb.transaction('rw', [inkDb.kv, inkDb.documents], async () => {
    const doc = await inkDb.documents.get(workspaceId);
    if (!doc || doc.syncState !== 'cloud-only' || doc.pinnedOffline) return;
    const items = await registry();
    const item = items.find((entry) => entry.sha256 === sha256);
    if (item) {
      item.workspaceIds = [...new Set([...item.workspaceIds, workspaceId])];
      item.bytes = bytes;
      item.lastOpenedAt = now;
    } else items.push({ sha256, workspaceIds: [workspaceId], bytes, kind, lastOpenedAt: now, cachedAt: now });
    await save(items);
    await inkDb.documents.update(workspaceId, { onDemandCachedAt: now });
  });
}

export async function touchWorkspaceOnDemandCache(workspaceId: string, now = Date.now()): Promise<void> {
  await inkDb.transaction('rw', inkDb.kv, async () => {
    const items = await registry();
    for (const item of items) if (item.workspaceIds.includes(workspaceId)) item.lastOpenedAt = now;
    await save(items);
  });
}

export async function removeWorkspaceOnDemandCache(workspaceId: string): Promise<void> {
  await inkDb.transaction('rw', inkDb.kv, async () => {
    const items = (await registry()).map((item) => ({ ...item,
      workspaceIds: item.workspaceIds.filter((id) => id !== workspaceId) })).filter((item) => item.workspaceIds.length);
    await save(items);
  });
}

async function protectedHashes(activeWorkspaceId?: string): Promise<Set<string>> {
  const documents = await inkDb.documents.toArray();
  const protectedIds = new Set(documents.filter((doc) => doc.pinnedOffline ||
    ['local-only', 'pinned-offline', 'synced', 'unsynced', 'syncing', 'error'].includes(doc.syncState) ||
    doc.id === activeWorkspaceId).map((doc) => doc.id));
  for (const doc of documents) {
    if (doc.parentWorkspaceId && protectedIds.has(doc.parentWorkspaceId)) protectedIds.add(doc.id);
    if (protectedIds.has(doc.id)) for (const resource of doc.workspace?.resources ?? []) if (resource.docId) protectedIds.add(resource.docId);
  }
  return new Set(documents.flatMap((doc) => protectedIds.has(doc.id) ? documentBlobHashes(doc) : localDocumentBlobHashes(doc)));
}

export async function getOnDemandCacheStats(): Promise<{ totalBytes: number; itemCount: number; items: OnDemandCacheItem[] }> {
  return inkDb.transaction('r', [inkDb.kv, inkDb.documents], async () => {
    const protectedSet = await protectedHashes();
    const items = (await registry()).filter((item) => !protectedSet.has(item.sha256));
    return { totalBytes: items.reduce((total, item) => total + item.bytes, 0), itemCount: items.length, items };
  });
}

export async function evictOnDemandCacheLru(options: {
  maxBytes?: number; ttlDays?: number; now?: number; activeWorkspaceId?: string;
} = {}): Promise<{ evictedSha256s: string[]; freedBytes: number; remainingBytes: number }> {
  const { maxBytes = DEFAULT_ON_DEMAND_CACHE_MAX_BYTES, ttlDays = DEFAULT_ON_DEMAND_CACHE_TTL_DAYS,
    now = Date.now(), activeWorkspaceId } = options;
  const result = await inkDb.transaction('rw', [inkDb.kv, inkDb.documents, inkDb.blobs, inkDb.blob_chunks], async () => {
    const items = await registry();
    const protectedSet = await protectedHashes(activeWorkspaceId);
    const eligible = items.filter((item) => !protectedSet.has(item.sha256));
    let remainingBytes = eligible.reduce((total, item) => total + item.bytes, 0);
    const evicted = new Set<string>();
    const ttlMs = Math.max(0, ttlDays) * 86_400_000;
    for (const item of eligible) if (now - item.lastOpenedAt > ttlMs) {
      evicted.add(item.sha256);
      remainingBytes -= item.bytes;
    }
    for (const item of [...eligible].sort((a, b) => a.lastOpenedAt - b.lastOpenedAt)) {
      if (remainingBytes <= Math.max(0, maxBytes)) break;
      if (evicted.has(item.sha256)) continue;
      evicted.add(item.sha256);
      remainingBytes -= item.bytes;
    }
    const removed = eligible.filter((item) => evicted.has(item.sha256));
    if (removed.length) await inkDb.kv.delete(PDF_CACHE_BYTES_KEY);
    for (const item of removed) {
      await inkDb.blobs.delete(item.sha256);
      await inkDb.blob_chunks.where('[sha256+chunkIndex]').between([item.sha256, 0], [item.sha256, Infinity]).delete();
    }
    const affectedIds = new Set(removed.flatMap((item) => item.workspaceIds));
    for (const id of affectedIds) {
      const doc = await inkDb.documents.get(id);
      if (doc?.syncState === 'cloud-only') await inkDb.documents.update(id, { onDemandCachedAt: null });
    }
    await save(items.filter((item) => !evicted.has(item.sha256)));
    return { evictedSha256s: [...evicted], freedBytes: removed.reduce((sum, item) => sum + item.bytes, 0), remainingBytes };
  });
  if (result.evictedSha256s.length) {
    const docs = await inkDb.documents.toArray();
    getSyncStoreAdapter().setDocuments(docs);
  }
  return result;
}

export function clearOnDemandCache(activeWorkspaceId?: string) {
  return evictOnDemandCacheLru({ maxBytes: 0, ttlDays: 0, activeWorkspaceId });
}
