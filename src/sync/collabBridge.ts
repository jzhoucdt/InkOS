import { liveQuery } from 'dexie';
import { inkDb, openGuestInkDb, type InkOSDB } from '../db/inkDb';
import { forEachTargetRow, readWorkspaceDocuments, workspaceContentScope } from '../db/workspaceContent';
import { bindCollabRoom, useCollabStore } from '../store/collabStore';
import { flushLibrary, loadWorkspaceDocuments, refreshLibrary } from '../store/library';
import { defaultReadingState } from '../store/libraryState';
import { normalizePageFrame } from '../store/pageFrames';
import { invalidateAnchorPreviewCache } from '../store/spatialLinkPreview';
import { useInkStore, type InkTargetChanges } from '../store/useInkStore';
import { stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import type { CanvasTargetId, InkDocument, SpatialLink, Stroke } from '../types/ink';
import { CollabHttpError, CollabRoomClient, fetchShareBootstrap, getWorkspaceShare,
  type ShareBootstrap, type ShareSummary } from './collabClient';
import { invalidateShareToken, readShareToken } from './collabShareLink';
import { bindRoomP2PTransfer, confirmRoomBlobHashes } from './roomP2pTransfer';
import { documentIdForTarget, type RemoteOperation, type SyncConfig, type SyncOperation, type SyncVersion } from './syncClient';
import { applyRoomOperation, assertWorkspaceSyncAccount, isNewer, isSyncPullCatchingUp, isWorkspaceSyncActive, needsSyncReplay,
  onSyncPullFinished, ownerRoomVersionScope, prepareOwnerRoomOperation, retainRoomNavigation } from './workspaceSync';
import { compactPendingSyncOps, MAX_PENDING_SYNC_OPS, readLatestPendingSyncOps } from './pendingSyncOps';
import { stripSyncOperationLegacyPayload } from './legacySyncPayload';

const contentCollections = ['strokes', 'notes', 'clips', 'images', 'docRefs', 'pageFrames'] as const;
const OWNER_PUMP_DEBOUNCE_MS = 150;
const ROOM_REFRESH_INTERVAL_MS = 16;
const MAX_INCREMENTAL_STROKES = 32;
const MAX_RECENT_AI_BATCHES = 8;

type AiEdit = RemoteOperation & { via: 'mcp'; batchId: string };

function isAiEdit(op: RemoteOperation): op is AiEdit {
  return op.via === 'mcp' && typeof op.batchId === 'string' && op.batchId.trim().length > 0;
}

function incomingRoomOperation(message: RemoteOperation): RemoteOperation {
  const operation = stripSyncOperationLegacyPayload(message);
  const { authorUserId, via, batchId, value } = operation;
  if (operation.collection !== 'strokes' || operation.action !== 'put' || !value || typeof value !== 'object' ||
    (!authorUserId && !via && !batchId)) return operation;

  // The layer filters read the persisted stroke, not the room operation envelope.
  const stroke = { ...value } as Stroke;
  if (typeof authorUserId === 'string' && authorUserId) stroke.authorUserId = authorUserId;
  if (via === 'mcp' || via === 'gui' || via === 'api') stroke.via = via;
  if (typeof batchId === 'string' && batchId.trim()) stroke.batchId = batchId;
  return { ...operation, value: stroke };
}

function allowedDocIds(workspace: InkDocument, documents: InkDocument[]): Set<string> {
  const resourceIds = new Set(workspace.workspace?.resources?.map(({ docId }) => docId));
  return new Set([workspace.id, ...documents.filter((doc) => doc.trashedAt == null &&
    (doc.parentWorkspaceId === workspace.id || resourceIds.has(doc.id))).map(({ id }) => id)]);
}

const blobReferenceFields = new Set(['sha256', 'sourceSha256', 'blobSha256']);
const sha256Pattern = /^[a-f0-9]{64}$/;

function collectBlobReferences(value: unknown, hashes: Set<string>) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (blobReferenceFields.has(key) && typeof child === 'string' && sha256Pattern.test(child)) {
      hashes.add(child);
    } else {
      collectBlobReferences(child, hashes);
    }
  }
}

async function workspaceBlobHashes(db: InkOSDB, workspaceId: string): Promise<Set<string>> {
  return db.transaction('r', [db.documents, db.images, db.clips], async () => {
    const documents = await readWorkspaceDocuments(workspaceId, db);
    const workspace = documents.find((doc) => doc.id === workspaceId && doc.trashedAt == null);
    const hashes = new Set<string>();
    if (!workspace) return hashes;
    const docIds = allowedDocIds(workspace, documents);
    for (const doc of documents) {
      if (docIds.has(doc.id) && doc.sourceSha256 && sha256Pattern.test(doc.sourceSha256)) hashes.add(doc.sourceSha256);
    }
    const scope = workspaceContentScope(workspace.id, documents.filter((doc) => docIds.has(doc.id)), workspace);
    const collect = (record: { targetId: CanvasTargetId; deleted?: unknown }) => {
      if (record.deleted !== true && docIds.has(documentIdForTarget(record.targetId))) collectBlobReferences(record, hashes);
    };
    await forEachTargetRow(db.images, scope, collect);
    await forEachTargetRow(db.clips, scope, collect);
    return hashes;
  });
}

function confirmOperationBlobs(workspaceId: string, operation?: SyncOperation) {
  if (operation?.action !== 'put') return;
  const hashes = new Set<string>();
  if (operation.collection === 'documents') {
    const hash = (operation.value as Partial<InkDocument> | undefined)?.sourceSha256;
    if (hash && sha256Pattern.test(hash)) hashes.add(hash);
  } else if (operation.collection === 'images' || operation.collection === 'clips') {
    collectBlobReferences(operation.value, hashes);
  }
  if (hashes.size) confirmRoomBlobHashes(workspaceId, hashes);
}

function allowedLink(link: SpatialLink, workspaceId: string, docIds: Set<string>): boolean {
  return link.workspaceId === workspaceId && [link.from, link.to].every((anchor) => {
    if (typeof anchor?.docId !== 'string' || typeof anchor.targetId !== 'string') return false;
    if (anchor.kind === 'document') return !!anchor.docId && anchor.targetId === `doc:${anchor.docId}`;
    return docIds.has(anchor.docId) && docIds.has(documentIdForTarget(anchor.targetId));
  });
}

async function roomDocumentIds(db: InkOSDB, workspaceId: string): Promise<Set<string>> {
  const documents = await readWorkspaceDocuments(workspaceId, db);
  const root = documents.find((doc) => doc.id === workspaceId && doc.trashedAt == null);
  return root ? allowedDocIds(root, documents) : new Set();
}

async function operationAllowed(db: InkOSDB, workspaceId: string, op: SyncOperation,
  roomIds?: Set<string>): Promise<false | { previousTarget?: CanvasTargetId; target?: CanvasTargetId }> {
  if (!op || typeof op.opId !== 'string' || typeof op.documentId !== 'string' || typeof op.entityId !== 'string' ||
    !Number.isFinite(op.timestamp) || !['put', 'delete'].includes(op.action)) return false;
  const value = op.value as { id?: string; targetId?: CanvasTargetId; docId?: string } | undefined;
  if (op.action === 'put' && value?.id !== op.entityId) return false;
  if (op.collection === 'pageFrames' && op.action === 'put' && (typeof value?.docId !== 'string' || !value.docId)) return false;
  if (op.collection === 'spatialLinks' && op.documentId !== workspaceId) return false;
  const link = op.collection === 'spatialLinks' && op.action === 'put' ? op.value as SpatialLink : undefined;
  const referenced = new Set([op.documentId]);
  if (link) {
    if (link.workspaceId !== workspaceId) return false;
    for (const anchor of [link.from, link.to]) {
      if (typeof anchor?.docId !== 'string' || typeof anchor.targetId !== 'string') return false;
      if (anchor.kind === 'document') continue;
      referenced.add(anchor.docId);
      referenced.add(documentIdForTarget(anchor.targetId));
    }
  }
  let docIds = roomIds;
  if (!docIds) {
    const root = await db.documents.get(workspaceId);
    if (!root || root.trashedAt != null) return false;
    referenced.delete(workspaceId);
    const documents = referenced.size ? await db.documents.bulkGet([...referenced]) : [];
    docIds = allowedDocIds(root, documents.filter((doc): doc is InkDocument => doc !== undefined));
  }
  if (!docIds.has(op.documentId)) return false;
  switch (op.collection) {
    case 'documents':
      if (op.entityId !== op.documentId) return false;
      if (op.action === 'delete') return op.entityId !== workspaceId ? {} : false;
      const document = value as InkDocument;
      const parentAllowed = !document.parentWorkspaceId || document.parentWorkspaceId === workspaceId;
      const permitted = op.entityId === workspaceId ? document.trashedAt == null && !document.parentWorkspaceId : parentAllowed;
      return permitted ? {} : false;
    case 'spatialLinks': {
      const current = await db.spatialLinks.get(op.entityId);
      const permitted = (!current || current.workspaceId === workspaceId) && (!link || allowedLink(link, workspaceId, docIds));
      return permitted ? {} : false;
    }
    case 'strokes': case 'notes': case 'clips': case 'images': case 'docRefs': case 'pageFrames': {
      const current = await db[op.collection].get(op.entityId);
      const target = value?.targetId;
      if (current && documentIdForTarget(current.targetId) !== op.documentId) return false;
      if (op.action === 'delete') return { previousTarget: current?.targetId };
      if (typeof target !== 'string' || documentIdForTarget(target) !== op.documentId) return false;
      return { previousTarget: current?.targetId, target };
    }
    default: return false;
  }
}

function preserveGuestNavigation(document: InkDocument, current?: InkDocument): InkDocument {
  return retainRoomNavigation({ ...document, trashedAt: null, coverDataUrl: null,
    syncState: 'synced', syncError: undefined, readingState: { ...defaultReadingState, ...document.readingState } }, current);
}

async function writeGuestBootstrap(db: InkOSDB, bootstrap: ShareBootstrap, replace: boolean) {
  const { workspace } = bootstrap;
  if (workspace.id !== bootstrap.share.workspaceId || workspace.trashedAt != null || workspace.parentWorkspaceId) {
    throw new Error('共享工作区数据无效');
  }
  const ids = allowedDocIds(workspace, bootstrap.documents);
  const documents = new Map(bootstrap.documents.filter((doc) => ids.has(doc.id) && doc.trashedAt == null).map((doc) => [doc.id, doc]));
  documents.set(workspace.id, workspace);
  await db.transaction('rw', [db.documents, ...contentCollections.map((name) => db[name]), db.spatialLinks, db.syncVersions, db.syncOps], async () => {
    const pending = replace ? await readLatestPendingSyncOps(db.syncOps) : [];
    const local = new Map<string, InkDocument>();
    if (replace) {
      const navigationIds = new Set(documents.keys());
      for (const op of pending) if (op.collection === 'documents' && op.action === 'put') navigationIds.add(op.entityId);
      for (const doc of await db.documents.bulkGet([...navigationIds])) if (doc) local.set(doc.id, doc);
    }
    const scope = 'guest';
    if (replace) {
      await Promise.all([db.documents.clear(), ...contentCollections.map((name) => db[name].clear()),
        db.spatialLinks.clear(), db.syncVersions.clear()]);
    }
    const activeIds = new Map<string, Set<string>>([
      ['documents', new Set(documents.keys())],
      ...contentCollections.map((name): [string, Set<string>] => [name, new Set((bootstrap[name] ?? []).map((row) => row.id))]),
      ['spatialLinks', new Set(bootstrap.spatialLinks.map((row) => row.id))],
    ]);
    const versionRecords: SyncVersion[] = [];
    for (const [collection, entities] of Object.entries(bootstrap.versions ?? {})) {
      for (const [entityId, metadata] of Object.entries(entities ?? {})) {
        if (!Number.isFinite(metadata.timestamp) || typeof metadata.opId !== 'string' ||
          (metadata.documentId && !ids.has(metadata.documentId))) continue;
        const key = `${scope}:${collection}:${entityId}`;
        versionRecords.push({ key, timestamp: metadata.timestamp, opId: metadata.opId,
          documentId: metadata.documentId, deleted: !activeIds.get(collection)?.has(entityId) });
      }
    }
    if (replace) await db.syncVersions.bulkPut(versionRecords);
    else {
      const existing = await db.syncVersions.bulkGet(versionRecords.map((version) => version.key));
      await db.syncVersions.bulkPut(versionRecords.filter((version, index) => isNewer(version, existing[index])));
    }
    await db.documents.bulkPut([...documents.values()].map((document) => preserveGuestNavigation(document, local.get(document.id))));
    await db.strokes.bulkPut(bootstrap.strokes.filter((row) => ids.has(documentIdForTarget(row.targetId)))
      .map(stripLegacyTranscriptionStrokeIds));
    await db.notes.bulkPut(bootstrap.notes.filter((row) => ids.has(documentIdForTarget(row.targetId))));
    await db.clips.bulkPut(bootstrap.clips.filter((row) => ids.has(documentIdForTarget(row.targetId))));
    await db.images.bulkPut(bootstrap.images.filter((row) => ids.has(documentIdForTarget(row.targetId))));
    await db.docRefs.bulkPut((bootstrap.docRefs ?? []).filter((row) => ids.has(documentIdForTarget(row.targetId))));
    await db.pageFrames.bulkPut((bootstrap.pageFrames ?? []).filter((row) => typeof row.id === 'string' && row.id &&
      typeof row.docId === 'string' && row.docId && typeof row.targetId === 'string' && ids.has(documentIdForTarget(row.targetId)))
      .map(normalizePageFrame));
    await db.spatialLinks.bulkPut(bootstrap.spatialLinks.filter((row) => allowedLink(row, workspace.id, ids)));
    for (const rawOp of pending) {
      const op = stripSyncOperationLegacyPayload(rawOp);
      if (!await operationAllowed(db, workspace.id, op)) continue;
      const key = `${scope}:${op.collection}:${op.entityId}`;
      const previous = await db.syncVersions.get(key);
      if (!isNewer(op, previous)) {
        await db.syncOps.delete(op.opId);
        continue;
      }
      switch (op.collection) {
        case 'documents':
          if (op.action === 'put') await db.documents.put(preserveGuestNavigation(op.value as InkDocument, local.get(op.entityId)));
          else await db.documents.delete(op.entityId);
          break;
        case 'strokes': case 'notes': case 'clips': case 'images': case 'docRefs': case 'pageFrames': case 'spatialLinks': {
          const table = db[op.collection];
          if (op.action === 'put') {
            const value = op.collection === 'strokes' ? stripLegacyTranscriptionStrokeIds(op.value as never) : op.value;
            await table.put(value as never);
          }
          else await table.delete(op.entityId);
          break;
        }
      }
      await db.syncVersions.put({ key, timestamp: op.timestamp, opId: op.opId });
    }
  });
  return documents;
}

interface GuestRoomSync {
  fetchBootstrap(): Promise<ShareBootstrap>;
  replaceBootstrap(bootstrap: ShareBootstrap): Promise<void>;
  prepare(operation: SyncOperation): SyncOperation;
  didApply(operation: SyncOperation): void;
}

function bindOperationBridge(client: CollabRoomClient, db: InkOSDB, workspaceId: string, scope: Promise<string>,
  owner?: SyncConfig, guest?: GuestRoomSync) {
  let active = true;
  let ready = false;
  let work = Promise.resolve();
  let pumpQueued = false;
  let waitingForCapacity = false;
  let pumpTimer: ReturnType<typeof setTimeout> | undefined;
  let documentsRevision = 0;
  let minCursor = 0;
  let hydratedCursor: number | undefined;
  let hasCurrentBundle = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let incoming: RemoteOperation[] | undefined;
  const aiEntitiesByBatch = new Map<string, Set<string>>();
  const refreshTargets = new Map<typeof contentCollections[number], Set<CanvasTargetId>>();
  let refreshLinks = false;
  const acknowledged = new Set<string>();
  const rejected = new Set<string>();
  const sent = new Map<string, SyncOperation>();
  const seenOpIds = new Set<string>();
  async function refreshRoomContent() {
    refreshTimer = undefined;
    if (!active || inkDb !== db || (!refreshTargets.size && !refreshLinks)) return;
    const targets = new Set<CanvasTargetId>();
    const targetsByCollection: InkTargetChanges = {};
    for (const [collection, changed] of refreshTargets) {
      targetsByCollection[`${collection}ByTarget`] = changed;
      for (const target of changed) targets.add(target);
    }
    if (await useInkStore.getState().refreshWindowContent([...targets], refreshLinks ? [workspaceId] : [],
      () => active && inkDb === db, targetsByCollection)) {
      refreshTargets.clear();
      refreshLinks = false;
    } else scheduleRoomRefresh();
  }
  function scheduleRoomRefresh() {
    if (!active || refreshTimer !== undefined || (!refreshTargets.size && !refreshLinks)) return;
    refreshTimer = setTimeout(() => enqueue(refreshRoomContent), ROOM_REFRESH_INTERVAL_MS);
  }
  function enqueue(action: () => Promise<void>) {
    incoming = undefined;
    const task = work.then(() => active ? action() : undefined);
    work = task.catch((err) => { console.warn('[collab] bridge task error', err); });
    return task;
  }
  function setCursor(cursor: number) {
    minCursor = cursor;
    client.setCursor(cursor);
  }
  async function replaceBootstrap(bootstrap: ShareBootstrap) {
    if (!active || !guest) return;
    await guest.replaceBootstrap(bootstrap);
    if (active) setCursor(bootstrap.cursor);
  }
  async function reloadGuest() {
    if (!guest || !active) return;
    clearTimeout(retryTimer);
    try {
      await replaceBootstrap(await guest.fetchBootstrap());
    } catch (error) {
      if (!active) return;
      if (error instanceof CollabHttpError && [401, 404].includes(error.status)) {
        client.close(error.status === 401 ? 'unauthorized' : 'unavailable');
      } else {
        const retryMs = error instanceof CollabHttpError ? (error.retryAfter ?? 3) * 1000 : 3000;
        retryTimer = setTimeout(() => enqueue(reloadGuest), Math.max(1000, retryMs));
      }
    }
  }
  async function rejectGuestOp(opId: string, message: string) {
    const count = await db.syncOps.where('opId').equals(opId).delete();
    if (!count || !active) return;
    useCollabStore.setState({ operationNotice: message });
    await reloadGuest();
  }
  function pump() {
    if (!active || !ready) return;
    if (!owner) {
      queuePump();
      return;
    }
    clearTimeout(pumpTimer);
    pumpTimer = setTimeout(queuePump, OWNER_PUMP_DEBOUNCE_MS);
  }
  const unsubscribePull = owner ? onSyncPullFinished(pump) : () => undefined;
  function queuePump() {
    if (!active || !ready || pumpQueued) return;
    clearTimeout(pumpTimer);
    pumpQueued = true;
    enqueue(async () => {
      pumpQueued = false;
      if (!canPump()) return;
      waitingForCapacity = !client.canSendOp();
      if (waitingForCapacity) return;
      const revision = documentsRevision;
      const pending = await db.transaction('r', [db.documents, db.syncOps], async () => {
        if (owner && (await db.syncOps.count()) > MAX_PENDING_SYNC_OPS) return undefined;
        const docIds = await roomDocumentIds(db, workspaceId);
        const rows = docIds.size ? await readLatestPendingSyncOps(db.syncOps, [...docIds]) : [];
        return { docIds, rows };
      });
      if (!active || !ready) return;
      if (!pending) {
        if (!isWorkspaceSyncActive(db)) {
          await compactPendingSyncOps(db.syncOps, db.kv);
        }
        pump();
        return;
      }
      if (owner) await assertWorkspaceSyncAccount(owner);
      // The documentId index groups rows by document. Restore their persisted enqueue order.
      pending.rows.sort(({ opId: a }, { opId: b }) => {
        if (a === b) return 0;
        return a < b ? -1 : 1;
      });
      for (const operation of pending.rows) {
        if (!canPump() || revision !== documentsRevision) break;
        const ownerDocument = owner && operation.collection === 'documents';
        if (ownerDocument && (isSyncPullCatchingUp() || await needsSyncReplay(await scope))) continue;
        if (sent.has(operation.opId) || acknowledged.has(operation.opId) || rejected.has(operation.opId)) {
          seenOpIds.add(operation.opId);
          continue;
        }
        waitingForCapacity = !client.canSendOp();
        if (waitingForCapacity) break;
        if (!await operationAllowed(db, workspaceId, operation, pending.docIds)) {
          seenOpIds.add(operation.opId);
          continue;
        }
        let outgoing: SyncOperation;
        try {
          outgoing = owner ? await prepareOwnerRoomOperation(owner, operation) : guest?.prepare(operation) ?? operation;
        } catch {
          // The owner's cloud queue retains operations whose live preparation fails.
          continue;
        }
        if (ownerDocument && (!(await db.syncOps.get(operation.opId)) || await needsSyncReplay(await scope)
          || isSyncPullCatchingUp())) continue;
        if (!canPump() || revision !== documentsRevision) break;
        const result = client.sendOp(outgoing);
        if (result === 'blocked') {
          waitingForCapacity = true;
          break;
        }
        if (result === 'too-large') {
          rejected.add(operation.opId);
          seenOpIds.add(operation.opId);
          if (!owner && operation.collection === 'strokes' && operation.action === 'put') {
            // Even the endpoints can exceed the limit if the stroke has oversized non-point metadata.
            useCollabStore.setState({ operationNotice: '笔画数据超出实时消息限制，已保留在本地待同步队列中。' });
            continue;
          }
          if (!owner) {
            await rejectGuestOp(operation.opId, '这次编辑超出了房间的实时消息大小限制，未能保存。');
            pump();
            break;
          }
          continue;
        }
        sent.set(operation.opId, operation);
        seenOpIds.add(operation.opId);
      }
    });
  }
  function canPump() {
    return active && ready && inkDb === db && (owner !== undefined || useCollabStore.getState().permission === 'edit');
  }
  function recordAiEdits(edits: AiEdit[]) {
    const latest = edits.at(-1);
    if (!latest) return;
    // Keep distinct counts when concurrent batches alternate across WebSocket frames.
    const state = useInkStore.getState();
    const previousSize = state.recentAiBatch?.batchId === latest.batchId
      ? aiEntitiesByBatch.get(latest.batchId)?.size ?? 0 : 0;
    for (const { batchId, collection, entityId } of edits) {
      const entities = aiEntitiesByBatch.get(batchId) ?? new Set<string>();
      entities.add(`${collection}:${entityId}`);
      aiEntitiesByBatch.delete(batchId);
      aiEntitiesByBatch.set(batchId, entities);
    }
    while (aiEntitiesByBatch.size > MAX_RECENT_AI_BATCHES) {
      aiEntitiesByBatch.delete(aiEntitiesByBatch.keys().next().value!);
    }
    const count = aiEntitiesByBatch.get(latest.batchId)!.size - previousSize;
    if (count > 0) state.recordAiBatch({
      batchId: latest.batchId, count, documentId: latest.documentId, timestamp: latest.timestamp,
    });
  }
  async function applyIncoming(batch: readonly RemoteOperation[], fromBundle = false) {
    if (incoming === batch) incoming = undefined;
    if (inkDb !== db) return;
    const incremental = batch.length <= MAX_INCREMENTAL_STROKES && batch.every((op) => op.collection === 'strokes');
    const strokes = new Map<CanvasTargetId, Map<string, Stroke | null>>();
    if (!incremental) await useInkStore.getState().flushPersistence();
    const versionScope = await scope;
    let documentsChanged = false;
    const aiEdits: AiEdit[] = [];
    for (const message of batch) {
      if (!active || inkDb !== db) return;
      if (message.cursor <= minCursor) continue;
      const operation = incomingRoomOperation(message);
      // Only competing edits to this entity need to enter the durable queue before version arbitration.
      const state = useInkStore.getState();
      if (incremental && state.hasUnflushedWorkspaceEdit(workspaceId, 'strokes', operation.entityId)) {
        await state.flushPersistence();
        if (!active || inkDb !== db) return;
      }
      const applying = applyRoomOperation(db, operation, versionScope, !owner,
        () => operationAllowed(db, workspaceId, operation));
      const change = await (fromBundle ? applying : applying.catch(() => false as const));
      if (!change) continue;
      if (isAiEdit(operation)) aiEdits.push(operation);
      const targetId = change.target ?? change.previousTarget;
      if (incremental && targetId && (!change.target || !change.previousTarget || change.target === change.previousTarget)) {
        let changes = strokes.get(targetId);
        if (!changes) strokes.set(targetId, changes = new Map());
        changes.set(operation.entityId, operation.action === 'put' ? operation.value as Stroke : null);
        continue;
      }
      if (operation.collection === 'documents') documentsChanged = true;
      else if (operation.collection === 'spatialLinks') refreshLinks = true;
      else {
        const collection = contentCollections.find((name) => name === operation.collection);
        if (collection) {
          for (const target of [change.previousTarget, change.target]) {
            if (!target) continue;
            let targets = refreshTargets.get(collection);
            if (!targets) refreshTargets.set(collection, targets = new Set());
            targets.add(target);
          }
        }
      }
      confirmOperationBlobs(workspaceId, operation);
      guest?.didApply(operation);
    }
    if (!active || inkDb !== db) return;
    recordAiEdits(aiEdits);
    for (const [targetId, changes] of strokes) {
      if (refreshTargets.get('strokes')?.has(targetId)) continue;
      if (!useInkStore.getState().applyRoomStrokes(workspaceId, targetId, changes)) {
        let targets = refreshTargets.get('strokes');
        if (!targets) refreshTargets.set('strokes', targets = new Set());
        targets.add(targetId);
      }
    }
    scheduleRoomRefresh();
    if (documentsChanged && active && inkDb === db) {
      await refreshLibrary();
      const state = useInkStore.getState();
      if (active && inkDb === db && (state.hydratedWorkspaceIds.includes(workspaceId) ||
        state.hydratingWorkspaceIds.includes(workspaceId))) await state.hydrateWorkspace(workspaceId, { force: true });
    }
  }
  const queue = liveQuery(async () => {
    const count = await db.syncOps.count();
    if (owner && count > MAX_PENDING_SYNC_OPS) return { overflow: true, keys: [], strokeKeys: [] };
    const keys = await db.syncOps.toCollection().primaryKeys();
    // Use the compound index so detecting interactive edits never materializes queued stroke payloads.
    const strokeKeys = owner && keys.length
      ? await db.syncOps.where('[collection+entityId]').between(['strokes'], ['strokes', []]).primaryKeys() : [];
    return { overflow: false, keys, strokeKeys };
  }).subscribe({
    next: ({ overflow, keys, strokeKeys }) => {
      if (!overflow) {
        const keySet = new Set(keys);
        const hasNew = keys.some((id) => !seenOpIds.has(id));
        for (const id of seenOpIds) if (!keySet.has(id)) seenOpIds.delete(id);
        for (const id of acknowledged) if (!keySet.has(id)) acknowledged.delete(id);
        for (const id of rejected) if (!keySet.has(id)) rejected.delete(id);
        if (owner && !hasNew) return;
        if (strokeKeys.some((id) => !seenOpIds.has(id))) {
          queuePump();
          return;
        }
      }
      pump();
    },
    error: () => undefined,
  });
  let documentIds: Set<string> | undefined;
  const documents = liveQuery(() => db.transaction('r', db.documents, () => roomDocumentIds(db, workspaceId))).subscribe({
    next: (ids) => {
      if (documentIds?.size === ids.size && [...ids].every((id) => documentIds?.has(id))) return;
      documentIds = ids;
      documentsRevision += 1;
      pump();
    },
    error: () => undefined,
  });
  const subscriptions = [
    client.on('welcome', ({ cursor, catchUpTruncated }) => {
      hasCurrentBundle = hydratedCursor !== undefined && !catchUpTruncated && cursor !== undefined && cursor >= hydratedCursor;
      hydratedCursor = undefined;
    }),
    client.on('status', ({ status }) => {
      if (status !== 'connected') {
        ready = false;
        waitingForCapacity = false;
        sent.clear();
        seenOpIds.clear();
        clearTimeout(retryTimer);
        clearTimeout(pumpTimer);
        return;
      }
      const reload = !hasCurrentBundle;
      hasCurrentBundle = false;
      enqueue(async () => {
        if (guest && reload) await reloadGuest();
        ready = useCollabStore.getState().connectionStatus === 'connected';
        pump();
      });
    }),
    client.on('send-ready', queuePump),
    client.on('room-config', ({ permission }) => {
      if (permission === 'edit') pump();
    }),
    client.on('op-ack', ({ opId }) => {
      const operation = sent.get(opId);
      if (!operation) return;
      sent.delete(opId);
      acknowledged.add(opId);
      if (owner) {
        confirmOperationBlobs(workspaceId, operation);
        if (waitingForCapacity) pump();
      } else {
        enqueue(async () => {
          let persisted = false;
          try {
            confirmOperationBlobs(workspaceId, operation);
            const version = `${await scope}:${operation.collection}:${operation.entityId}`;
            await db.transaction('rw', [db.syncOps, db.syncVersions], async () => {
              const previous = await db.syncVersions.get(version);
              if (!previous || previous.timestamp < operation.timestamp ||
                (previous.timestamp === operation.timestamp && previous.opId < opId)) {
                await db.syncVersions.put({ key: version, timestamp: operation.timestamp, opId });
              }
              await db.syncOps.delete(opId);
            });
            persisted = true;
          } finally {
            acknowledged.delete(opId);
            if (!persisted || waitingForCapacity) pump();
          }
        });
      }
    }),
    client.on('error', ({ opId }) => {
      if (!opId || !sent.delete(opId)) return;
      rejected.add(opId);
      if (!owner) enqueue(() => rejectGuestOp(opId, '房间未能保存这次编辑，已重新读取共享内容。'));
      if (waitingForCapacity) pump();
    }),
    client.on('op', ({ op }) => {
      if (incoming) {
        incoming.push(op);
        return;
      }
      const batch = [op];
      enqueue(() => applyIncoming(batch));
      incoming = batch;
    }),
  ];
  return {
    setCursor,
    connectFromHydrated(cursor: number) {
      setCursor(cursor);
      hydratedCursor = cursor;
      client.connect();
    },
    applyIncremental(ops: readonly RemoteOperation[]) { return enqueue(() => applyIncoming(ops, true)); },
    replaceBootstrap(bootstrap: ShareBootstrap) { return enqueue(() => replaceBootstrap(bootstrap)); },
    async stop() {
      active = false;
      clearTimeout(retryTimer);
      clearTimeout(refreshTimer);
      clearTimeout(pumpTimer);
      queue.unsubscribe();
      documents.unsubscribe();
      subscriptions.forEach((unsubscribe) => unsubscribe());
      unsubscribePull();
      await work;
    },
  };
}

export function mountOwnerCollabRoom(config: SyncConfig, initialShare: ShareSummary, nickname: string): () => void {
  const db = inkDb;
  const { workspaceId } = initialShare;
  const lifetime = new AbortController();
  let unmount: () => void;
  function connect(share: ShareSummary) {
    const cachedToken = readShareToken(share.id);
    const client = new CollabRoomClient({ ...config, mode: 'owner', shareId: share.id, nickname });
    const detach = bindCollabRoom(client, config.serverUrl, { mode: 'owner', share });
    const stopTransfers = bindRoomP2PTransfer(client, { db, workspaceId, listAllowedBlobHashes: () => workspaceBlobHashes(db, workspaceId),
      iceServers: useInkStore.getState().workspaceSettings.iceServers });
    const bridge = bindOperationBridge(client, db, workspaceId, ownerRoomVersionScope(config), config);
    const unsubscribe = client.on('status', ({ status, reason }) => {
      if (status !== 'closed' || reason === 'unauthorized') return;
      invalidateShareToken(share.id, cachedToken);
      void getWorkspaceShare(config, workspaceId, lifetime.signal).then(({ share: active }) => {
        if (lifetime.signal.aborted) return;
        useCollabStore.getState().setActiveShare(workspaceId, active);
        if (active?.id === share.id && (reason === 'rotated' || reason === 'revoked')) {
          unmount();
          connect(active);
        }
      }).catch(() => undefined);
    });
    unmount = () => { unsubscribe(); stopTransfers(); detach(); void bridge.stop(); };
    client.connect();
  }
  connect(initialShare);
  return () => { lifetime.abort(); unmount(); };
}

interface GuestRoomOptions {
  serverUrl: string;
  token: string;
  sessionToken?: string;
  nickname: string;
  bootstrap: ShareBootstrap;
  signal?: AbortSignal;
}

export interface PreparedGuestRoom {
  connect(cursor: number, source: 'bundle' | 'bootstrap'): void;
  leave(): void;
  replaceBootstrap(bootstrap: ShareBootstrap): Promise<void>;
  applyIncremental(ops: readonly RemoteOperation[]): Promise<void>;
}

let disposeCurrentGuest: (() => Promise<void>) | undefined;
let guestTransition = Promise.resolve();

export async function mountGuestCollabRoom(options: GuestRoomOptions): Promise<() => void> {
  const room = await prepareGuestCollabRoom(options);
  room.connect(options.bootstrap.cursor, 'bootstrap');
  return room.leave;
}

export function prepareGuestCollabRoom(options: GuestRoomOptions & { onSnapshotReady?(): void }): Promise<PreparedGuestRoom> {
  const mount = guestTransition.then(async () => {
    const { serverUrl, token, sessionToken, nickname, bootstrap, signal, onSnapshotReady } = options;
    signal?.throwIfAborted();
    await disposeCurrentGuest?.();
    const store = useInkStore;
    const before = store.getState();
    if (before.hydrated) await before.flushPersistence();
    await flushLibrary();
    const baseline = store.getState();
    const storage = openGuestInkDb();
    const { db } = storage;
    const client = new CollabRoomClient({ mode: 'guest', serverUrl, token, sessionToken, nickname, cursor: bootstrap.cursor });
    let unpin: (() => void) | undefined;
    let detach: (() => void) | undefined;
    let stopTransfers: (() => void) | undefined;
    let bridge: ReturnType<typeof bindOperationBridge> | undefined;
    let disposal: Promise<void> | undefined;
    const lifetime = new AbortController();
    const dispose = () => disposal ??= (async () => {
      lifetime.abort();
      signal?.removeEventListener('abort', release);
      window.removeEventListener('pagehide', pageHidden);
      stopTransfers?.();
      await bridge?.stop();
      if (detach) {
        await store.getState().flushPersistence().catch(() => undefined);
        unpin?.();
        detach();
        store.setState({ ...baseline, hydratingWorkspaceIds: [] });
        invalidateAnchorPreviewCache();
      }
      await storage.dispose().catch(() => undefined);
      if (disposeCurrentGuest === dispose) disposeCurrentGuest = undefined;
    })();
    function release() { void dispose(); }
    function pageHidden(event: PageTransitionEvent) { if (!event.persisted) release(); }
    try {
      let canonicalDocs = await writeGuestBootstrap(db, bootstrap, false);
      signal?.throwIfAborted();
      storage.activate();
      const { workspace } = bootstrap;
      detach = bindCollabRoom(client, serverUrl, { mode: 'guest', share: bootstrap.share, token, sessionToken,
        participants: bootstrap.participants });
      stopTransfers = bindRoomP2PTransfer(client, { db, workspaceId: workspace.id,
        listAllowedBlobHashes: () => workspaceBlobHashes(db, workspace.id) });
      confirmRoomBlobHashes(workspace.id, bootstrap.blobHashes);
      store.setState({
        hydrated: true, hydratedWorkspaceIds: [], hydratingWorkspaceIds: [],
        libraryReady: true, activeTabId: workspace.id, openTabIds: [workspace.id], recentIds: [], folders: [],
        documents: await loadWorkspaceDocuments(), strokesByTarget: {}, notesByTarget: {}, clipsByTarget: {},
        docRefsByTarget: {}, pageFramesByTarget: {}, imagesByTarget: {},
        spatialLinks: [], workspaceSnapshots: [], timeMachinePreview: null, linkingDraft: null,
        undoByTarget: {}, redoByTarget: {}, erasePreviewByTarget: {}, recentAiBatch: null,
        toolSets: store.getInitialState().toolSets,
        workspaceSettings: { ...store.getInitialState().workspaceSettings, serverUrl, syncEnabled: false },
      });
      unpin = store.getState().pinWorkspace(workspace.id);
      if (workspace.toolWheel) store.getState().loadWorkspaceToolWheel(workspace.toolWheel);
      signal?.throwIfAborted();
      onSnapshotReady?.();
      await store.getState().hydrateWorkspace(workspace.id, { force: true });
      signal?.throwIfAborted();
      const operationBridge = bindOperationBridge(client, db, workspace.id, Promise.resolve('guest'), undefined, {
        fetchBootstrap: () => fetchShareBootstrap(serverUrl, token, sessionToken, lifetime.signal),
        async replaceBootstrap(remote) {
          if (remote.workspace.id !== workspace.id || remote.share.id !== bootstrap.share.id) {
            throw new Error('共享工作区数据无效');
          }
          await store.getState().flushPersistence();
          if (lifetime.signal.aborted) return;
          canonicalDocs = await writeGuestBootstrap(db, remote, true);
          if (lifetime.signal.aborted) return;
          await refreshLibrary();
          if (lifetime.signal.aborted) return;
          await store.getState().hydrateWorkspace(workspace.id, { force: true });
          confirmRoomBlobHashes(workspace.id, remote.blobHashes);
        },
        prepare(operation) {
          operation = stripSyncOperationLegacyPayload(operation);
          if (operation.collection !== 'documents' || operation.action !== 'put') return operation;
          const value = retainRoomNavigation(operation.value as InkDocument, canonicalDocs.get(operation.entityId));
          return { ...operation, value: { ...value, coverDataUrl: null, syncState: 'synced', syncError: undefined } };
        },
        didApply(operation) {
          if (operation.collection !== 'documents') return;
          if (operation.action === 'delete') canonicalDocs.delete(operation.entityId);
          else canonicalDocs.set(operation.entityId, operation.value as InkDocument);
        },
      });
      bridge = operationBridge;
      operationBridge.setCursor(bootstrap.cursor);
      disposeCurrentGuest = dispose;
      signal?.addEventListener('abort', release, { once: true });
      window.addEventListener('pagehide', pageHidden);
      return {
        connect(cursor) {
          if (lifetime.signal.aborted) return;
          operationBridge.connectFromHydrated(cursor);
        },
        leave: release,
        replaceBootstrap: operationBridge.replaceBootstrap,
        applyIncremental: operationBridge.applyIncremental,
      } satisfies PreparedGuestRoom;
    } catch (error) {
      await dispose();
      throw error;
    }
  });
  guestTransition = mount.then(() => undefined, () => undefined);
  return mount;
}
