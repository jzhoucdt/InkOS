import { liveQuery } from 'dexie';
import * as ftsIndex from '../db/ftsIndex';
import * as idbQuotaGuard from '../db/idbQuotaGuard';
import * as inkDbMod from '../db/inkDb';
import * as pdfTextIndex from '../db/pdfTextIndex';
import * as workspaceIndex from '../db/workspaceIndex';
import * as clipBlobStorage from '../sync/clipBlobStorage';
import * as syncClient from '../sync/syncClient';
import type { InkDocument, PdfClipCard } from '../types/ink';

export type { FtsEntry } from '../db/ftsIndex';
export type { InkOSDB, SourceBlob } from '../db/inkDb';

/** Access the underlying local IndexedDB instance when low-level transactions are required. */
export function getLocalDb() {
  return inkDbMod.inkDb;
}

/** Check whether the active local IndexedDB instance is the personal (non-guest) database. */
export function isPersonalLocalDbActive(): boolean {
  return inkDbMod.inkDb === inkDbMod.personalInkDb;
}

/** Read a KV entry from the personal local IndexedDB instance. */
export async function getPersonalLocalKvValue<T = unknown>(key: string): Promise<T | undefined> {
  return (await inkDbMod.personalInkDb.kv.get(key))?.value as T | undefined;
}

// Blob storage helpers
export async function getLocalBlob(sha256: string): Promise<Blob | undefined> {
  return (await inkDbMod.inkDb.blobs.get(sha256))?.blob;
}

export async function getLocalBlobRecord(sha256: string) {
  return inkDbMod.inkDb.blobs.get(sha256);
}

export async function putLocalBlob(sha256: string, blob: Blob): Promise<void> {
  await inkDbMod.inkDb.blobs.put({ sha256, blob });
}

export async function listLocalDocumentsAndBlobs() {
  const [documents, blobs] = await Promise.all([
    inkDbMod.inkDb.documents.toArray(),
    inkDbMod.inkDb.blobs.toArray(),
  ]);
  return { documents, blobs };
}

export async function getLocalDocument(id: string): Promise<InkDocument | undefined> {
  return inkDbMod.inkDb.documents.get(id);
}

export function subscribeLocalBlobKeys(
  onNext: (keys: string[]) => void,
  onError?: (error: unknown) => void,
) {
  return liveQuery(() => inkDbMod.inkDb.blobs.toCollection().primaryKeys()).subscribe({
    next: (keys) => onNext(keys as string[]),
    error: onError,
  });
}

// KV helpers
export async function getLocalKvValue<T = unknown>(key: string): Promise<T | undefined> {
  return (await inkDbMod.inkDb.kv.get(key))?.value as T | undefined;
}

export async function putLocalKvValue(key: string, value: unknown): Promise<void> {
  await inkDbMod.inkDb.kv.put({ key, value });
}

export async function deleteLocalKvValue(key: string): Promise<void> {
  await inkDbMod.inkDb.kv.delete(key);
}

// Thumbnail cache helpers
export async function getCachedThumbnail(key: string) {
  return inkDbMod.inkDb.thumbnails.get(key);
}

export async function putCachedThumbnail(entry: { key: string; sha256: string; page: number; dataUrl: string }): Promise<void> {
  await inkDbMod.inkDb.thumbnails.put(entry);
}

export async function getThumbnailCacheSample(limit = 32) {
  const [entries, sample] = await Promise.all([
    inkDbMod.inkDb.thumbnails.count(),
    inkDbMod.inkDb.thumbnails.limit(limit).toArray(),
  ]);
  return { entries, sample };
}

export async function clearThumbnailCache(): Promise<void> {
  await inkDbMod.inkDb.thumbnails.clear();
}

// FTS & PDF text index helpers
export async function getFtsCacheSample(limit = 32) {
  const [entries, sample] = await Promise.all([
    inkDbMod.inkDb.ftsEntries.count(),
    inkDbMod.inkDb.ftsEntries.limit(limit).toArray(),
  ]);
  return { entries, sample };
}

export function searchFts(...args: Parameters<typeof ftsIndex.searchFts>) {
  return ftsIndex.searchFts(...args);
}

export function clearPdfTextFtsCache(...args: Parameters<typeof pdfTextIndex.clearPdfTextFtsCache>) {
  return pdfTextIndex.clearPdfTextFtsCache(...args);
}

export function indexPdfDocument(...args: Parameters<typeof pdfTextIndex.indexPdfDocument>) {
  return pdfTextIndex.indexPdfDocument(...args);
}

// Clip table helpers
export async function listClipsBySourceDoc(sourceDocId: string): Promise<PdfClipCard[]> {
  return inkDbMod.inkDb.clips.where('sourceDocId').equals(sourceDocId).toArray();
}

export async function modifyClipById(clipId: string, modifier: (row: PdfClipCard) => void): Promise<number> {
  return inkDbMod.inkDb.clips.where(':id').equals(clipId).modify(modifier);
}

// Sync op queue helpers
export async function countLocalSyncOps(): Promise<number> {
  return inkDbMod.inkDb.syncOps.count();
}

export async function listConflictingSyncOps() {
  return inkDbMod.inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).toArray();
}

export async function countConflictingSyncOps(): Promise<number> {
  return inkDbMod.inkDb.syncOps.filter((operation) => Boolean(operation.lastConflict)).count();
}

export async function listPendingSyncDocumentIds() {
  return inkDbMod.inkDb.syncOps.orderBy('documentId').uniqueKeys();
}

export async function updateSyncOpsInTransaction(
  operations: Parameters<typeof inkDbMod.inkDb.syncOps.put>[0][],
): Promise<void> {
  await inkDbMod.inkDb.transaction('rw', inkDbMod.inkDb.syncOps, async () => {
    for (const operation of operations) {
      await inkDbMod.inkDb.syncOps.put(operation);
    }
  });
}

export function queryLocalSyncOpPrimaryKeys() {
  return inkDbMod.inkDb.syncOps.toCollection().primaryKeys();
}

// Quota guard & workspace index hooks
export const useIdbQuotaNotice = idbQuotaGuard.useIdbQuotaNotice;

export function useWorkspaceIndex(...args: Parameters<typeof workspaceIndex.useWorkspaceIndex>) {
  return workspaceIndex.useWorkspaceIndex(...args);
}

// Clip blob storage helpers & hooks
export function extractInlineImageToBlob(...args: Parameters<typeof clipBlobStorage.extractInlineImageToBlob>) {
  return clipBlobStorage.extractInlineImageToBlob(...args);
}

export function useEntityImageState(...args: Parameters<typeof clipBlobStorage.useEntityImageState>) {
  return clipBlobStorage.useEntityImageState(...args);
}

export function useEntityImageUrl(...args: Parameters<typeof clipBlobStorage.useEntityImageUrl>) {
  return clipBlobStorage.useEntityImageUrl(...args);
}

/** Create a sync client for reading remote blob byte ranges (e.g. thumbnail packs). */
export function createBlobRangeSyncClient(...args: Parameters<typeof syncClient.createSyncClient>) {
  return syncClient.createSyncClient(...args);
}
