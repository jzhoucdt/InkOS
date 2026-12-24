import { inkDb, personalInkDb } from '../../db/inkDb';
import { accountCacheBlocked, isAccountRecordVisible } from '../../db/accountSessionGuard';
import { withIdbQuotaRetry } from '../../db/idbQuotaGuard';
import { readWorkspaceContent, workspaceContainsTarget, workspaceContentScope } from '../../db/workspaceContent';
import { enqueueLegacyStrokeIdsForCleanup } from '../../db/legacyStrokeCleanup';
import { loadPersonalGlyphBank } from '../../engine/personalGlyphBank';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../../engine/transcriptionFingerprint';
import { pageFrameBitmapKey, previewBitmapCache } from '../../pdf/previewBitmapCache';
import { multiWindowSync } from '../../sync/multiWindowSync';
import { documentIdForTarget, type SyncOperation } from '../../sync/syncClient';
import { putCoalescedSyncOps } from '../../sync/pendingSyncOps';
import { extractInlineImageToBlob } from '../../sync/clipBlobStorage';
import { useCollabStore } from '../collabStore';
import type { updateDocument } from '../library';
import { initialLibrary } from '../libraryState';
import { normalizePageFrame } from '../pageFrames';
import { isPopoutBatchCommitted, markPopoutBatchCommitted, writePopoutInkCheckpoint, type PopoutInkCheckpoint } from '../popoutInkCheckpoint';
import { invalidateAnchorPreviewCache } from '../spatialLinkPreview';
import { BUILT_IN_TOOL_SETS, LAST_ACTIVE_TOOL_WHEEL_KEY } from '../toolSets';
import type { CanvasTargetId, InkDocument, InkPreferences, Stroke, WorkspaceToolWheel } from '../../types/ink';
import {
  editTarget,
  emptyPendingEntities,
  errorMessage,
  groupTargetRows,
  mergePendingRows,
  sameEntity,
  sameValue,
  workspaceIdForDocument,
  type ByTarget,
  type EraseSession,
  type InkCollection,
  type InkGetState,
  type InkSetState,
  type InkStore,
  type InkStoreRuntime,
  type InkTargetChanges,
  type PendingEntities,
  type TargetBatchEdit,
  type TargetRows,
  type WorkspaceCache,
  type WorkspaceCacheEntry,
} from './types';

export const MAX_HYDRATED_WORKSPACES = 2;

const settingsKey = 'settings';
const persistenceDelayMs = 80;

export function createHydrationSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  function workspaceCache(db = inkDb): WorkspaceCache {
    const existing = runtime.workspaceCaches.get(db);
    if (existing) return existing;
    const cache: WorkspaceCache = { entries: new Map(), activeId: null };
    runtime.workspaceCaches.set(db, cache);
    return cache;
  }

  function workspaceEntry(cache: WorkspaceCache, workspaceId: string): WorkspaceCacheEntry {
    const existing = cache.entries.get(workspaceId);
    if (existing) return existing;
    const entry: WorkspaceCacheEntry = { request: 0, pins: 0 };
    cache.entries.set(workspaceId, entry);
    return entry;
  }

  function clearAccountWorkspaceMemory(): void {
    runtime.workspaceCaches.delete(inkDb);
    runtime.contentRevision++;
    runtime.previewRequest++;
    runtime.streamLocalEdits.clear();
    for (const [targetId, session] of runtime.eraseSessions) {
      runtime.discardEraseSession(targetId);
      runtime.resetPublishedErasePreview(targetId, session);
    }
    runtime.targetStrokeIndexes.clear();
    set({
      ...initialLibrary,
      strokesByTarget: {},
      notesByTarget: {},
      clipsByTarget: {},
      docRefsByTarget: {},
      pageFramesByTarget: {},
      imagesByTarget: {},
      undoByTarget: {},
      redoByTarget: {},
      workspaceUndoById: {},
      workspaceRedoById: {},
      selectionByTarget: {},
      erasePreviewByTarget: {},
      spatialLinks: [],
      linkingDraft: null,
      reboxingLink: null,
      workspaceSnapshots: [],
      timeMachinePreview: null,
      timeMachineOpen: false,
      hydratedWorkspaceIds: [],
      hydratingWorkspaceIds: [],
      activePdfName: null,
      activePdfDocId: null,
      scratchpadPinnedPageId: null,
      pdfPageCount: 0,
      pdfCurrentPage: 1,
      pdfJumpRequest: null,
      navHistory: [],
      pendingRemoteHandoff: null,
      recentAiBatch: null,
      isSharedWorkspace: false,
      workspaceOwnerUserId: null,
      lastToolWheelBeforePreset: null,
      lastActiveToolWheel: null,
      ...runtime.resetToolWheelState(),
    });
    invalidateAnchorPreviewCache();
  }

  function discardPrivatePendingEdits(localIds: ReadonlySet<string>): void {
    for (const [key, op] of runtime.pendingOps) {
      if (localIds.has(op.documentId)) continue;
      runtime.pendingOps.delete(key);
      if (op.collection === 'spatialLinks') runtime.pendingEntities.spatialLinks.delete(op.entityId);
      else if (op.collection === 'toolPresets') runtime.pendingEntities.toolSets.delete(op.entityId);
      else if (['strokes', 'notes', 'clips', 'docRefs', 'pageFrames', 'images'].includes(op.collection)) {
        const collection = `${op.collection}ByTarget` as InkCollection;
        runtime.pendingEntities[collection].delete(op.entityId);
      }
    }
    for (const target of runtime.pendingTargets) if (!localIds.has(documentIdForTarget(target))) runtime.pendingTargets.delete(target);
    for (const [id, clip] of runtime.pendingClipCreations) {
      if (!localIds.has(documentIdForTarget(clip.targetId))) runtime.pendingClipCreations.delete(id);
    }
    for (const id of runtime.pendingLinkWorkspaces) if (!localIds.has(id)) runtime.pendingLinkWorkspaces.delete(id);
    runtime.pendingToolWheel = undefined;
  }

  function hasPendingRoomStroke(): boolean {
    const { connectionStatus, workspaceId } = useCollabStore.getState();
    if (connectionStatus !== 'connected' || !workspaceId || !runtime.pendingEntities.strokesByTarget.size) return false;
    const scope = workspaceContentScope(workspaceId, get().documents);
    for (const op of runtime.pendingOps.values()) {
      if (op.collection === 'strokes' && scope.docIds.has(op.documentId)) return true;
    }
    return false;
  }

  function schedulePersistence(): void {
    clearTimeout(runtime.timer);
    if (hasPendingRoomStroke()) {
      runtime.timer = undefined;
      // The existing single writer drains edits made during a write and retries failed batches on the next flush.
      void flushInkOnly().catch(() => undefined);
      return;
    }
    runtime.timer = setTimeout(() => {
      runtime.timer = undefined;
      void get().flushPersistence().catch(() => undefined);
    }, persistenceDelayMs);
  }

  function saveDocumentPatch(docId: string, patch: Parameters<typeof updateDocument>[1], staged?: Partial<InkStore>): void {
    const documents = staged?.documents ?? get().documents;
    const doc = documents.find(({ id }) => id === docId);
    if (!doc) return;
    void runtime.library.updateDocument(docId, patch, true, staged && {
      current: doc,
      update: (next) => { staged.documents = documents.map((entry) => entry === doc ? next : entry); },
    }).catch(() => undefined);
  }

  function hydrateFromDb(): Promise<void> {
    if (get().hydrated) return Promise.resolve();
    const db = inkDb;
    const cache = workspaceCache(db);
    if (cache.metadataInFlight) return cache.metadataInFlight;
    cache.metadataInFlight = (async () => {
      try {
        const [[settings, lastWheel, toolSets]] = await Promise.all([
          db.transaction('r', [db.kv, db.toolSets], () => Promise.all([
            db.kv.get(settingsKey),
            db.kv.get(LAST_ACTIVE_TOOL_WHEEL_KEY),
            db.toolSets.toArray(),
          ])),
          loadPersonalGlyphBank().catch(() => undefined),
        ]);
        if (inkDb !== db || runtime.workspaceCaches.get(db) !== cache) return;
        const persisted = settings?.value as Partial<InkPreferences> | undefined;
        const persistedWheel = lastWheel?.value as WorkspaceToolWheel | undefined;
        set(runtime.buildHydratedPreferences(persisted, persistedWheel, toolSets));
      } catch (error) {
        if (inkDb === db && runtime.workspaceCaches.get(db) === cache) set({ persistenceError: errorMessage(error) });
        throw error;
      }
    })().finally(() => { cache.metadataInFlight = undefined; });
    return cache.metadataInFlight;
  }

  async function readAfterConcurrentWrites<T>(read: () => Promise<T>, isCurrent: () => boolean, apply: (rows: T) => void): Promise<void> {
    // A flush takes rows out of the pending maps before the write commits.
    while (isCurrent()) {
      const revision = runtime.contentRevision;
      const rows = await read();
      const writing = runtime.flushInFlight;
      if (!writing && revision === runtime.contentRevision) {
        if (isCurrent()) apply(rows);
        return;
      }
      await writing;
    }
  }

  function otherWorkspaceContainsTarget(cache: WorkspaceCache, workspaceId: string, target: CanvasTargetId): boolean {
    return get().hydratedWorkspaceIds.some((otherId) => {
      if (otherId === workspaceId) return false;
      const other = cache.entries.get(otherId);
      return other?.targets?.has(target) || (other?.scope && workspaceContainsTarget(other.scope, target));
    });
  }

  function applyWorkspaceContent(
    workspaceId: string,
    cache: WorkspaceCache,
    entry: WorkspaceCacheEntry,
    data: Awaited<ReturnType<typeof readWorkspaceContent>>,
    makeRecent: boolean,
  ): void {
    const state = get();
    const firstLoad = !state.hydratedWorkspaceIds.includes(workspaceId);
    const belongs = (target: CanvasTargetId) => workspaceContainsTarget(data.scope, target)
      || Boolean(entry.remoteDocumentIds?.has(documentIdForTarget(target)));
    const shouldReplace = (target: CanvasTargetId) => belongs(target)
      || ((entry.targets?.has(target) || (entry.scope && workspaceContainsTarget(entry.scope, target)))
        && !otherWorkspaceContainsTarget(cache, workspaceId, target));
    const targets = new Set<CanvasTargetId>();
    function reconcile<T extends TargetRows>(
      rows: T[],
      local: ByTarget<T>,
      pending: Map<string, T | null>,
      remote?: Map<string, T | null>,
    ) {
      const overlay = remote?.size ? new Map([...remote, ...pending]) : pending;
      const grouped = groupTargetRows(mergePendingRows(rows, overlay).filter(({ targetId }) => belongs(targetId)));
      const prefixLengths: Record<CanvasTargetId, number> = {};
      const items = { ...local };
      for (const target of Object.keys(local) as CanvasTargetId[]) {
        if (shouldReplace(target)) delete items[target];
      }
      for (const [key, fromDisk] of Object.entries(grouped)) {
        const target = key as CanvasTargetId;
        targets.add(target);
        const previous = local[target];
        if (!previous?.length) {
          items[target] = fromDisk;
          continue;
        }
        const byId = new Map(fromDisk.map((row) => [row.id, row]));
        const sameRows = previous.length === fromDisk.length
          && previous.every((row) => sameEntity(row, byId.get(row.id)));
        if (sameRows) {
          items[target] = previous;
        } else if (firstLoad) {
          // Existing local undo positions describe the already-visible tail.
          const existing = previous.flatMap((row) => {
            const stored = byId.get(row.id);
            if (!stored) return [];
            byId.delete(row.id);
            return [sameEntity(row, stored) ? row : stored];
          });
          prefixLengths[target] = byId.size;
          items[target] = [...byId.values(), ...existing];
        } else {
          const previousRows = new Map(previous.map((row) => [row.id, row]));
          items[target] = fromDisk.map((row) => {
            const before = previousRows.get(row.id);
            return before && sameEntity(before, row) ? before : row;
          });
        }
      }
      return { items, prefixLengths };
    }
    const pendingStrokes = new Map([...runtime.pendingEntities.strokesByTarget].map(([id, stroke]) =>
      [id, stroke ? stripLegacyTranscriptionStrokeIds(stroke) : null]));
    const remote = entry.remoteRows;
    const strokes = reconcile(data.strokes.map(stripLegacyTranscriptionStrokeIds), state.strokesByTarget, pendingStrokes, remote?.strokesByTarget);
    const notes = reconcile(data.notes, state.notesByTarget, runtime.pendingEntities.notesByTarget, remote?.notesByTarget);
    const clips = reconcile(data.clips, state.clipsByTarget, runtime.pendingEntities.clipsByTarget, remote?.clipsByTarget);
    const docRefs = reconcile(data.docRefs, state.docRefsByTarget, runtime.pendingEntities.docRefsByTarget, remote?.docRefsByTarget);
    const pageFrames = reconcile(data.pageFrames, state.pageFramesByTarget, runtime.pendingEntities.pageFramesByTarget, remote?.pageFramesByTarget);
    const images = reconcile(data.images, state.imagesByTarget, runtime.pendingEntities.imagesByTarget, remote?.imagesByTarget);
    const content = {
      strokesByTarget: strokes.items,
      notesByTarget: notes.items,
      clipsByTarget: clips.items,
      docRefsByTarget: docRefs.items,
      pageFramesByTarget: pageFrames.items,
      imagesByTarget: images.items,
    };
    const prefixLengths = {
      strokesByTarget: strokes.prefixLengths,
      notesByTarget: notes.prefixLengths,
      clipsByTarget: clips.prefixLengths,
      docRefsByTarget: docRefs.prefixLengths,
      imagesByTarget: images.prefixLengths,
      pageFramesByTarget: pageFrames.prefixLengths,
    };
    const unchanged = (target: CanvasTargetId) => (Object.keys(content) as InkCollection[])
      .every((key) => state[key][target] === content[key][target]);
    function validHistory(history: Record<string, TargetBatchEdit[][]>, targetScoped: boolean) {
      if (firstLoad) return runtime.rebaseHistory(history, prefixLengths, targetScoped);
      return Object.fromEntries(Object.entries(history)
        .filter(([target]) => !targetScoped || unchanged(target as CanvasTargetId))
        .map(([key, batches]) => [key, batches.filter((batch) => batch.every((edit) => {
          const target = editTarget(edit);
          return !target || unchanged(target);
        }))]));
    }
    const workspaceLinks = mergePendingRows(data.spatialLinks, remote?.spatialLinks.size
      ? new Map([...remote.spatialLinks, ...runtime.pendingEntities.spatialLinks]) : runtime.pendingEntities.spatialLinks)
      .filter((link) => link.workspaceId === workspaceId);
    entry.scope = data.scope;
    entry.targets = targets;
    set({
      ...content,
      spatialLinks: [...state.spatialLinks.filter((link) => link.workspaceId !== workspaceId), ...workspaceLinks],
      undoByTarget: validHistory(state.undoByTarget, true),
      redoByTarget: validHistory(state.redoByTarget, true),
      workspaceUndoById: validHistory(state.workspaceUndoById, false),
      workspaceRedoById: validHistory(state.workspaceRedoById, false),
      hydratedWorkspaceIds: makeRecent || firstLoad
        ? [...state.hydratedWorkspaceIds.filter((id) => id !== workspaceId), workspaceId] : state.hydratedWorkspaceIds,
    });
    invalidateAnchorPreviewCache();
  }

  function loadWorkspace(workspaceId: string, cache: WorkspaceCache, entry: WorkspaceCacheEntry, makeRecent: boolean): Promise<void> {
    const db = inkDb;
    const isCurrent = () => inkDb === db && runtime.workspaceCaches.get(db) === cache && cache.entries.get(workspaceId) === entry;
    const task = Promise.resolve(entry.inFlight).catch(() => undefined).then(async () => {
      if (!isCurrent() || entry.deleted) return;
      if (!get().hydrated) await hydrateFromDb();
      if (db === personalInkDb) {
        if (accountCacheBlocked()) return;
        const document = await db.documents.get(workspaceId);
        if (document && !isAccountRecordVisible(document, get().workspaceSettings)) return;
      }
      await readAfterConcurrentWrites(
        () => readWorkspaceContent(workspaceId, db, db === inkDb ? get().documents : undefined),
        () => isCurrent() && !entry.deleted,
        (data) => applyWorkspaceContent(workspaceId, cache, entry, data, makeRecent),
      );
    }).finally(() => {
      if (entry.inFlight !== task) return;
      entry.inFlight = undefined;
      if (isCurrent()) set((state) => ({ hydratingWorkspaceIds: state.hydratingWorkspaceIds.filter((id) => id !== workspaceId) }));
    });
    entry.inFlight = task;
    if (!get().hydratingWorkspaceIds.includes(workspaceId)) {
      set((state) => ({ hydratingWorkspaceIds: [...state.hydratingWorkspaceIds, workspaceId] }));
    }
    return task;
  }

  async function hydrateWorkspace(workspaceId: string, options?: { force?: boolean; protectWorkspaceIds?: readonly string[] }): Promise<void> {
    const cache = workspaceCache();
    const entry = workspaceEntry(cache, workspaceId);
    entry.request++;
    if (entry.deleted) return;
    if (!options?.force && get().hydratedWorkspaceIds.includes(workspaceId)) {
      set((state) => ({ hydratedWorkspaceIds: [...state.hydratedWorkspaceIds.filter((id) => id !== workspaceId), workspaceId] }));
    } else if (!options?.force && entry.inFlight) {
      await entry.inFlight;
    } else {
      await loadWorkspace(workspaceId, cache, entry, true);
    }
    await enforceWorkspaceLimit(cache, workspaceId, options?.protectWorkspaceIds);
  }

  function otherWorkspaceReferencesDoc(
    cache: WorkspaceCache,
    workspaceId: string,
    docId: string,
    documents: readonly InkDocument[],
  ): boolean {
    return get().hydratedWorkspaceIds.some((otherId) => {
      if (otherId === workspaceId) return false;
      const other = cache.entries.get(otherId);
      return Boolean(other?.scope?.docIds.has(docId) || workspaceContentScope(otherId, documents).docIds.has(docId));
    });
  }

  async function evictWorkspace(
    workspaceId: string,
    options?: { deleted?: boolean; documents?: readonly InkDocument[] },
    onlyIfOverLimit = false,
  ): Promise<void> {
    const db = inkDb;
    const cache = workspaceCache(db);
    const entry = workspaceEntry(cache, workspaceId);
    const request = entry.request;
    if (options?.deleted) entry.deleted = true;
    await get().flushPersistence();
    if (inkDb !== db || runtime.workspaceCaches.get(db) !== cache || cache.entries.get(workspaceId) !== entry) return;
    const state = get();
    if (!options?.deleted && (entry.deleted || cache.activeId === workspaceId || entry.pins || entry.inFlight || entry.request !== request
      || (onlyIfOverLimit && state.hydratedWorkspaceIds.length <= MAX_HYDRATED_WORKSPACES))) return;

    const scope = workspaceContentScope(workspaceId, options?.documents ?? state.documents);
    const belongs = (target: CanvasTargetId) => entry.targets?.has(target)
      || (entry.scope && workspaceContainsTarget(entry.scope, target)) || workspaceContainsTarget(scope, target);
    if ([...runtime.pendingTargets].some(belongs) || runtime.pendingLinkWorkspaces.has(workspaceId)
      || (!options?.deleted && [...runtime.eraseSessions.keys()].some(belongs))) return;

    const remove = (target: CanvasTargetId) => belongs(target) && !otherWorkspaceContainsTarget(cache, workspaceId, target);
    function withoutWorkspace<T>(items: Record<string, T>): Record<string, T> {
      return Object.fromEntries(Object.entries(items).filter(([target]) => !remove(target as CanvasTargetId)));
    }
    function withoutWorkspaceHistory(history: Record<string, TargetBatchEdit[][]>, targetScoped: boolean) {
      return Object.fromEntries(Object.entries(targetScoped ? withoutWorkspace(history) : history)
        .filter(([key]) => targetScoped || key !== workspaceId)
        .map(([key, batches]) => [key, batches.filter((batch) => batch.every((edit) => {
          if (edit.collection === 'workspace') return edit.workspaceId !== workspaceId;
          if (edit.collection === 'layers' || edit.collection === 'pdfPages') {
            return !edit.docId || workspaceIdForDocument(state.documents, edit.docId) !== workspaceId;
          }
          const target = editTarget(edit);
          return (!target || !remove(target)) && (edit.collection !== 'spatialLinks'
            || [...edit.inserted, ...edit.removed].every(({ entity }) => entity.workspaceId !== workspaceId));
        }))]));
    }
    const removedSessions = new Map<CanvasTargetId, EraseSession>();
    for (const [target, session] of runtime.eraseSessions) {
      if (!remove(target)) continue;
      runtime.discardEraseSession(target);
      removedSessions.set(target, session);
    }
    for (const target of [...runtime.targetStrokeIndexes.keys()]) {
      if (remove(target)) runtime.targetStrokeIndexes.delete(target);
    }
    cache.entries.delete(workspaceId);
    set({
      strokesByTarget: withoutWorkspace(state.strokesByTarget),
      notesByTarget: withoutWorkspace(state.notesByTarget),
      clipsByTarget: withoutWorkspace(state.clipsByTarget),
      docRefsByTarget: withoutWorkspace(state.docRefsByTarget),
      pageFramesByTarget: withoutWorkspace(state.pageFramesByTarget),
      imagesByTarget: withoutWorkspace(state.imagesByTarget),
      undoByTarget: withoutWorkspaceHistory(state.undoByTarget, true),
      redoByTarget: withoutWorkspaceHistory(state.redoByTarget, true),
      workspaceUndoById: withoutWorkspaceHistory(state.workspaceUndoById, false),
      workspaceRedoById: withoutWorkspaceHistory(state.workspaceRedoById, false),
      selectionByTarget: withoutWorkspace(state.selectionByTarget),
      erasePreviewByTarget: withoutWorkspace(state.erasePreviewByTarget),
      spatialLinks: state.spatialLinks.filter((link) => link.workspaceId !== workspaceId),
      hydratedWorkspaceIds: state.hydratedWorkspaceIds.filter((id) => id !== workspaceId),
      hydratingWorkspaceIds: state.hydratingWorkspaceIds.filter((id) => id !== workspaceId),
    });
    for (const [target, session] of removedSessions) runtime.resetPublishedErasePreview(target, session);
    const evictedDocIds = new Set(scope.docIds);
    for (const docId of entry.scope?.docIds ?? []) evictedDocIds.add(docId);
    for (const docId of evictedDocIds) {
      if (otherWorkspaceReferencesDoc(cache, workspaceId, docId, state.documents)) continue;
      previewBitmapCache.invalidate(docId);
      previewBitmapCache.invalidate(pageFrameBitmapKey(docId));
    }
    invalidateAnchorPreviewCache();
  }

  async function enforceWorkspaceLimit(cache: WorkspaceCache, current?: string, protectedIds?: readonly string[]): Promise<void> {
    const attempted = new Set<string>();
    while (cache === workspaceCache() && get().hydratedWorkspaceIds.length > MAX_HYDRATED_WORKSPACES) {
      const victim = get().hydratedWorkspaceIds.find((id) => {
        const entry = cache.entries.get(id);
        return id !== current && id !== cache.activeId && !protectedIds?.includes(id)
          && !entry?.pins && !entry?.inFlight && !attempted.has(id);
      });
      if (!victim) break;
      attempted.add(victim);
      await evictWorkspace(victim, undefined, true);
    }
  }

  function scheduleWorkspaceLimit(cache: WorkspaceCache): void {
    void enforceWorkspaceLimit(cache).catch((error: unknown) => set({ persistenceError: errorMessage(error) }));
  }

  function setActiveWorkspaceId(workspaceId: string | null): void {
    const cache = workspaceCache();
    if (cache.activeId === workspaceId) return;
    cache.activeId = workspaceId;
    if (workspaceId) workspaceEntry(cache, workspaceId).request++;
    scheduleWorkspaceLimit(cache);
  }

  function pinWorkspace(workspaceId: string): () => void {
    const cache = workspaceCache();
    const entry = workspaceEntry(cache, workspaceId);
    entry.request++;
    entry.pins++;
    let pinned = true;
    return () => {
      if (!pinned) return;
      pinned = false;
      entry.pins--;
      scheduleWorkspaceLimit(cache);
    };
  }

  async function writeBatch(
    entities: PendingEntities,
    preferences: Partial<InkPreferences>,
    ops: Map<string, SyncOperation>,
    migrateSettings: boolean,
    toolWheel?: WorkspaceToolWheel,
    checkpoint?: PopoutInkCheckpoint,
  ): Promise<void> {
    const db = inkDb;
    const imageMetadata = new Map<string, ReturnType<typeof extractInlineImageToBlob>>();
    async function storedImage<T extends { imageDataUrl: string }>(entity: T): Promise<T> {
      const imageDataUrl = typeof entity.imageDataUrl === 'string' ? entity.imageDataUrl : '';
      if (!imageDataUrl.startsWith('data:image/')) return entity;
      let metadata = imageMetadata.get(imageDataUrl);
      if (!metadata) {
        metadata = extractInlineImageToBlob(imageDataUrl);
        imageMetadata.set(imageDataUrl, metadata);
      }
      return { ...entity, ...(await metadata), imageDataUrl: '' };
    }
    const persistedEntities: PendingEntities = {
      ...entities,
      clipsByTarget: new Map(await Promise.all([...entities.clipsByTarget].map(async ([id, entity]) =>
        [id, entity ? await storedImage(entity) : null] as const))),
      imagesByTarget: new Map(await Promise.all([...entities.imagesByTarget].map(async ([id, entity]) =>
        [id, entity ? await storedImage(entity) : null] as const))),
    };
    const persistedOps = await Promise.all([...ops.values()].map(async (operation) => {
      if ((operation.collection !== 'clips' && operation.collection !== 'images') || operation.action !== 'put' ||
          !operation.value || typeof operation.value !== 'object' || Array.isArray(operation.value)) return operation;
      return { ...operation, value: await storedImage(operation.value as { imageDataUrl: string }) };
    }));
    const tables = [db.strokes, db.notes, db.clips, db.docRefs, db.pageFrames, db.images, db.kv, db.spatialLinks, db.toolSets, db.syncOps].filter(Boolean);
    await db.transaction('rw', tables, async () => {
      if (checkpoint && await isPopoutBatchCommitted(checkpoint)) return false;
      const writes: PromiseLike<unknown>[] = [];
      function writeEntities<T>(table: { bulkPut(rows: T[]): PromiseLike<unknown>; bulkDelete(keys: string[]): PromiseLike<unknown> }, changes: Map<string, T | null>): void {
        const puts: T[] = [];
        const deletes: string[] = [];
        for (const [id, value] of changes) {
          if (value === null) deletes.push(id);
          else puts.push(value);
        }
        if (puts.length > 0) writes.push(table.bulkPut(puts));
        if (deletes.length > 0) writes.push(table.bulkDelete(deletes));
      }
      writeEntities(db.strokes, new Map([...entities.strokesByTarget].map(([targetId, stroke]) =>
        [targetId, stroke ? stripLegacyTranscriptionStrokeIds(stroke) : null])));
      writeEntities(db.notes, entities.notesByTarget);
      writeEntities(db.clips, persistedEntities.clipsByTarget);
      writeEntities(db.docRefs, entities.docRefsByTarget);
      writeEntities(db.pageFrames, entities.pageFramesByTarget);
      writeEntities(db.images, persistedEntities.imagesByTarget);
      writeEntities(db.spatialLinks, entities.spatialLinks);
      writeEntities(db.toolSets, entities.toolSets);
      if (toolWheel) writes.push(db.kv.put({ key: LAST_ACTIVE_TOOL_WHEEL_KEY, value: toolWheel }));
      if (migrateSettings || Object.keys(preferences).length > 0) {
        const stored = await db.kv.get(settingsKey);
        const value = runtime.mergePersistedSettings(stored?.value as Partial<InkPreferences> | undefined, preferences);
        writes.push(db.kv.put({ key: settingsKey, value }));
      }
      if (checkpoint) writes.push(markPopoutBatchCommitted(checkpoint));
      await Promise.all(writes);
      if (persistedOps.length && db.syncOps) await putCoalescedSyncOps(persistedOps, db.syncOps);
      return true;
    });
  }

  function hasPendingInkWork(): boolean {
    return runtime.pendingEntities.strokesByTarget.size > 0 ||
      runtime.pendingEntities.notesByTarget.size > 0 ||
      runtime.pendingEntities.clipsByTarget.size > 0 ||
      runtime.pendingEntities.docRefsByTarget.size > 0 ||
      runtime.pendingEntities.pageFramesByTarget.size > 0 ||
      runtime.pendingEntities.imagesByTarget.size > 0 ||
      runtime.pendingEntities.spatialLinks.size > 0 ||
      runtime.pendingEntities.toolSets.size > 0 ||
      Boolean(runtime.pendingToolWheel) ||
      Object.keys(runtime.pendingPreferences).length > 0 ||
      runtime.pendingSettingsMigration;
  }

  function flushInkOnly(): Promise<void> {
    if (runtime.flushInFlight) return runtime.flushInFlight;
    let failed = false;
    runtime.flushInFlight = Promise.resolve().then(async () => {
      if (!get().hydrated) await hydrateFromDb();
      while (hasPendingInkWork()) {
        const entities = runtime.pendingEntities;
        const targets = runtime.pendingTargets;
        const clips = runtime.pendingClipCreations;
        const linkWorkspaces = runtime.pendingLinkWorkspaces;
        const preferences = runtime.pendingPreferences;
        const ops = runtime.pendingOps;
        const migrateSettings = runtime.pendingSettingsMigration;
        const toolWheel = runtime.pendingToolWheel;
        const checkpoint = runtime.popoutCheckpoint && ops.size
          ? { ...runtime.popoutCheckpoint, revision: ++runtime.popoutCheckpoint.revision } : undefined;
        if (checkpoint) runtime.checkpointInFlight = { revision: checkpoint.revision, ops: [...ops.values()], targetIds: [...targets] };
        runtime.pendingToolWheel = undefined;
        runtime.writingEntities = entities;
        runtime.pendingEntities = emptyPendingEntities();
        runtime.pendingTargets = new Set();
        runtime.pendingClipCreations = new Map();
        runtime.pendingLinkWorkspaces = new Set();
        runtime.pendingPreferences = {};
        runtime.pendingOps = new Map();
        runtime.pendingSettingsMigration = false;
        try {
          await withIdbQuotaRetry(() => writeBatch(entities, preferences, ops, migrateSettings, toolWheel, checkpoint));
          runtime.contentRevision++;
        } catch (error) {
          runtime.pendingEntities = {
            strokesByTarget: new Map([...entities.strokesByTarget, ...runtime.pendingEntities.strokesByTarget]),
            notesByTarget: new Map([...entities.notesByTarget, ...runtime.pendingEntities.notesByTarget]),
            clipsByTarget: new Map([...entities.clipsByTarget, ...runtime.pendingEntities.clipsByTarget]),
            docRefsByTarget: new Map([...entities.docRefsByTarget, ...runtime.pendingEntities.docRefsByTarget]),
            pageFramesByTarget: new Map([...entities.pageFramesByTarget, ...runtime.pendingEntities.pageFramesByTarget]),
            imagesByTarget: new Map([...entities.imagesByTarget, ...runtime.pendingEntities.imagesByTarget]),
            spatialLinks: new Map([...entities.spatialLinks, ...runtime.pendingEntities.spatialLinks]),
            toolSets: new Map([...entities.toolSets, ...runtime.pendingEntities.toolSets]),
          };
          runtime.pendingTargets = new Set([...targets, ...runtime.pendingTargets]);
          runtime.pendingLinkWorkspaces = new Set([...linkWorkspaces, ...runtime.pendingLinkWorkspaces]);
          runtime.pendingClipCreations = new Map([...clips, ...runtime.pendingClipCreations]);
          for (const [id, clip] of runtime.pendingEntities.clipsByTarget) {
            if (!runtime.pendingClipCreations.has(id)) continue;
            if (clip) runtime.pendingClipCreations.set(id, clip);
            else runtime.pendingClipCreations.delete(id);
          }
          runtime.pendingPreferences = { ...preferences, ...runtime.pendingPreferences };
          runtime.pendingOps = new Map([...ops, ...runtime.pendingOps]);
          runtime.pendingSettingsMigration ||= migrateSettings;
          runtime.pendingToolWheel ??= toolWheel;
          throw error;
        } finally {
          runtime.writingEntities = undefined;
          runtime.checkpointInFlight = undefined;
        }
        const workspaceForDoc = (docId: string) => get().documents.find(({ id }) => id === docId)?.parentWorkspaceId ?? docId;
        const updatedAt = Date.now();
        for (const targetId of targets) {
          const docId = documentIdForTarget(targetId);
          multiWindowSync.publish({ type: 'ink-target-updated', workspaceId: workspaceForDoc(docId), targetId, docId, updatedAt });
        }
        for (const clip of clips.values()) {
          multiWindowSync.publish({
            type: 'pdf-clip-created',
            targetId: clip.targetId,
            sourceDocId: clip.sourceDocId,
            pageNumber: clip.sourcePage,
            clipId: clip.id,
            workspaceId: workspaceForDoc(documentIdForTarget(clip.targetId)),
          });
        }
        for (const workspaceId of linkWorkspaces) multiWindowSync.publish({ type: 'spatial-links-updated', workspaceId });
      }
      set({ persistenceError: null });
    }).catch((error) => {
      failed = true;
      set({ persistenceError: errorMessage(error) });
      throw error;
    }).finally(() => {
      runtime.flushInFlight = undefined;
      if (!failed && hasPendingInkWork() && !runtime.timer) schedulePersistence();
    });
    return runtime.flushInFlight;
  }

  async function flushPersistence(): Promise<void> {
    clearTimeout(runtime.timer);
    runtime.timer = undefined;
    do {
      await flushInkOnly();
    } while (hasPendingInkWork() || runtime.flushInFlight);

    await runtime.library.flushLibrary();

    while (hasPendingInkWork() || runtime.flushInFlight) {
      clearTimeout(runtime.timer);
      runtime.timer = undefined;
      await flushInkOnly();
    }
    set({ persistenceError: null });
  }

  function checkpointPopoutInk(): void {
    if (!runtime.popoutCheckpoint) return;
    const batches = runtime.checkpointInFlight ? [runtime.checkpointInFlight] : [];
    if (runtime.pendingOps.size) {
      batches.push({ revision: runtime.popoutCheckpoint.revision + 1, ops: [...runtime.pendingOps.values()], targetIds: [...runtime.pendingTargets] });
    }
    if (batches.length) writePopoutInkCheckpoint(runtime.popoutCheckpoint, batches);
  }

  async function refreshWindowContent(
    requestedTargets: readonly CanvasTargetId[],
    requestedWorkspaces: readonly string[],
    canApply: () => boolean,
    targetsByCollection?: InkTargetChanges,
  ): Promise<boolean> {
    const db = inkDb;
    const cache = workspaceCache(db);
    const isCurrent = () => inkDb === db && runtime.workspaceCaches.get(db) === cache;
    const relevantTargets = (targets: readonly CanvasTargetId[]) => {
      if (!targets.length) return [];
      const state = get();
      const ids = new Set([...state.hydratedWorkspaceIds, ...state.hydratingWorkspaceIds]);
      const scopes = [...ids].map((id) => ({
        entry: cache.entries.get(id),
        current: workspaceContentScope(id, state.documents),
      }));
      return targets.filter((target) => runtime.pendingTargets.has(target) || state.strokesByTarget[target] ||
        state.notesByTarget[target] || state.clipsByTarget[target] || state.docRefsByTarget[target] ||
        state.pageFramesByTarget[target] || state.imagesByTarget[target] ||
        scopes.some(({ entry, current }) => entry?.targets?.has(target) || workspaceContainsTarget(current, target) ||
          (entry?.scope && workspaceContainsTarget(entry.scope, target))));
    };
    const relevantWorkspaces = (ids: readonly string[]) => {
      const state = get();
      return ids.filter((id) => state.hydratedWorkspaceIds.includes(id) || state.hydratingWorkspaceIds.includes(id) ||
        runtime.pendingLinkWorkspaces.has(id) || state.spatialLinks.some((link) => link.workspaceId === id));
    };
    let targetIds = relevantTargets(requestedTargets);
    let workspaceIds = relevantWorkspaces(requestedWorkspaces);
    if (!targetIds.length && !workspaceIds.length) return true;
    await flushPersistence();
    if (!isCurrent()) return true;
    if (!canApply()) return false;
    const collectionTargets = (collection: InkCollection) => targetsByCollection
      ? targetIds.filter((target) => targetsByCollection[collection]?.has(target)) : targetIds;
    const strokeTargets = collectionTargets('strokesByTarget');
    const noteTargets = collectionTargets('notesByTarget');
    const clipTargets = collectionTargets('clipsByTarget');
    const docRefTargets = collectionTargets('docRefsByTarget');
    const pageFrameTargets = collectionTargets('pageFramesByTarget');
    const imageTargets = collectionTargets('imagesByTarget');
    // A workspace opening concurrently must retry a hydration read that preceded the room commit.
    if (targetsByCollection) runtime.contentRevision++;
    const revision = runtime.contentRevision;
    const [strokes, notes, clips, docRefs, pageFrames, images, links] = await db.transaction(
      'r', [db.strokes, db.notes, db.clips, db.docRefs, db.pageFrames, db.images, db.spatialLinks],
      async () => Promise.all([
        strokeTargets.length ? (async () => {
          const rows: Stroke[] = [];
          const legacyIds: string[] = [];
          await db.strokes.where('targetId').anyOf(strokeTargets).each((stroke) => {
            if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
            rows.push(stripLegacyTranscriptionStrokeIds(stroke));
          });
          if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(db, legacyIds);
          return rows;
        })() : [],
        noteTargets.length ? db.notes.where('targetId').anyOf(noteTargets).toArray() : [],
        clipTargets.length ? db.clips.where('targetId').anyOf(clipTargets).toArray() : [],
        docRefTargets.length ? db.docRefs.where('targetId').anyOf(docRefTargets).toArray() : [],
        pageFrameTargets.length ? db.pageFrames.where('targetId').anyOf(pageFrameTargets).toArray() : [],
        imageTargets.length ? db.images.where('targetId').anyOf(imageTargets).toArray() : [],
        workspaceIds.length ? db.spatialLinks.where('workspaceId').anyOf(workspaceIds).toArray() : [],
      ]),
    );
    if (!isCurrent()) return true;
    targetIds = relevantTargets(targetIds);
    workspaceIds = relevantWorkspaces(workspaceIds);
    if (!canApply() || revision !== runtime.contentRevision || runtime.flushInFlight ||
      collectionTargets('strokesByTarget').some((targetId) => runtime.eraseSessions.has(targetId))) return false;
    const state = get();
    const changedTargets = new Set<CanvasTargetId>();
    const changedEntityIds = new Set<string>();
    function reload<T extends { id: string; targetId: CanvasTargetId; createdAt: number }>(
      collection: InkCollection, rows: T[], local: ByTarget<T>, pending: Map<string, T | null>,
    ): ByTarget<T> {
      const targets = collectionTargets(collection);
      if (!targets.length) return local;
      const grouped = groupTargetRows(mergePendingRows(rows, pending));
      let next = local;
      for (const targetId of targets) {
        const previous = local[targetId] ?? [];
        const fromDisk = grouped[targetId] ?? [];
        const byId = new Map(previous.map((entity) => [entity.id, entity]));
        const entries = fromDisk.map((entity) => {
          const before = byId.get(entity.id);
          return before && sameEntity(before, entity) ? before : entity;
        });
        if (entries.length === previous.length && entries.every((entity, index) => entity === previous[index])) continue;
        const current = new Set(entries);
        for (const entity of previous) if (!current.has(entity)) changedEntityIds.add(entity.id);
        for (const entity of entries) if (!byId.has(entity.id)) changedEntityIds.add(entity.id);
        if (next === local) next = { ...local };
        next[targetId] = entries;
        changedTargets.add(targetId);
      }
      return next;
    }
    const content = {
      strokesByTarget: reload('strokesByTarget', strokes, state.strokesByTarget,
        new Map([...runtime.pendingEntities.strokesByTarget].map(([id, stroke]) => [id, stroke ? stripLegacyTranscriptionStrokeIds(stroke) : null]))),
      notesByTarget: reload('notesByTarget', notes, state.notesByTarget, runtime.pendingEntities.notesByTarget),
      clipsByTarget: reload('clipsByTarget', clips, state.clipsByTarget, runtime.pendingEntities.clipsByTarget),
      docRefsByTarget: reload('docRefsByTarget', docRefs, state.docRefsByTarget, runtime.pendingEntities.docRefsByTarget),
      pageFramesByTarget: reload('pageFramesByTarget', pageFrames.map(normalizePageFrame), state.pageFramesByTarget, runtime.pendingEntities.pageFramesByTarget),
      imagesByTarget: reload('imagesByTarget', images, state.imagesByTarget, runtime.pendingEntities.imagesByTarget),
    };
    const refreshedWorkspaces = new Set(workspaceIds);
    const spatialLinks = workspaceIds.length
      ? mergePendingRows([...state.spatialLinks.filter(({ workspaceId }) => !refreshedWorkspaces.has(workspaceId)),
        ...links.filter(({ workspaceId }) => refreshedWorkspaces.has(workspaceId))],
        runtime.pendingEntities.spatialLinks)
      : state.spatialLinks;
    if (changedTargets.size || spatialLinks !== state.spatialLinks) {
      runtime.contentRevision++;
      const linksById = new Map(spatialLinks.map((link) => [link.id, link]));
      for (const link of state.spatialLinks) {
        if (!sameValue(link, linksById.get(link.id))) changedEntityIds.add(link.id);
      }
      set({ ...content, spatialLinks, ...runtime.unaffectedHistory(state, changedEntityIds) });
      if (workspaceIds.length) invalidateAnchorPreviewCache();
      else for (const targetId of changedTargets) invalidateAnchorPreviewCache(targetId);
    }
    return true;
  }

  runtime.schedulePersistence = schedulePersistence;
  runtime.saveDocumentPatch = saveDocumentPatch;
  runtime.workspaceCache = workspaceCache;
  runtime.workspaceEntry = workspaceEntry;
  runtime.scheduleWorkspaceLimit = scheduleWorkspaceLimit;
  runtime.clearAccountWorkspaceMemory = clearAccountWorkspaceMemory;
  runtime.loadWorkspace = loadWorkspace;
  runtime.readAfterConcurrentWrites = readAfterConcurrentWrites;
  runtime.applyWorkspaceContent = applyWorkspaceContent;

  return {
    hydrated: false,
    hydratedWorkspaceIds: [] as string[],
    hydratingWorkspaceIds: [] as string[],
    persistenceError: null as string | null,

    hydrateFromDb,
    hydrateWorkspace,
    evictWorkspaceFromMemory: evictWorkspace,
    setActiveWorkspaceId,
    pinWorkspace,
    flushPersistence,
    clearAccountWorkspaceMemory,
    discardPrivatePendingEdits,
    pendingAccountEditCount: () => runtime.pendingOps.size || (runtime.writingEntities ? 1 : 0),
    hasPendingPersistence: () => hasPendingInkWork() || Boolean(runtime.flushInFlight),
    configurePopoutInkCheckpoint: (winId: string) => {
      if (runtime.popoutCheckpoint?.winId !== winId) runtime.popoutCheckpoint = { winId, writerId: crypto.randomUUID(), revision: 0 };
    },
    checkpointPopoutInk,
    refreshWindowContent,
    refreshContent: async () => {
      // A caller may have just committed remote rows while a workspace was opening.
      runtime.contentRevision++;
      const db = inkDb;
      const cache = workspaceCache(db);
      const isCurrent = () => inkDb === db && runtime.workspaceCaches.get(db) === cache;
      await get().flushPersistence();
      if (!isCurrent()) return;
      await readAfterConcurrentWrites(() => db.toolSets.toArray(), isCurrent, (toolSets) => {
        set({
          toolSets: [...BUILT_IN_TOOL_SETS, ...mergePendingRows(toolSets, runtime.pendingEntities.toolSets)
            .filter((row) => !BUILT_IN_TOOL_SETS.some(({ id }) => id === row.id))],
        });
      });
      if (!isCurrent()) return;
      await Promise.all(get().hydratedWorkspaceIds.map((id) => loadWorkspace(id, cache, workspaceEntry(cache, id), false)));
    },
  };
}
