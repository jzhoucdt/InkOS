import Dexie from 'dexie';
import { inkDb, type InkOSDB } from '../db/inkDb';
import { deferDuringWritingFreeze } from '../runtime/writingFreeze';
import type { CanvasImage, PdfClipCard, StoredWorkspaceSnapshotEntry, WorkspaceSnapshot, WorkspaceSnapshotPayload } from '../types/ink';
import { normalizePageFrame } from './pageFrames';
import { sha256Text } from '../utils/sha256';

type SnapshotImage = PdfClipCard | CanvasImage;
const mediaPrefix = 'snapshot-media:';
const metadataPrefix = 'workspace-snapshot-meta:v1:';
const gzipMinSize = 64 * 1024;

export type SnapshotMetadataRow = Omit<WorkspaceSnapshot, 'payload' | 'summary' | 'cloudOnly'> & {
  summary?: WorkspaceSnapshot['summary'];
  cloudOnly?: boolean;
  mediaHashes?: string[];
  contentHash?: string;
};

export function snapshotMetaKey(id: string): string { return metadataPrefix + id; }

export function snapshotMetadata(snapshot: Pick<StoredWorkspaceSnapshotEntry,
  'id' | 'workspaceId' | 'kind' | 'label' | 'createdAt'> & Partial<Pick<StoredWorkspaceSnapshotEntry,
  'summary' | 'storageSource' | 'byteSize' | 'storageBacked' | 'cloudOnly'>>): SnapshotMetadataRow {
  const { id, workspaceId, kind, label, createdAt, summary, storageSource, byteSize, storageBacked, cloudOnly } = snapshot;
  return { id, workspaceId, kind, label, createdAt, summary, storageSource, byteSize, storageBacked, cloudOnly,
    ...(cloudOnly ? { mediaHashes: [] } : {}) };
}

export async function cacheSnapshotMetadata(row: SnapshotMetadataRow, db = inkDb): Promise<void> {
  await db.kv.put({ key: snapshotMetaKey(row.id), value: row });
}

export function extractSnapshotMediaHashes(payload: WorkspaceSnapshotPayload): string[] {
  const hashes = new Set<string>();
  for (const groups of [payload.clipsByTarget, payload.imagesByTarget]) {
    for (const items of Object.values(groups)) {
      for (const { imageBlobHash } of items) if (imageBlobHash) hashes.add(imageBlobHash);
    }
  }
  return [...hashes].sort();
}

export async function readSnapshotMetadata(ids: readonly string[], db = inkDb, includeMedia = false): Promise<SnapshotMetadataRow[]> {
  if (!ids.length) return [];
  const cached = await db.kv.bulkGet(ids.map(snapshotMetaKey));
  const canWrite = !Dexie.currentTransaction || Dexie.currentTransaction.mode === 'readwrite';
  const rows: SnapshotMetadataRow[] = [];
  for (const [index, id] of ids.entries()) {
    const metadata = cached[index]?.value as SnapshotMetadataRow | undefined;
    if (metadata?.id === id && (!includeMedia || metadata.mediaHashes !== undefined)) {
      rows.push(metadata);
      continue;
    }
    // Legacy payloads can be hundreds of MB. Backfill one row at a time.
    const stored = await db.workspaceSnapshots.get(id);
    if (!stored) continue;
    const row = snapshotMetadata(stored);
    if (!stored.cloudOnly && (canWrite || includeMedia)) {
      row.mediaHashes = extractSnapshotMediaHashes((await decodeStoredWorkspaceSnapshot(stored)).payload);
    }
    row.contentHash = metadata?.contentHash;
    if (canWrite) await cacheSnapshotMetadata(row, db);
    rows.push(row);
  }
  return rows;
}

export async function encodeStoredWorkspaceSnapshot(snapshot: WorkspaceSnapshot, json: string): Promise<StoredWorkspaceSnapshotEntry> {
  if (json.length < gzipMinSize || typeof CompressionStream !== 'function' || typeof DecompressionStream !== 'function') return snapshot;
  const compress = async () => {
    const stream = new Response(json).body!.pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  };
  try {
    const payloadGzip = await (Dexie.currentTransaction ? Dexie.waitFor(compress()) : compress());
    if (payloadGzip.byteLength < json.length) {
      const { payload: _, ...metadata } = snapshot;
      return { ...metadata, payloadGzip };
    }
  } catch {
    // Some runtimes expose the streams without supporting gzip.
  }
  return snapshot;
}

export async function decodeStoredWorkspaceSnapshot(snapshot: Exclude<StoredWorkspaceSnapshotEntry, { cloudOnly: true }>): Promise<WorkspaceSnapshot> {
  if ('payload' in snapshot) return snapshot;
  const { payloadGzip, ...metadata } = snapshot;
  const decompress = async () => {
    if (typeof DecompressionStream === 'function') {
      try {
        const body = new Response(payloadGzip).body!.pipeThrough(new DecompressionStream('gzip'));
        return await new Response(body).text();
      } catch {
        // The same database can be used by a runtime without native gzip support.
      }
    }
    const { ungzip } = await import('pako');
    return new TextDecoder().decode(ungzip(payloadGzip));
  };
  const json = await (Dexie.currentTransaction ? Dexie.waitFor(decompress()) : decompress());
  return { ...metadata, payload: JSON.parse(json) as WorkspaceSnapshotPayload };
}

export function snapshotContentHash(json: string): Promise<string> {
  const digest = sha256Text(json);
  return Dexie.currentTransaction ? Dexie.waitFor(digest) : digest;
}

export async function persistSnapshotMediaBlobs(mediaBlobs: ReadonlyMap<string, string>, db = inkDb): Promise<void> {
  if (!mediaBlobs.size) return;
  const entries = [...mediaBlobs.entries()];
  const write = async () => {
    await Promise.all(entries.map(async ([value, hash]) => {
      const key = mediaPrefix + hash;
      if (!(await db.kv.where('key').equals(key).count())) await db.kv.add({ key, value });
    }));
  };
  if (Dexie.currentTransaction) await write();
  else await db.transaction('rw', db.kv, write);
}

async function mediaHashes(items: readonly SnapshotImage[], cache: boolean, db = inkDb): Promise<Map<string, string>> {
  const inline = [...new Set(items.map(({ imageDataUrl }) => imageDataUrl).filter((url) => url.startsWith('data:image/')))];
  if (!inline.length) return new Map();
  const hashing = Promise.all(inline.map(async (url) => [url, await sha256Text(url)] as const));
  const hashes = new Map(await (Dexie.currentTransaction ? Dexie.waitFor(hashing) : hashing));
  if (cache) await persistSnapshotMediaBlobs(hashes, db);
  return hashes;
}

function stripMedia<T extends SnapshotImage>(items: readonly T[], hashes: ReadonlyMap<string, string>): T[] {
  return items.map((item) => {
    const hash = hashes.get(item.imageDataUrl);
    return hash ? { ...item, imageBlobHash: hash, imageDataUrl: '' } : item;
  });
}

export async function dehydrateSnapshotMedia<T extends SnapshotImage>(items: readonly T[], cache = true): Promise<T[]> {
  return stripMedia(items, await mediaHashes(items, cache));
}

function snapshotPageFrameReferences(payload: WorkspaceSnapshotPayload): Pick<WorkspaceSnapshotPayload, 'pageFramesByTarget'> {
  const groups = payload.pageFramesByTarget;
  return groups ? { pageFramesByTarget: Object.fromEntries(
    Object.entries(groups).map(([targetId, items]) => [targetId, items.map(normalizePageFrame)]),
  ) } : {};
}

export async function prepareDehydratedSnapshotPayload(
  payload: WorkspaceSnapshotPayload,
): Promise<{ payload: WorkspaceSnapshotPayload; mediaBlobs: Map<string, string> }> {
  const mediaBlobs = await mediaHashes(
    [...Object.values(payload.clipsByTarget).flat(), ...Object.values(payload.imagesByTarget).flat()],
    false,
  );
  const stripGroup = <T extends SnapshotImage>(groups: Record<string, T[]>) => Object.fromEntries(
    Object.entries(groups).map(([targetId, items]) => [targetId, stripMedia(items, mediaBlobs)]),
  );
  return {
    payload: {
      ...payload,
      ...snapshotPageFrameReferences(payload),
      clipsByTarget: stripGroup(payload.clipsByTarget),
      imagesByTarget: stripGroup(payload.imagesByTarget),
    },
    mediaBlobs,
  };
}

export async function dehydrateSnapshotPayload(payload: WorkspaceSnapshotPayload): Promise<WorkspaceSnapshotPayload> {
  const prepared = await prepareDehydratedSnapshotPayload(payload);
  await persistSnapshotMediaBlobs(prepared.mediaBlobs);
  return prepared.payload;
}

export async function rehydrateSnapshotMedia<T extends SnapshotImage>(items: readonly T[], table: 'clips' | 'images'): Promise<T[]> {
  const missing = items.filter((item) => !item.imageDataUrl);
  if (!missing.length) return [...items];
  const hashKeys = [...new Set(missing.flatMap(({ imageBlobHash }) => imageBlobHash ? [mediaPrefix + imageBlobHash] : []))];
  const [liveRows, cachedRows] = await Promise.all([
    inkDb[table].bulkGet(missing.map(({ id }) => id)),
    hashKeys.length ? inkDb.kv.bulkGet(hashKeys) : Promise.resolve([]),
  ]);
  const liveById = new Map(liveRows.flatMap((row) => row ? [[row.id, row]] : []));
  const cachedByKey = new Map(cachedRows.flatMap((row) => row ? [[row.key, row.value]] : []));
  return items.map((item) => {
    if (item.imageDataUrl) return item;
    const live = liveById.get(item.id);
    if (!item.imageBlobHash) return live?.imageDataUrl ? { ...item, imageDataUrl: live.imageDataUrl } : item;
    const cached = cachedByKey.get(mediaPrefix + item.imageBlobHash);
    // A live row can retain its ID after its pixels change. Prefer the captured bytes when available.
    const imageDataUrl = typeof cached === 'string' && cached !== live?.imageDataUrl
      ? cached : live?.imageDataUrl ?? '';
    return { ...item, imageDataUrl };
  });
}

export async function rehydrateSnapshotPayload(payload: WorkspaceSnapshotPayload): Promise<WorkspaceSnapshotPayload> {
  const [clipsByTarget, imagesByTarget] = await Promise.all([
    Promise.all(Object.entries(payload.clipsByTarget).map(async ([targetId, items]) => [targetId, await rehydrateSnapshotMedia(items, 'clips')] as const)),
    Promise.all(Object.entries(payload.imagesByTarget).map(async ([targetId, items]) => [targetId, await rehydrateSnapshotMedia(items, 'images')] as const)),
  ]);
  return { ...payload, ...snapshotPageFrameReferences(payload),
    clipsByTarget: Object.fromEntries(clipsByTarget), imagesByTarget: Object.fromEntries(imagesByTarget) };
}

export async function rehydrateWorkspaceSnapshot(snapshot: WorkspaceSnapshot): Promise<WorkspaceSnapshot> {
  return { ...snapshot, payload: await rehydrateSnapshotPayload(snapshot.payload) };
}

export function collectSnapshotMediaGarbage(db = inkDb): Promise<void> {
  return db.transaction('rw', [db.workspaceSnapshots, db.kv], async () => {
    const keys = await db.kv.where('key').startsWith(mediaPrefix).primaryKeys();
    if (!keys.length) return;
    const snapshotIds = await db.workspaceSnapshots.toCollection().primaryKeys();
    const referenced = new Set((await readSnapshotMetadata(snapshotIds, db, true)).flatMap(({ mediaHashes }) => mediaHashes ?? []));
    const orphaned = keys.filter((key) => !referenced.has(key.slice(mediaPrefix.length)));
    if (orphaned.length) await db.kv.bulkDelete(orphaned);
  });
}

const scheduledCollections = new WeakMap<InkOSDB, { running: boolean; again: boolean }>();

export function scheduleSnapshotMediaGarbageCollection(db = inkDb): void {
  const scheduled = scheduledCollections.get(db);
  if (scheduled) {
    if (scheduled.running) scheduled.again = true;
    return;
  }
  const state = { running: false, again: false };
  scheduledCollections.set(db, state);
  setTimeout(() => {
    deferDuringWritingFreeze(`snapshot-media-gc:${db.name}`, () => {
      if (db !== inkDb || !db.isOpen()) {
        scheduledCollections.delete(db);
        return;
      }
      state.running = true;
      void collectSnapshotMediaGarbage(db).catch(() => undefined).finally(() => {
        scheduledCollections.delete(db);
        if (state.again) scheduleSnapshotMediaGarbageCollection(db);
      });
    });
  }, 100);
}
