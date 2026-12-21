import { type Table } from 'dexie';
import { inkDb } from '../db/inkDb';
import { useInkStore } from '../store/useInkStore';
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

async function checksum(records: SnapshotRecords, workspaceCount: number): Promise<string> {
  const bytes = new TextEncoder().encode(`${workspaceCount}\n${canonicalRecords(records)}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function transitionId(config: SyncConfig): Promise<string> {
  const value = `${config.serverUrl.trim().replace(/\/+$/, '')}\n${config.accountId?.trim() || ''}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function captureRecords(): Promise<SnapshotRecords> {
  const tableNames: SnapshotTable[] = ['documents', 'folders', 'strokes', 'notes', 'clips', 'docRefs', 'pageFrames',
    'images', 'spatialLinks', 'toolSets', 'blobs'];
  const records: SnapshotRecords = {};
  for (const name of tableNames) records[name] = await inkDb[name].toArray();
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

async function createSafetySnapshot(config: SyncConfig, purpose?: string): Promise<LocalSafetySnapshot | undefined> {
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
  await inkDb.open();
  const transitionKey = purpose ?? await transitionId(config);
  const index = (await inkDb.kv.get(INDEX_KEY))?.value;
  const entries = Array.isArray(index) ? index as Array<{ id: string; transitionKey: string; createdAt: number }> : [];
  const existing = entries.find((entry) => entry.transitionKey === transitionKey);
  if (existing) {
    const saved = (await inkDb.kv.get(`${SNAPSHOT_PREFIX}${existing.id}`))?.value;
    if (validSnapshot(saved) && saved.workspaceCount === workspaceCount(saved.records) &&
        saved.checksum === await checksum(saved.records, saved.workspaceCount)) return saved;
    throw new LocalSafetySnapshotError(
      'checkpoint_verification_failed',
      'The saved pre-cloud safety checkpoint failed verification. Cloud sync was not enabled.',
    );
  }

  const records = await captureRecords();
  const count = workspaceCount(records);
  if (count === 0) return undefined;
  const snapshot: LocalSafetySnapshot = { id: crypto.randomUUID(), createdAt: Date.now(), transitionKey,
    workspaceCount: count, checksum: await checksum(records, count), records };
  let storedId = snapshot.id;
  await inkDb.transaction('rw', inkDb.kv, async () => {
    const latestIndex = (await inkDb.kv.get(INDEX_KEY))?.value;
    const current = Array.isArray(latestIndex) ? latestIndex as Array<{ id: string; transitionKey: string; createdAt: number }> : [];
    const concurrent = current.find((entry) => entry.transitionKey === transitionKey);
    if (concurrent) {
      storedId = concurrent.id;
      return;
    }
    await inkDb.kv.put({ key: `${SNAPSHOT_PREFIX}${snapshot.id}`, value: snapshot });
    const latest = current.filter((entry) => entry.id !== snapshot.id).concat({ id: snapshot.id, transitionKey, createdAt: snapshot.createdAt })
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_CHECKPOINTS);
    await inkDb.kv.put({ key: INDEX_KEY, value: latest });
    const keep = new Set(latest.map(({ id }) => id));
    const stale = await inkDb.kv.where('key').startsWith(SNAPSHOT_PREFIX).toArray();
    for (const row of stale) if (!keep.has(row.key.slice(SNAPSHOT_PREFIX.length))) await inkDb.kv.delete(row.key);
  });

  const readBack = (await inkDb.kv.get(`${SNAPSHOT_PREFIX}${storedId}`))?.value;
  if (!validSnapshot(readBack) || readBack.workspaceCount !== count ||
      readBack.checksum !== snapshot.checksum || readBack.checksum !== await checksum(readBack.records, readBack.workspaceCount)) {
    throw new LocalSafetySnapshotError(
      'checkpoint_verification_failed',
      'Could not verify the pre-cloud local safety checkpoint. Cloud sync was not enabled.',
    );
  }
  return readBack;
}

export function ensurePreCloudMergeSafetySnapshot(config: SyncConfig): Promise<LocalSafetySnapshot | undefined> {
  return createSafetySnapshot(config);
}

/** Each deliberate offline return records the current data, including newly downloaded attachments. */
export function createOfflineDetachSafetySnapshot(config: SyncConfig): Promise<LocalSafetySnapshot | undefined> {
  return createSafetySnapshot(config, `offline-detach:${crypto.randomUUID()}`);
}

export async function listLocalSafetySnapshots(): Promise<LocalSafetySnapshot[]> {
  const index = (await inkDb.kv.get(INDEX_KEY))?.value;
  if (!Array.isArray(index)) return [];
  const snapshots = await Promise.all(index.map(async ({ id }: { id: string }) => (await inkDb.kv.get(`${SNAPSHOT_PREFIX}${id}`))?.value));
  return snapshots.filter(validSnapshot).sort((a, b) => b.createdAt - a.createdAt);
}

export async function getLocalSafetySnapshot(id: string): Promise<LocalSafetySnapshot | undefined> {
  const value = (await inkDb.kv.get(`${SNAPSHOT_PREFIX}${id}`))?.value;
  if (!validSnapshot(value) || value.workspaceCount !== workspaceCount(value.records) ||
      value.checksum !== await checksum(value.records, value.workspaceCount)) return undefined;
  return value;
}

export async function restoreLocalSafetySnapshot(id: string): Promise<void> {
  const snapshot = await getLocalSafetySnapshot(id);
  if (!snapshot) {
    throw new LocalSafetySnapshotError(
      'checkpoint_missing',
      'The selected local safety checkpoint is missing or failed verification.',
    );
  }
  const tables: SnapshotTable[] = ['documents', 'folders', 'strokes', 'notes', 'clips', 'docRefs', 'pageFrames',
    'images', 'spatialLinks', 'toolSets', 'blobs'];
  await inkDb.transaction('rw', tables.map((name) => inkDb[name]), async () => {
    for (const name of tables) {
      const table = inkDb[name];
      await table.clear();
      const rows = snapshot.records[name];
      if (rows?.length) await (table as Table<unknown, string>).bulkPut(rows);
    }
  });
}
