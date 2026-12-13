import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { expect, it, vi } from 'vitest';
import { defaultReadingState } from '../../store/libraryState';
import type { SyncOperation } from '../../sync/syncClient';
import type { DocRefCard, InkDocument, Stroke } from '../../types/ink';
import { InkOSDB } from '../inkDb';

it('upgrades v6 without indexing the populated legacy queue and preserves local ink', async () => {
  const legacy = new Dexie('InkOSDB');
  legacy.version(6).stores({
    strokes: 'id, targetId, [targetId+layerId], cluster_id',
    notes: 'id, targetId',
    clips: 'id, targetId, sourceDocId',
    kv: 'key',
    images: 'id, targetId',
    documents: 'id, folderId, sourceSha256, lastOpenedAt',
    folders: 'id, parentId',
    blobs: 'sha256',
    thumbnails: 'key, sha256',
    syncOps: 'opId, documentId',
    syncVersions: 'key',
    ftsEntries: 'id, docId, [targetId+source], updatedAt, *terms',
    spatialLinks: 'id, workspaceId, createdAt',
    workspaceSnapshots: 'id, workspaceId, createdAt, kind',
    toolSets: 'id, createdAt',
  });
  const db = new InkOSDB();
  const documents: InkDocument[] = ['doc-1', 'doc-2'].map((id) => ({
    id, title: id, kind: 'board', folderId: null, tags: ['local'], starred: false,
    pinned: false, trashedAt: null, coverDataUrl: null, sourceSha256: null,
    pageCount: 1, syncState: 'unsynced', readingState: defaultReadingState,
    lastOpenedAt: 1, createdAt: 1, updatedAt: 2,
    ...(id === 'doc-2' && { parentWorkspaceId: 'doc-1' }),
  }));
  const strokes: Stroke[] = documents.map((doc, index) => ({
    id: `stroke-${index + 1}`, targetId: `board:${doc.id}`, layerId: 'tool:gel',
    points: [{ x: 3, y: 6, pressure: 0.5, timestamp: 1, tiltX: 0, tiltY: 0 }],
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: 0.4 },
    bbox: { minX: 2, minY: 5, maxX: 4, maxY: 7 }, cluster_id: null,
    dirty: false, createdAt: 1, updatedAt: 2,
  }));
  const operations: SyncOperation[] = documents.map((doc) => ({
    opId: `legacy-${doc.id}`, collection: 'documents', documentId: doc.id,
    entityId: doc.id, action: 'put', value: doc, timestamp: doc.updatedAt,
  }));
  const endpoint = { key: 'workspace-sync:test', value: { seeded: true, lastSyncAt: 123 } };
  const other = { key: 'workspace-sync-account', value: { seeded: true } };

  try {
    await legacy.open();
    await legacy.table('documents').bulkPut(documents);
    await legacy.table('strokes').bulkPut(strokes);
    await legacy.table('syncOps').bulkPut(operations);
    await legacy.table('kv').bulkPut([endpoint, other]);

    const legacyStoreChanges: string[] = [];
    const deleteObjectStore = IDBDatabase.prototype.deleteObjectStore;
    const createIndex = IDBObjectStore.prototype.createIndex;
    vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore').mockImplementation(function (this: IDBDatabase, name) {
      if (name === 'syncOps') legacyStoreChanges.push('deleteObjectStore');
      return deleteObjectStore.call(this, name);
    });
    vi.spyOn(IDBObjectStore.prototype, 'createIndex').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'syncOps') legacyStoreChanges.push('createIndex');
      return createIndex.apply(this, args);
    });

    await db.open();

    expect(db.verno).toBe(12);
    expect(legacy.isOpen()).toBe(false);
    expect(legacyStoreChanges[0]).toBe('deleteObjectStore');
    expect(await db.documents.toArray()).toEqual(documents);
    expect(await db.documents.where('parentWorkspaceId').equals('doc-1').toArray()).toEqual([documents[1]]);
    expect(await db.strokes.toArray()).toEqual(strokes);
    const card: DocRefCard = {
      id: 'reference', targetId: 'board:doc-1', docId: 'doc-2', titleSnapshot: 'doc-2',
      x: 10, y: 20, width: 160, height: 96, createdAt: 3, updatedAt: 3,
    };
    await db.docRefs.put(card);
    expect(await db.docRefs.where('targetId').equals(card.targetId).toArray()).toEqual([card]);
    expect(await db.docRefs.where('docId').equals(card.docId).toArray()).toEqual([card]);

    const backend = db.backendDB();
    expect(backend.objectStoreNames.contains('syncOps')).toBe(false);
    expect(backend.objectStoreNames.contains('syncOpsV2')).toBe(true);
    expect(backend.transaction('syncOpsV2').objectStore('syncOpsV2').indexNames.contains('[collection+entityId]')).toBe(true);
    expect(db.syncOps.name).toBe('syncOpsV2');
    expect(await db.syncOps.count()).toBe(0);

    const newOperation = { ...operations[0], opId: 'new-op' };
    await db.syncOps.put(newOperation);
    expect(await db.syncOps.where('[collection+entityId]').equals(['documents', newOperation.entityId]).toArray()).toEqual([newOperation]);
    expect(await db.kv.get(endpoint.key)).toEqual({ key: endpoint.key, value: { seeded: false, lastSyncAt: 123 } });
    expect(await db.kv.get(other.key)).toEqual(other);
  } finally {
    vi.restoreAllMocks();
    legacy.close();
    db.close();
    await db.delete();
  }
});

it('adds an empty indexed page frame table without rewriting v10 canvas rows', async () => {
  const db = new InkOSDB('InkOSDB-v10-upgrade');
  const legacy = new Dexie(db.name);
  legacy.version(10).stores({
    strokes: 'id, targetId, [targetId+layerId], cluster_id',
    notes: 'id, targetId',
    clips: 'id, targetId, sourceDocId',
    kv: 'key',
    images: 'id, targetId',
    documents: 'id, folderId, sourceSha256, lastOpenedAt, parentWorkspaceId',
    folders: 'id, parentId',
    blobs: 'sha256',
    thumbnails: 'key, sha256',
    syncOpsV2: 'opId, documentId, [collection+entityId]',
    syncVersions: 'key',
    ftsEntries: 'id, docId, [targetId+source], updatedAt, *terms',
    spatialLinks: 'id, workspaceId, createdAt',
    workspaceSnapshots: 'id, workspaceId, createdAt, kind',
    toolSets: 'id, createdAt',
    docRefs: 'id, targetId, docId',
  });
  const targetId = 'board:notes';
  const rows = {
    strokes: { id: 'ink', targetId, layerId: 'tool:gel', points: [], cluster_id: null },
    notes: { id: 'note', targetId, content: 'notes', collapsed: false },
    clips: { id: 'clip', targetId, sourceDocId: 'pdf', sourcePage: 1 },
    images: { id: 'image', targetId, imageDataUrl: 'data:image/png;base64,AA==' },
    docRefs: { id: 'ref', targetId, docId: 'pdf', titleSnapshot: 'Reference' },
  };
  try {
    await legacy.open();
    for (const [collection, row] of Object.entries(rows)) await legacy.table(collection).put(row);
    legacy.close();
    await db.open();
    expect(db.verno).toBe(12);
    expect(db.blob_chunks.schema.primKey.keyPath).toEqual(['sha256', 'chunkIndex']);
    expect(db.blob_chunks.schema.indexes.map(({ name }) => name)).toEqual(['lastAccessedAt', 'cachedAt']);
    expect(await db.blob_chunks.count()).toBe(0);
    for (const [collection, row] of Object.entries(rows)) expect(await db.table(collection).toArray()).toEqual([row]);
    expect(await db.pageFrames.count()).toBe(0);
    expect(db.pageFrames.schema.indexes.map(({ name }) => name)).toEqual(['targetId', 'docId', '[targetId+layerId]']);
  } finally {
    legacy.close();
    db.close();
    await db.delete();
  }
});
