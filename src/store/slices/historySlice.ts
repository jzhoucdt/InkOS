import { spatialAnchorSelectionId } from '../../canvas/selection';
import { inkDb } from '../../db/inkDb';
import { documentIdForTarget } from '../../sync/syncClient';
import { canEditWorkspaceContent } from '../collabStore';
import { isWritableLayer, normalizeLayers, resolveImageLayerId, resolveNoteLayerId, resolveStrokeLayerId } from '../layers';
import type { WorkspaceChildTrashEdit, WorkspaceStructureSnapshot } from '../library';
import {
  clipLinkId,
  createClipSpatialLink,
  createDocRefSpatialLink,
  docRefLinkId,
  getSpatialLinksForTarget,
  isDocRefSpatialLink,
  linksForTarget,
  reconcileSpatialLinksAfterTargetEdit,
} from '../spatialLinks';
import { invalidateAnchorPreviewCache } from '../spatialLinkPreview';
import { recordWorkspaceEditForAutoSnapshot } from '../timeMachine';
import { extractShortLabel } from '../workspaceModel';
import type { CanvasTargetId, LayerId, LayerMeta, SpatialLink, Stroke } from '../../types/ink';
import {
  applyChanges,
  editTarget,
  historyWorkspaceId,
  inkCollections,
  isSelectionTool,
  sameSelection,
  sameValue,
  workspaceIdForTarget,
  type ByTarget,
  type InkCollection,
  type InkCollections,
  type InkEntity,
  type InkGetState,
  type InkSetState,
  type InkStore,
  type InkStoreRuntime,
  type TargetBatchEdit,
  type TargetEdit,
} from './types';

/** Keep interactive history bounded so long drawing sessions cannot retain unbounded entity graphs. */
export const MAX_HISTORY_BATCHES = 200;

let historySeq = 0;
const batchSeq = new WeakMap<TargetBatchEdit[], number>();

export function boundedHistory<T>(history: readonly T[]): T[] {
  return history.length > MAX_HISTORY_BATCHES ? history.slice(-MAX_HISTORY_BATCHES) : [...history];
}

export function mapHistoryBatches(
  history: Record<string, TargetBatchEdit[][]>,
  map: (edit: TargetBatchEdit, key: string) => TargetBatchEdit,
): Record<string, TargetBatchEdit[][]> {
  return Object.fromEntries(Object.entries(history).map(([key, batches]) => [key, batches.map((batch) => {
    const next = batch.map((edit) => map(edit, key));
    if (next.every((edit, index) => edit === batch[index])) return batch;
    const seq = batchSeq.get(batch);
    if (seq !== undefined) batchSeq.set(next, seq);
    return next;
  })]));
}

export function rebaseHistory(
  history: Record<string, TargetBatchEdit[][]>,
  prefixLengths: Record<InkCollection, Record<CanvasTargetId, number>>,
  targetScoped: boolean,
): Record<string, TargetBatchEdit[][]> {
  if (!Object.values(prefixLengths).some((lengths) => Object.keys(lengths).length)) return history;
  return mapHistoryBatches(history, (edit, key) => {
    if (!(edit.collection in prefixLengths)) return edit;
    const entityEdit = edit as TargetEdit;
    const targetId = entityEdit.targetId ?? (targetScoped ? key as CanvasTargetId : undefined);
    const offset = targetId ? prefixLengths[entityEdit.collection][targetId] ?? 0 : 0;
    if (offset === 0) return edit;
    return {
      ...entityEdit,
      removed: entityEdit.removed.map((slot) => ({ ...slot, index: slot.index + offset })),
      inserted: entityEdit.inserted.map((slot) => ({ ...slot, index: slot.index + offset })),
    } as TargetEdit;
  });
}

export function selectCanUndo(state: InkStore, targetId?: CanvasTargetId, workspaceId?: string | null): boolean {
  return Boolean((targetId && state.undoByTarget[targetId]?.length) || state.workspaceUndoById[historyWorkspaceId(state, targetId, workspaceId)]?.length);
}

export function selectCanRedo(state: InkStore, targetId?: CanvasTargetId, workspaceId?: string | null): boolean {
  return Boolean((targetId && state.redoByTarget[targetId]?.length) || state.workspaceRedoById[historyWorkspaceId(state, targetId, workspaceId)]?.length);
}

export function unaffectedHistory(state: InkStore, changedEntityIds: Set<string>) {
  function validHistory(history: Record<string, TargetBatchEdit[][]>) {
    return Object.fromEntries(Object.entries(history).map(([target, batches]) => {
      const unaffected = batches.filter((batch) => batch.every((edit) =>
        !('inserted' in edit) || [...edit.inserted, ...edit.removed].every(({ entity }) => !changedEntityIds.has(entity.id))));
      return [target, unaffected];
    }));
  }
  return {
    undoByTarget: validHistory(state.undoByTarget),
    redoByTarget: validHistory(state.redoByTarget),
    workspaceUndoById: validHistory(state.workspaceUndoById),
    workspaceRedoById: validHistory(state.workspaceRedoById),
  };
}

function selectionByTargetWith(state: InkStore, targetId: CanvasTargetId, ids: string[]): InkStore['selectionByTarget'] {
  const next = { ...state.selectionByTarget };
  if (ids.length) next[targetId] = ids;
  else delete next[targetId];
  return next;
}

function entityLayer(entity: InkEntity<InkCollection>, layers: LayerMeta[]): LayerId {
  if ('brush' in entity) return resolveStrokeLayerId(entity, layers);
  if ('content' in entity) return resolveNoteLayerId(entity, layers);
  return resolveImageLayerId(entity, layers);
}

function editableSelectionIds(state: InkStore, targetId: CanvasTargetId, ids: readonly string[]): string[] {
  if (!ids.length) return [];
  const wanted = new Set(ids);
  const existing = new Set<string>();
  const docId = documentIdForTarget(targetId);
  const layers = normalizeLayers(state.documents.find((doc) => doc.id === docId)?.layers ?? state.layers);
  const writable = new Set(layers.filter(isWritableLayer).map(({ id }) => id));
  const hidden = new Set(state.hiddenAuthorIds);
  const hideAi = hidden.has('via:mcp');
  const aiLayers = new Set(layers.filter((layer) => layer.isAiLayer).map((layer) => layer.id));
  const strokeVisible = (stroke: Stroke): boolean => {
    if (!hidden.size) return true;
    if (stroke.authorUserId && hidden.has(stroke.authorUserId)) return false;
    if (!hideAi) return true;
    if (stroke.via === 'mcp' || stroke.layerId?.startsWith('ai-')) return false;
    return !aiLayers.has(resolveStrokeLayerId(stroke, layers));
  };
  for (const collection of inkCollections) {
    for (const entity of state[collection][targetId] ?? []) {
      if (!wanted.has(entity.id) || ('brush' in entity && !strokeVisible(entity))) continue;
      if (writable.has(entityLayer(entity, layers))) existing.add(entity.id);
    }
  }
  for (const anchor of getSpatialLinksForTarget(linksForTarget(state.spatialLinks, targetId), targetId)) {
    if (!isDocRefSpatialLink(anchor.link)) existing.add(spatialAnchorSelectionId(anchor));
  }
  return ids.filter((id) => existing.has(id));
}

export function createHistorySlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  function applyBatch(targetId: CanvasTargetId | undefined, batch: TargetBatchEdit[], reverse = false): Partial<InkStore> {
    const { strokesByTarget, notesByTarget, clipsByTarget, docRefsByTarget, pageFramesByTarget, imagesByTarget, spatialLinks } = get();
    const content: InkCollections = { strokesByTarget, notesByTarget, clipsByTarget, docRefsByTarget, pageFramesByTarget, imagesByTarget };
    const staged: Partial<InkStore> = {};
    const affectedDocs = new Set<string>();
    const affectedTargets = new Set<CanvasTargetId>();
    let links = spatialLinks;
    const ordered = reverse ? [...batch].reverse() : batch;
    for (const edit of ordered) {
      if (edit.collection === 'spatialLinks') continue;
      if (edit.collection === 'layers') {
        runtime.saveLayers(edit.docId, reverse ? edit.before : edit.after, staged);
        continue;
      }
      if (edit.collection === 'pdfPages') {
        runtime.saveDocumentPatch(edit.docId, reverse ? edit.before : edit.after, staged);
        continue;
      }
      if (edit.collection === 'workspace') {
        const child = edit.childTrash;
        void runtime.library.applyWorkspaceStructureSnapshot(edit.workspaceId, reverse ? edit.before : edit.after,
          child && { docId: child.docId, trashedAt: reverse ? child.before : child.after }).catch(() => undefined);
        continue;
      }
      if (edit.collection === 'selection') continue;
      const editedTarget = edit.targetId ?? targetId;
      if (!editedTarget) continue;
      Object.assign(content, runtime.applyEdit(content, editedTarget, edit, reverse));
      if (inkDb.syncOps) affectedDocs.add(documentIdForTarget(editedTarget));
      affectedTargets.add(editedTarget);
      if (edit.collection !== 'clipsByTarget' && edit.collection !== 'docRefsByTarget') continue;
      const documents = staged.documents ?? get().documents;
      const ownerDocId = documentIdForTarget(editedTarget);
      const workspaceId = documents.find(({ id }) => id === ownerDocId)?.parentWorkspaceId ?? ownerDocId;
      if (edit.collection === 'docRefsByTarget') {
        for (const { entity: card } of reverse ? edit.removed : edit.inserted) {
          if (links.some(({ id }) => id === docRefLinkId(card.id))) continue;
          const link = createDocRefSpatialLink(workspaceId, card);
          runtime.queueSpatialLink(link);
          links = [...links, link];
        }
        continue;
      }
      const previousClips = new Map((reverse ? edit.inserted : edit.removed).map(({ entity }) => [entity.id, entity]));
      for (const { entity: clip } of reverse ? edit.removed : edit.inserted) {
        const existing = links.find(({ id }) => id === clipLinkId(clip.id));
        const previous = previousClips.get(clip.id);
        if (existing && previous?.sourceDocId === clip.sourceDocId && previous.sourcePage === clip.sourcePage &&
          previous.sourceRect === clip.sourceRect && previous.sourceLabel === clip.sourceLabel) continue;
        const source = documents.find(({ id }) => id === clip.sourceDocId);
        const workspace = documents.find(({ id }) => id === workspaceId)?.workspace;
        const sourceLabel = clip.sourceLabel ?? workspace?.resources.find(({ docId }) => docId === clip.sourceDocId)?.label
          ?? (source && extractShortLabel(source.title));
        const next = createClipSpatialLink(workspaceId, clip, ownerDocId, sourceLabel, source?.kind);
        if (existing) {
          next.label = existing.label;
          next.from.badgeOffset = existing.from.badgeOffset;
          next.to.badgeOffset = existing.to.badgeOffset;
        }
        runtime.queueSpatialLink(next);
        links = existing ? links.map((entry) => entry === existing ? next : entry) : [...links, next];
      }
    }
    for (const target of affectedTargets) {
      invalidateAnchorPreviewCache(target);
      if (!links.some(({ from, to }) => from.targetId === target || to.targetId === target)) continue;
      const result = reconcileSpatialLinksAfterTargetEdit(links, target, content);
      const removed = new Set(result.deletedIds);
      for (const link of links) if (removed.has(link.id)) runtime.queueSpatialLink(link, true);
      for (const link of result.updated) runtime.queueSpatialLink(link);
      if (removed.size || result.updated.length) links = result.nextLinks;
    }
    for (const edit of ordered) {
      if (edit.collection !== 'spatialLinks') continue;
      const [removed, inserted] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
      const insertedIds = new Set(inserted.map(({ entity }) => entity.id));
      const affectedIds = new Set(removed.map(({ entity }) => entity.id));
      for (const { entity } of removed) if (!insertedIds.has(entity.id)) runtime.queueSpatialLink(entity, true);
      for (const { entity } of inserted) {
        affectedIds.add(entity.id);
        runtime.queueSpatialLink(entity);
      }
      for (const { entity } of [...removed, ...inserted]) {
        invalidateAnchorPreviewCache(entity.from.targetId);
        invalidateAnchorPreviewCache(entity.to.targetId);
      }
      // Reconciliation may have changed an anchor as its contents moved. The explicit edit owns its final region.
      links = applyChanges(links, links.flatMap((entity, index) => affectedIds.has(entity.id) ? [{ entity, index }] : []), inserted);
    }
    Object.assign(staged, content, { spatialLinks: links });
    const documents = staged.documents ?? get().documents;
    if (documents.some((doc) => affectedDocs.has(doc.id) && doc.syncState !== 'unsynced' && doc.syncState !== 'local-only')) {
      staged.documents = documents.map((doc) => affectedDocs.has(doc.id) && doc.syncState !== 'unsynced' && doc.syncState !== 'local-only'
        ? { ...doc, syncState: 'unsynced', syncError: undefined } : doc);
    }
    for (const edit of ordered) {
      if (edit.collection !== 'selection') continue;
      const state = { ...get(), ...staged };
      const ids = editableSelectionIds(state, edit.targetId, reverse ? edit.beforeIds : edit.afterIds);
      staged.selectionByTarget = selectionByTargetWith(state, edit.targetId, ids);
      const tool = reverse ? edit.beforeTool : edit.afterTool;
      if (tool) runtime.restoreTool(state, tool, staged);
      else if (batch.length === 1 && ids.length && !isSelectionTool(state.activeTool)) {
        const patch = runtime.activeToolPatch(state, 'select-lasso');
        if (patch) runtime.savePreferences(patch, staged);
      }
    }
    return staged;
  }

  function recordEdits(targetId: CanvasTargetId | undefined, batch: TargetBatchEdit[]): void {
    const { documents } = get();
    const workspaceIds = new Set<string>();
    for (const edit of batch) {
      if (edit.collection === 'selection' || edit.collection === 'workspace') continue;
      if (edit.collection === 'spatialLinks') {
        for (const { entity } of [...edit.removed, ...edit.inserted]) workspaceIds.add(entity.workspaceId);
        continue;
      }
      const target = editTarget(edit) ?? targetId;
      const docId = edit.collection === 'layers' || edit.collection === 'pdfPages' ? edit.docId : target && documentIdForTarget(target);
      const doc = documents.find(({ id }) => id === docId);
      if (doc) workspaceIds.add(doc.parentWorkspaceId ?? doc.id);
    }
    for (const id of workspaceIds) recordWorkspaceEditForAutoSnapshot(id);
  }

  function recordRemovedLinks(batch: TargetBatchEdit[], before: SpatialLink[], after?: SpatialLink[]): void {
    if (!after || before === after || !before.length) return;
    const covered = new Set(after.map(({ id }) => id));
    for (const edit of batch) {
      if (edit.collection !== 'spatialLinks') continue;
      for (const { entity } of edit.removed) covered.add(entity.id);
    }
    // Clip and document-reference reconciliation can drop a link with its own edits.
    const removed = before.flatMap((entity, index) => covered.has(entity.id) ? [] : [{ entity, index }]);
    if (!removed.length) return;
    const layerRemoval = batch.findIndex((edit) => edit.collection === 'layers');
    batch.splice(layerRemoval < 0 ? batch.length : layerRemoval, 0, { collection: 'spatialLinks', removed, inserted: [] });
  }

  function targetHistoryPatch(targetId: CanvasTargetId, batch: TargetBatchEdit[]): Partial<InkStore> {
    const state = get();
    const { undoByTarget, redoByTarget, workspaceRedoById } = state;
    const redo: ByTarget<TargetBatchEdit[]> = { ...redoByTarget, [targetId]: [] };
    const workspaceRedo = { ...workspaceRedoById, [historyWorkspaceId(state, targetId)]: [] };
    for (const edit of batch) {
      const target = editTarget(edit);
      if (target) {
        redo[target] = [];
        workspaceRedo[historyWorkspaceId(state, target)] = [];
      }
    }
    batchSeq.set(batch, ++historySeq);
    return {
      undoByTarget: { ...undoByTarget, [targetId]: boundedHistory([...(undoByTarget[targetId] ?? []), batch]) },
      redoByTarget: redo,
      workspaceRedoById: workspaceRedo,
    };
  }

  function commit(targetId: CanvasTargetId, ...edits: TargetBatchEdit[]): void {
    if (!canEditWorkspaceContent()) return;
    const batch = edits.filter((edit) => !('removed' in edit) || edit.removed.length || edit.inserted.length);
    if (!batch.length) return;
    const before = get().spatialLinks;
    const changes = applyBatch(targetId, batch);
    recordRemovedLinks(batch, before, changes.spatialLinks);
    set({ ...changes, ...targetHistoryPatch(targetId, batch) });
    runtime.schedulePersistence();
    recordEdits(targetId, batch);
  }

  function workspaceHistoryPatch(workspaceId: string, batch: TargetBatchEdit[]): Partial<InkStore> {
    const { documents, redoByTarget, workspaceUndoById, workspaceRedoById } = get();
    const stack = workspaceUndoById[workspaceId] ?? [];
    const previous = stack.at(-1);
    const edit = batch.length === 1 ? batch[0] : undefined;
    const last = previous?.length === 1 ? previous[0] : undefined;
    const seq = ++historySeq;
    const coalesce = edit?.collection === 'layers' && last?.collection === 'layers' && edit.coalesceKey
      && edit.docId === last.docId && edit.coalesceKey === last.coalesceKey && batchSeq.get(previous!) === seq - 1
      && edit.timestamp! - last.timestamp! <= 800;
    const entry = coalesce ? [{ ...edit, before: last.before }] : batch;
    batchSeq.set(entry, seq);
    const redo = { ...redoByTarget };
    for (const target of Object.keys(redo) as CanvasTargetId[]) {
      if (workspaceIdForTarget(documents, target) === workspaceId) redo[target] = [];
    }
    return {
      workspaceUndoById: { ...workspaceUndoById, [workspaceId]: boundedHistory([...(coalesce ? stack.slice(0, -1) : stack), entry]) },
      workspaceRedoById: { ...workspaceRedoById, [workspaceId]: [] },
      redoByTarget: redo,
    };
  }

  function commitWorkspace(workspaceId: string, batch: TargetBatchEdit[]): void {
    if (!canEditWorkspaceContent()) return;
    const before = get().spatialLinks;
    const changes = applyBatch(undefined, batch);
    recordRemovedLinks(batch, before, changes.spatialLinks);
    set({ ...changes, ...workspaceHistoryPatch(workspaceId, batch) });
    runtime.schedulePersistence();
    recordEdits(undefined, batch);
  }

  function replayHistory(reverse: boolean, targetId?: CanvasTargetId, workspaceIdOverride?: string | null): void {
    if (!canEditWorkspaceContent()) return;
    const workspaceId = historyWorkspaceId(get(), targetId, workspaceIdOverride);
    const sourceTarget = reverse ? 'undoByTarget' : 'redoByTarget';
    const destinationTarget = reverse ? 'redoByTarget' : 'undoByTarget';
    const sourceWorkspace = reverse ? 'workspaceUndoById' : 'workspaceRedoById';
    const destinationWorkspace = reverse ? 'workspaceRedoById' : 'workspaceUndoById';
    while (true) {
      const state = get();
      const targetStack = targetId ? state[sourceTarget][targetId] ?? [] : [];
      const workspaceStack = state[sourceWorkspace][workspaceId] ?? [];
      const targetBatch = targetStack.at(-1);
      const workspaceBatch = workspaceStack.at(-1);
      const targetSeq = targetBatch ? batchSeq.get(targetBatch) ?? 0 : 0;
      const workspaceSeq = workspaceBatch ? batchSeq.get(workspaceBatch) ?? 0 : 0;
      const useTarget = !!targetBatch && (!workspaceBatch || (reverse ? targetSeq >= workspaceSeq : targetSeq <= workspaceSeq));
      const batch = useTarget ? targetBatch : workspaceBatch;
      if (!batch) return;
      const source = useTarget ? sourceTarget : sourceWorkspace;
      const destination = useTarget ? destinationTarget : destinationWorkspace;
      const key = useTarget ? targetId! : workspaceId;
      const destinationHistory: Record<string, TargetBatchEdit[][]> = state[destination];
      const remaining = { ...state[source], [key]: (useTarget ? targetStack : workspaceStack).slice(0, -1) };
      const edit = batch.length === 1 ? batch[0] : undefined;
      if (edit?.collection === 'selection' && sameSelection(state.selectionByTarget[edit.targetId] ?? [],
        editableSelectionIds(state, edit.targetId, reverse ? edit.beforeIds : edit.afterIds))) {
        set({ [source]: remaining });
        continue;
      }
      // Replaying a batch interrupts an opacity drag while preserving the batch's original order.
      historySeq++;
      set({
        ...applyBatch(useTarget ? targetId : undefined, batch, reverse),
        [source]: remaining,
        [destination]: { ...destinationHistory, [key]: boundedHistory([...(destinationHistory[key] ?? []), batch]) },
      });
      runtime.schedulePersistence();
      recordEdits(useTarget ? targetId : undefined, batch);
      return;
    }
  }

  runtime.applyBatch = applyBatch;
  runtime.recordEdits = recordEdits;
  runtime.targetHistoryPatch = targetHistoryPatch;
  runtime.workspaceHistoryPatch = workspaceHistoryPatch;
  runtime.commit = commit;
  runtime.commitWorkspace = commitWorkspace;
  runtime.editableSelectionIds = editableSelectionIds;
  runtime.selectionByTargetWith = selectionByTargetWith;
  runtime.unaffectedHistory = unaffectedHistory;
  runtime.rebaseHistory = rebaseHistory;
  runtime.mapHistoryBatches = mapHistoryBatches;

  return {
    undoByTarget: {} as ByTarget<TargetBatchEdit[]>,
    redoByTarget: {} as ByTarget<TargetBatchEdit[]>,
    workspaceUndoById: {} as Record<string, TargetBatchEdit[][]>,
    workspaceRedoById: {} as Record<string, TargetBatchEdit[][]>,
    selectionByTarget: {} as Partial<Record<CanvasTargetId, string[]>>,

    setTargetSelection: (targetId: CanvasTargetId, ids: readonly string[], options?: { recordHistory?: boolean; previousIds?: readonly string[] }) => {
      const state = get();
      const current = state.selectionByTarget[targetId] ?? [];
      const beforeIds = options?.previousIds ? [...new Set(options.previousIds)] : current;
      const afterIds = [...new Set(ids)];
      const selection = sameSelection(current, afterIds) ? {} : { selectionByTarget: selectionByTargetWith(state, targetId, afterIds) };
      if (options?.recordHistory !== false && beforeIds.length && !sameSelection(beforeIds, afterIds) && canEditWorkspaceContent()) {
        set({ ...selection, ...targetHistoryPatch(targetId, [{ collection: 'selection', targetId, beforeIds, afterIds }]) });
      } else if ('selectionByTarget' in selection) set(selection);
    },
    recordWorkspaceStructureEdit: (workspaceId: string, before: WorkspaceStructureSnapshot, after: WorkspaceStructureSnapshot, childTrash?: WorkspaceChildTrashEdit) => {
      if (!canEditWorkspaceContent() || (sameValue(before, after) && childTrash?.before === childTrash?.after)) return;
      set(workspaceHistoryPatch(workspaceId, [{ collection: 'workspace', workspaceId, before, after, childTrash }]));
    },
    undo: (targetId?: CanvasTargetId, workspaceId?: string | null) => replayHistory(true, targetId, workspaceId),
    redo: (targetId?: CanvasTargetId, workspaceId?: string | null) => replayHistory(false, targetId, workspaceId),
  };
}
