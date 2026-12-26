import type { Table } from 'dexie';
import { inkDb, type InkOSDB } from '../db/inkDb';
import { useInkStore } from '../store/useInkStore';
import { sha256Text } from '../utils/sha256';
import type { SyncConfig } from './syncClient';

const INDEX_KEY = 'local-safety-snapshots:index';
const SNAPSHOT_PREFIX = 'local-safety-snapshots:record:';
const MAX_CHECKPOINTS = 3;

type SnapshotTable = 'documents' | 'folders' | 'strokes' | 'notes' | 'clips' | 'docRefs' | 'pageFrames' |
  'images' | 'spatialLinks' | 'toolSets' | 'blobs';
type SnapshotRecords = Partial<Record<SnapshotTable, unknown[]>>;

export type LocalSafetySnapshotErrorCode =
  | 'storage_unavailable'
  | 'checkpoint_verification_failed'
  | 'checkpoint_missing';

export class LocalSafetySnapshotError extends Error {
  constructor(readonly code: LocalSafetySnapshotErrorCode, message: string) {
    super(message);
    this.name = 'LocalSafetySnapshotError';
  }
}

type VerifiedSnapshotEntry = { id: string; createdAt: number };
type SnapshotIndexEntry = VerifiedSnapshotEntry & { transitionKey: string };
const verifiedSnapshotsByDb = new WeakMap<object, Map<string, VerifiedSnapshotEntry>>();
const observedDatabases = new WeakSet<InkOSDB>();

export interface LocalSafetySnapshot {
  id: string;
  createdAt: number;
  transitionKey: string;
  workspaceCount: number;
  checksum: string;
  records: SnapshotRecords;
}

function canonicalRecords(records: SnapshotRecords): string {
  return JSON.stringify(Object.fromEntries(Object.entries(records).sort(([a], [b]) => a.localeCompare(b))
    .map(([table, rows]) => [table, (rows ?? []).map((row) => {
      if (row && typeof row === 'object' && 'blob' in row) {
        const blobRow = row as { sha256?: string; blob?: Blob };
        return { sha256: blobRow.sha256, size: blobRow.blob?.size ?? -1, type: blobRow.blob?.type ?? '' };
      }
      return row;
    })])));
}

function checksum(records: SnapshotRecords, workspaceCount: number): Promise<string> {
  return sha256Text(`${workspaceCount}\n${canonicalRecords(records)}`);
}

function transitionId(config: SyncConfig): Promise<string> {
  return sha256Text(`${config.serverUrl.trim().replace(/\/+$/, '')}\n${config.accountId?.trim() || ''}`);
}

async function captureRecords(db: InkOSDB): Promise<SnapshotRecords> {
  const tableNames: SnapshotTable[] = ['documents', 'folders', 'strokes', 'notes', 'clips', 'docRefs', 'pageFrames',
    'images', 'spatialLinks', 'toolSets', 'blobs'];
  const records: SnapshotRecords = {};
  for (const name of tableNames) records[name] = await db[name].toArray();
  return records;
}

function workspaceCount(records: SnapshotRecords): number {
  return (records.documents ?? []).filter((doc) => {
    if (!doc || typeof doc !== 'object') return false;
    return !('parentWorkspaceId' in doc) || !(doc as { parentWorkspaceId?: string }).parentWorkspaceId;
  }).length;
}

function validSnapshot(value: unknown): value is LocalSafetySnapshot {
  return !!value && typeof value === 'object' && typeof (value as LocalSafetySnapshot).id === 'string' &&
    typeof (value as LocalSafetySnapshot).checksum === 'string' && !!(value as LocalSafetySnapshot).records;
}

async function readSnapshotIndex(db: InkOSDB): Promise<SnapshotIndexEntry[]> {
  const index = (await db.kv.get(INDEX_KEY))?.value;
  return Array.isArray(index) ? index : [];
}

function verificationCache(db: InkOSDB): Map<string, VerifiedSnapshotEntry> {
  const cached = verifiedSnapshotsByDb.get(db);
  if (cached) return cached;
  if (!observedDatabases.has(db)) {
    observedDatabases.add(db);
    db.on('close', () => { verifiedSnapshotsByDb.delete(db); });
  }
  const entries = new Map<string, VerifiedSnapshotEntry>();
  verifiedSnapshotsByDb.set(db, entries);
  return entries;
}

function matchesEntry(verified: VerifiedSnapshotEntry | undefined, entry: VerifiedSnapshotEntry): boolean {
  return verified !== undefined && verified.id === entry.id && verified.createdAt === entry.createdAt;
}

async function createSafetySnapshot(
  config: SyncConfig,
  { purpose, requireRecords = true }: { purpose?: string; requireRecords?: boolean } = {},
): Promise<LocalSafetySnapshot | undefined> {
  if (typeof indexedDB === 'undefined') {
    const documents = useInkStore.getState().documents;
    const hasLocalWorkspaces = Array.isArray(documents) && documents.some((doc) => !doc.parentWorkspaceId);
    if (hasLocalWorkspaces) {
      throw new LocalSafetySnapshotError(
        'storage_unavailable',
        'Cannot create a durable pre-cloud safety checkpoint because IndexedDB is unavailable.',
      );
    }
    return undefined;
  }
  const db = inkDb;
  await db.open();
  const verified = verificationCache(db);
  const transitionKey = purpose ?? await transitionId(config);
  const entries = await readSnapshotIndex(db);
  const existing = entries.find((entry) => entry.transitionKey === transitionKey);
  if (!requireRecords && existing && matchesEntry(verified.get(transitionKey), existing)) return undefined;
  verified.delete(transitionKey);

  if (existing) {
    const saved = await readVerifiedSnapshot(db, existing.id);
    if (!saved) {
      throw new LocalSafetySnapshotError(
        'checkpoint_verification_failed',
        'The saved pre-cloud safety checkpoint failed verification. Cloud sync was not enabled.',
      );
    }
    if (saved.transitionKey === transitionKey && matchesEntry(saved, existing)) {
      verified.set(transitionKey, { id: existing.id, createdAt: existing.createdAt });
    }
    return saved;
  }

  const records = await captureRecords(db);
  const count = workspaceCount(records);
  if (count === 0) return undefined;
  const snapshot: LocalSafetySnapshot = { id: crypto.randomUUID(), createdAt: Date.now(), transitionKey,
    workspaceCount: count, checksum: await checksum(records, count), records };
  const { stored, latest } = await db.transaction('rw', db.kv, async () => {
    const current = await readSnapshotIndex(db);
    const concurrent = current.find((entry) => entry.transitionKey === transitionKey);
    if (concurrent) return { stored: concurrent, latest: current };

    const entry = { id: snapshot.id, transitionKey, createdAt: snapshot.createdAt };
    await db.kv.put({ key: `${SNAPSHOT_PREFIX}${snapshot.id}`, value: snapshot });
    const latest = current.filter(({ id }) => id !== snapshot.id).concat(entry)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_CHECKPOINTS);
    await db.kv.put({ key: INDEX_KEY, value: latest });
    const keep = new Set(latest.map(({ id }) => id));
    const keys = await db.kv.where('key').startsWith(SNAPSHOT_PREFIX).primaryKeys();
    const stale = keys.filter((key) => !keep.has(key.slice(SNAPSHOT_PREFIX.length)));
    if (stale.length) await db.kv.bulkDelete(stale);
    return { stored: entry, latest };
  });

  const readBack = (await db.kv.get(`${SNAPSHOT_PREFIX}${stored.id}`))?.value;
  if (!validSnapshot(readBack) || readBack.workspaceCount !== count ||
      readBack.checksum !== snapshot.checksum || readBack.checksum !== await checksum(readBack.records, readBack.workspaceCount)) {
    throw new LocalSafetySnapshotError(
      'checkpoint_verification_failed',
      'Could not verify the pre-cloud local safety checkpoint. Cloud sync was not enabled.',
    );
  }
  for (const [key, entry] of verified) {
    if (!latest.some((indexEntry) => indexEntry.transitionKey === key && matchesEntry(entry, indexEntry))) verified.delete(key);
  }
  if (readBack.transitionKey === transitionKey && matchesEntry(readBack, stored)) {
    verified.set(transitionKey, { id: stored.id, createdAt: stored.createdAt });
  }
  return readBack;
}

export function ensurePreCloudMergeSafetySnapshot(config: SyncConfig): Promise<LocalSafetySnapshot | undefined> {
  return createSafetySnapshot(config);
}

/** Periodic sync needs verification without loading checkpoint records again. */
export async function verifyPreCloudMergeSafetySnapshot(config: SyncConfig): Promise<void> {
  await createSafetySnapshot(config, { requireRecords: false });
}

/** Each deliberate offline return records the current data, including newly downloaded attachments. */
export function createOfflineDetachSafetySnapshot(config: SyncConfig): Promise<LocalSafetySnapshot | undefined> {
  return createSafetySnapshot(config, { purpose: `offline-detach:${crypto.randomUUID()}` });
}

export async function listLocalSafetySnapshots(): Promise<LocalSafetySnapshot[]> {
  const index = (await inkDb.kv.get(INDEX_KEY))?.value;
  if (!Array.isArray(index)) return [];
  const snapshots = await Promise.all(index.map(async ({ id }: { id: string }) => (await inkDb.kv.get(`${SNAPSHOT_PREFIX}${id}`))?.value));
  return snapshots.filter(validSnapshot).sort((a, b) => b.createdAt - a.createdAt);
}

async function readVerifiedSnapshot(db: InkOSDB, id: string): Promise<LocalSafetySnapshot | undefined> {
  const value = (await db.kv.get(`${SNAPSHOT_PREFIX}${id}`))?.value;
  if (!validSnapshot(value) || value.workspaceCount !== workspaceCount(value.records) ||
      value.checksum !== await checksum(value.records, value.workspaceCount)) return undefined;
  return value;
}

export function getLocalSafetySnapshot(id: string): Promise<LocalSafetySnapshot | undefined> {
  return readVerifiedSnapshot(inkDb, id);
}

export async function restoreLocalSafetySnapshot(id: string): Promise<void> {
  const db = inkDb;
  verifiedSnapshotsByDb.delete(db);
  const snapshot = await readVerifiedSnapshot(db, id);
  if (!snapshot) {
    throw new LocalSafetySnapshotError(
      'checkpoint_missing',
      'The selected local safety checkpoint is missing or failed verification.',
    );
  }
  const tables: SnapshotTable[] = ['documents', 'folders', 'strokes', 'notes', 'clips', 'docRefs', 'pageFrames',
    'images', 'spatialLinks', 'toolSets', 'blobs'];
  await db.transaction('rw', tables.map((name) => db[name]), async () => {
    for (const name of tables) {
      const table = db[name];
      await table.clear();
      const rows = snapshot.records[name];
      if (rows?.length) await (table as Table<unknown, string>).bulkPut(rows);
    }
  });
  verifiedSnapshotsByDb.delete(db);
}
