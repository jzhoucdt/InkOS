import Dexie, { type Table } from 'dexie';
import type { CanvasImage, CanvasPageFrame, DocRefCard, Folder, InkDocument, MarkdownNote, PdfClipCard, SpatialLink, StoredWorkspaceSnapshotEntry, Stroke, ToolSet } from '../types/ink';
import type { SyncOperation, SyncVersion } from '../sync/syncClient';
import type { IndexedFtsEntry } from './ftsIndex';
import { registerSyncOpsDirtyTracking } from './syncOpsDirty';
import { classifyIndexedDbError, type IndexedDbFailure } from './idbRecovery';

export interface InkDbValue {
  key: string;
  value: unknown;
}

export interface SourceBlob {
  sha256: string;
  blob: Blob;
}

export interface AccountOwned {
  ownerAccountId?: string | null;
}

export type CachedDocument = InkDocument & AccountOwned & { serverRevision?: unknown; remoteUpdatedAt?: unknown };
export type CachedFolder = Folder & AccountOwned;

export interface BlobChunk {
  sha256: string;
  chunkIndex: number;
  totalLength: number;
  data: Blob;
  lastAccessedAt: number;
  cachedAt: number;
}

export interface PageThumbnail {
  key: string;
  sha256: string;
  page: number;
  dataUrl: string;
}

export class InkOSDB extends Dexie {
  strokes!: Table<Stroke, string>;
  notes!: Table<MarkdownNote, string>;
  clips!: Table<PdfClipCard, string>;
  docRefs!: Table<DocRefCard, string>;
  pageFrames!: Table<CanvasPageFrame, string>;
  images!: Table<CanvasImage, string>;
  kv!: Table<InkDbValue, string>;
  documents!: Table<CachedDocument, string>;
  folders!: Table<CachedFolder, string>;
  blobs!: Table<SourceBlob, string>;
  blob_chunks!: Table<BlobChunk, [string, number]>;
  thumbnails!: Table<PageThumbnail, string>;
  syncOps!: Table<SyncOperation, string>;
  syncVersions!: Table<SyncVersion, string>;
  ftsEntries!: Table<IndexedFtsEntry, string>;
  spatialLinks!: Table<SpatialLink, string>;
  workspaceSnapshots!: Table<StoredWorkspaceSnapshotEntry, string>;
  toolSets!: Table<ToolSet, string>;

  constructor(name = 'InkOSDB') {
    super(name);
    this.version(1).stores({
      strokes: 'id, targetId, [targetId+layerId], cluster_id',
      notes: 'id, targetId',
      clips: 'id, targetId',
      kv: 'key',
    });
    this.version(2).stores({ images: 'id, targetId' });
    this.version(3).stores({
      documents: 'id, folderId, sourceSha256, lastOpenedAt',
      folders: 'id, parentId',
      blobs: 'sha256',
      thumbnails: 'key, sha256',
      syncOps: 'opId, documentId',
      syncVersions: 'key',
    });
    this.version(4).stores({ ftsEntries: 'id, docId, [targetId+source], updatedAt, *terms' });
    this.version(5).stores({
      spatialLinks: 'id, workspaceId, createdAt',
      workspaceSnapshots: 'id, workspaceId, createdAt, kind',
      toolSets: 'id, createdAt',
    });
    this.version(6).stores({ clips: 'id, targetId, sourceDocId' });
    // Dexie applies intermediate schemas in order. Drop the legacy queue before v7 can index its rows.
    this.version(6.1).stores({ syncOps: null });
    this.version(7).stores({ syncOps: 'opId, documentId, [collection+entityId]' });
    this.version(8).stores({
      syncOps: null,
      syncOpsV2: 'opId, documentId, [collection+entityId]',
    }).upgrade(async (tx) => {
      const kv = tx.table('kv');
      await kv.where('key').startsWith('workspace-sync:').modify((row: InkDbValue) => {
        if (row.value && typeof row.value === 'object') {
          row.value = { ...(row.value as Record<string, unknown>), seeded: false };
        }
      });
    });
    this.version(9).stores({ documents: 'id, folderId, sourceSha256, lastOpenedAt, parentWorkspaceId' });
    this.version(10).stores({ docRefs: 'id, targetId, docId' });
    this.version(11).stores({ pageFrames: 'id, targetId, docId, [targetId+layerId]' }).upgrade(() => {
      // Dexie creates an empty table. Existing canvas entities need no data migration.
    });
    this.version(12).stores({ blob_chunks: '[sha256+chunkIndex], lastAccessedAt, cachedAt' });
    this.syncOps = this.table('syncOpsV2');
    registerSyncOpsDirtyTracking(this);
  }
}

export const personalInkDb = new InkOSDB();
export let inkDb = personalInkDb;

export type OpenInkDbResult =
  | { ok: true; db: InkOSDB }
  | { ok: false; failure: IndexedDbFailure };

/**
 * Opens an InkOSDB instance with guarded error classification for VersionError,
 * QuotaExceededError, InvalidStateError / SecurityError, and blocked databases.
 * Never auto-deletes the database on failure.
 */
export async function openInkDb(
  db: InkOSDB = inkDb,
  options?: { onBlocked?: () => void },
): Promise<OpenInkDbResult> {
  const onBlocked = options?.onBlocked;
  if (onBlocked) db.on('blocked', onBlocked);
  try {
    if (!db.isOpen()) {
      await db.open();
    }
    return { ok: true, db };
  } catch (error) {
    return { ok: false, failure: classifyIndexedDbError(error) };
  } finally {
    if (onBlocked) db.on('blocked').unsubscribe(onBlocked);
  }
}

export function openGuestInkDb() {
  const db = new InkOSDB(`InkOSGuest-${crypto.randomUUID()}`);
  return {
    db,
    activate() { inkDb = db; },
    async dispose() {
      if (inkDb === db) inkDb = personalInkDb;
      db.close();
      await db.delete();
    },
  };
}
