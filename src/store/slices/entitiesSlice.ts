import { applyStrokeBrushPatch, strokeBounds, type Point } from '../../canvas/geometry';
import { inkDb } from '../../db/inkDb';
import { sanitizeInkTranscription, stripLegacyTranscriptionStrokeIds } from '../../engine/transcriptionFingerprint';
import { listPdfPages } from '../../pdf/pdfPageOrder';
import { coalesceSyncOperation, createSyncOperation, createSyncPatchOperation, documentIdForTarget } from '../../sync/syncClient';
import { isStrokeMetadataOnlyUpdate, strokeMetadataPatchValue } from '../../sync/strokeMetadataPatch';
import { canEditWorkspaceContent } from '../collabStore';
import { DOC_REF_SIZES, normalizeDocRefCard } from '../docRefCards';
import { autoLayerIdForBrush, autoLayerIdForStroke, brushLayerKeys, normalizeLayers, resolveManualLayer, resolveStrokeLayerId } from '../layers';
import { normalizePageFrame } from '../pageFrames';
import { invalidateAnchorPreviewCache } from '../spatialLinkPreview';
import type { SpatialAnchorTransform } from '../spatialLinks';
import type {
  BrushPreset,
  CanvasImage,
  CanvasPageFrame,
  CanvasTargetId,
  DocRefCard,
  InkSelection,
  InkTranscription,
  LayerId,
  LayerMeta,
  MarkdownNote,
  PdfClipCard,
  Stroke,
} from '../../types/ink';
import {
  applyChanges,
  isSelectionTool,
  queueChanges,
  recordIncrementalStrokeChange,
  sameValue,
  strokeEraseEdit,
  toolSnapshot,
  type ByTarget,
  type ClipPatch,
  type DocRefPatch,
  type InkCollection,
  type InkCollections,
  type InkEntity,
  type InkGetState,
  type InkSetState,
  type InkStore,
  type InkStoreRuntime,
  type NotePatch,
  type PageFramePatch,
  type Positioned,
  type TargetBatchEdit,
  type TargetEdit,
} from './types';

function documentLayers(state: InkStore, docId: string | null): LayerMeta[] {
  return normalizeLayers(state.documents.find((doc) => doc.id === docId)?.layers ?? state.layers);
}

export function createEntitiesSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  function applyEdit(state: InkCollections, targetId: CanvasTargetId, edit: TargetEdit, reverse: boolean): Partial<InkCollections> {
    const [before, after] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
    runtime.pendingTargets.add(targetId);
    const collection = edit.collection === 'strokesByTarget' ? 'strokes' :
      edit.collection === 'notesByTarget' ? 'notes' : edit.collection === 'imagesByTarget' ? 'images' :
      edit.collection === 'docRefsByTarget' ? 'docRefs' : edit.collection === 'pageFramesByTarget' ? 'pageFrames' : 'clips';
    const docId = documentIdForTarget(targetId);
    if (docId && inkDb.syncOps) {
      for (const { entity } of [...before, ...after]) {
        const owner = get().documents.find(({ id }) => id === docId)?.parentWorkspaceId ?? docId;
        runtime.streamLocalEdits.get(owner)?.add(`${collection}:${entity.id}`);
      }
      const previousById = new Map(before.map(({ entity }) => [entity.id, entity]));
      const metadataOnlyIds = new Set(collection === 'strokes' ? after.flatMap(({ entity }) => {
        const previous = previousById.get(entity.id) as Stroke | undefined;
        return previous && isStrokeMetadataOnlyUpdate(previous, entity as Stroke) ? [entity.id] : [];
      }) : []);
      for (const { entity } of before) {
        if (metadataOnlyIds.has(entity.id)) continue;
        const operation = createSyncOperation(collection, docId, entity.id);
        const key = `${collection}:${entity.id}`;
        runtime.pendingOps.set(key, coalesceSyncOperation(runtime.pendingOps.get(key), operation));
      }
      for (const { entity } of after) {
        const value = collection === 'strokes' ? stripLegacyTranscriptionStrokeIds(entity as Stroke) : entity;
        const key = `${collection}:${entity.id}`;
        const operation = collection === 'strokes' && metadataOnlyIds.has(entity.id)
          ? createSyncPatchOperation(collection, docId, entity.id, strokeMetadataPatchValue(entity as Stroke))
          : createSyncOperation(collection, docId, entity.id, value);
        runtime.pendingOps.set(key, coalesceSyncOperation(runtime.pendingOps.get(key), operation));
      }
    }
    if (edit.collection === 'strokesByTarget') {
      const [removed, inserted] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
      queueChanges(runtime.pendingEntities.strokesByTarget, removed, inserted);
      const previous = state.strokesByTarget[targetId];
      const next = applyChanges(previous, removed, inserted);
      recordIncrementalStrokeChange(previous, next, removed.map(({ entity }) => entity), inserted.map(({ entity }) => entity));
      return {
        strokesByTarget: {
          ...state.strokesByTarget,
          [targetId]: next,
        },
      };
    }
    if (edit.collection === 'notesByTarget') {
      const [removed, inserted] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
      queueChanges(runtime.pendingEntities.notesByTarget, removed, inserted);
      return {
        notesByTarget: {
          ...state.notesByTarget,
          [targetId]: applyChanges(state.notesByTarget[targetId], removed, inserted),
        },
      };
    }
    if (edit.collection === 'imagesByTarget') {
      const [removed, inserted] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
      queueChanges(runtime.pendingEntities.imagesByTarget, removed, inserted);
      return {
        imagesByTarget: {
          ...state.imagesByTarget,
          [targetId]: applyChanges(state.imagesByTarget[targetId], removed, inserted),
        },
      };
    }
    if (edit.collection === 'docRefsByTarget') {
      const [removed, inserted] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
      queueChanges(runtime.pendingEntities.docRefsByTarget, removed, inserted);
      return {
        docRefsByTarget: {
          ...state.docRefsByTarget,
          [targetId]: applyChanges(state.docRefsByTarget[targetId], removed, inserted),
        },
      };
    }
    if (edit.collection === 'pageFramesByTarget') {
      const [removed, inserted] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
      queueChanges(runtime.pendingEntities.pageFramesByTarget, removed, inserted);
      return {
        pageFramesByTarget: {
          ...state.pageFramesByTarget,
          [targetId]: applyChanges(state.pageFramesByTarget[targetId], removed, inserted),
        },
      };
    }
    const [removed, inserted] = reverse ? [edit.inserted, edit.removed] : [edit.removed, edit.inserted];
    const removedIds = new Set(removed.map(({ entity }) => entity.id));
    const insertedIds = new Set(inserted.map(({ entity }) => entity.id));
    for (const id of removedIds) if (!insertedIds.has(id)) runtime.pendingClipCreations.delete(id);
    for (const { entity } of inserted) {
      if (!removedIds.has(entity.id) || runtime.pendingClipCreations.has(entity.id)) runtime.pendingClipCreations.set(entity.id, entity);
    }
    queueChanges(runtime.pendingEntities.clipsByTarget, removed, inserted);
    return {
      clipsByTarget: {
        ...state.clipsByTarget,
        [targetId]: applyChanges(state.clipsByTarget[targetId], removed, inserted),
      },
    };
  }

  function selectionBatch(targetId: CanvasTargetId, selection: InkSelection, insert: boolean): TargetEdit[] {
    function edit<K extends InkCollection>(collection: K, entities: InkEntity<K>[]): TargetEdit {
      const entries = get()[collection][targetId] ?? [];
      const replacements = new Map(entities.map((entity) => [entity.id, entity]));
      const removed = insert ? [] : entries.flatMap((entity, index) => {
        const replacement = replacements.get(entity.id);
        return replacement && runtime.layerWritable(targetId, entity) && runtime.layerWritable(targetId, replacement) ? [{ entity, index }] : [];
      });
      const inserted = insert ? entities.filter((entity) => runtime.layerWritable(targetId, entity))
        .map((entity, index) => ({ entity, index: entries.length + index })) :
        removed.map(({ entity, index }) => ({ entity: replacements.get(entity.id)!, index }));
      return { collection, removed, inserted } as TargetEdit;
    }
    return [
      edit('strokesByTarget', selection.strokes),
      edit('notesByTarget', selection.notes),
      edit('clipsByTarget', selection.clips),
      edit('imagesByTarget', selection.images),
      edit('docRefsByTarget', selection.docRefs?.map((card) => normalizeDocRefCard(card)) ?? []),
      edit('pageFramesByTarget', selection.pageFrames.map(normalizePageFrame)),
    ];
  }

  function selectedContent(targetId: CanvasTargetId, ids: Iterable<string>): InkSelection {
    const state = get();
    const selected = new Set(ids);
    const filter = <T extends { id: string }>(entries: T[] | undefined) =>
      (entries ?? []).filter(({ id }) => selected.has(id));
    return {
      strokes: filter(state.strokesByTarget[targetId]),
      notes: filter(state.notesByTarget[targetId]),
      clips: filter(state.clipsByTarget[targetId]),
      images: filter(state.imagesByTarget[targetId]),
      docRefs: filter(state.docRefsByTarget[targetId]),
      pageFrames: filter(state.pageFramesByTarget[targetId]),
    };
  }

  function copySelectionToTarget(targetId: CanvasTargetId, selection: InkSelection): InkSelection {
    const now = Date.now();
    const copy = <T extends { id: string; targetId: CanvasTargetId; createdAt: number }>(entity: T): T =>
      ({ ...entity, id: crypto.randomUUID(), targetId, createdAt: now });
    return {
      strokes: selection.strokes.map((stroke) => ({ ...copy(stroke), cluster_id: null, transcription: undefined, dirty: true, updatedAt: now })),
      notes: selection.notes.map((note) => ({ ...copy(note), updatedAt: now })),
      clips: selection.clips.map(copy),
      docRefs: selection.docRefs?.map((card) => normalizeDocRefCard({ ...copy(card), updatedAt: now })),
      pageFrames: selection.pageFrames.map(copy),
      images: selection.images.map(copy),
    };
  }

  function resolvePlacement(targetId: CanvasTargetId, selection: InkSelection): InkSelection {
    const route = <T extends { layerId?: LayerId }>(entities: T[], autoId: (entity: T) => LayerId): T[] =>
      entities.flatMap((entity) => {
        const layerId = runtime.creationLayer(targetId, autoId(entity));
        return layerId ? [{ ...entity, layerId }] : [];
      });
    return {
      strokes: route(selection.strokes, autoLayerIdForStroke),
      notes: route(selection.notes, (note) => note.layerId === 'ai-notes' ? 'ai-notes' : 'tool:text'),
      clips: route(selection.clips, () => 'tool:images'),
      docRefs: route(selection.docRefs ?? [], () => 'tool:images'),
      pageFrames: route(selection.pageFrames, () => 'tool:images'),
      images: route(selection.images, () => 'tool:images'),
    };
  }

  function changeSingle<K extends InkCollection>(
    collection: K,
    targetId: CanvasTargetId,
    id: string,
    change: (existing: InkEntity<K> | undefined) => InkEntity<K> | undefined,
  ): boolean {
    if (!canEditWorkspaceContent()) return false;
    const entries = get()[collection][targetId] ?? [];
    const index = entries.findIndex((entry) => entry.id === id);
    const oldEntity = entries[index];
    if (oldEntity && !runtime.layerWritable(targetId, oldEntity)) return false;
    const nextEntity = change(oldEntity);
    if (oldEntity === nextEntity || (nextEntity && !runtime.layerWritable(targetId, nextEntity))) return false;
    runtime.commit(targetId, {
      collection,
      removed: oldEntity ? [{ entity: oldEntity, index }] : [],
      inserted: nextEntity ? [{ entity: nextEntity, index: index < 0 ? entries.length : index }] : [],
    } as TargetEdit);
    return true;
  }

  function routeEntityInsertion<T extends { targetId: CanvasTargetId; layerId?: LayerId }>(entity: T, autoId: LayerId, explicitId?: LayerId): T | null {
    const id = runtime.creationLayer(entity.targetId, autoId, explicitId);
    if (id === null) return null;
    return entity.layerId === id ? entity : { ...entity, layerId: id };
  }

  function insertEntity<K extends InkCollection>(collection: K, entity: InkEntity<K>, autoId: LayerId, explicitId?: LayerId): boolean {
    const routed = routeEntityInsertion(entity, autoId, explicitId);
    return routed !== null && changeSingle(collection, routed.targetId, routed.id, () => routed);
  }

  runtime.applyEdit = applyEdit;
  runtime.routeEntityInsertion = routeEntityInsertion;

  return {
    strokesByTarget: {} as ByTarget<Stroke>,
    notesByTarget: {} as ByTarget<MarkdownNote>,
    clipsByTarget: {} as ByTarget<PdfClipCard>,
    docRefsByTarget: {} as ByTarget<DocRefCard>,
    pageFramesByTarget: {} as ByTarget<CanvasPageFrame>,
    imagesByTarget: {} as ByTarget<CanvasImage>,

    addStroke: (stroke: Stroke, explicitId?: LayerId) => insertEntity('strokesByTarget', stroke, autoLayerIdForStroke(stroke), explicitId),
    toggleShapeMaskReveal: (targetId: CanvasTargetId, strokeId: string) => {
      const strokes = get().strokesByTarget[targetId] ?? [];
      const index = strokes.findIndex(({ id }) => id === strokeId);
      const stroke = strokes[index];
      if (!stroke?.shape?.maskReveal) return;
      const entity = { ...stroke, shape: { ...stroke.shape, revealed: !stroke.shape.revealed }, updatedAt: Date.now() };
      runtime.commit(targetId, { collection: 'strokesByTarget', removed: [{ entity: stroke, index }], inserted: [{ entity, index }] });
    },
    saveLocalTranscription: (strokes: readonly Stroke[], transcription: InkTranscription) => {
      if (!canEditWorkspaceContent()) return false;
      transcription = sanitizeInkTranscription(transcription);
      const targetId = strokes[0]?.targetId;
      if (!targetId) return false;
      const snapshot = new Set(strokes);
      const removed = (get().strokesByTarget[targetId] ?? []).flatMap((entity, index) =>
        snapshot.has(entity) ? [{ entity, index }] : []);
      if (removed.length !== snapshot.size) return false;
      const inserted = removed.map(({ entity, index }) => ({
        entity: { ...entity, transcription, cluster_id: transcription.clusterId, updatedAt: transcription.updatedAt },
        index,
      }));
      set(runtime.applyBatch(targetId, [{ collection: 'strokesByTarget', removed, inserted }]));
      runtime.schedulePersistence();
      return true;
    },
    eraseStrokeIds: (targetId: CanvasTargetId, ids: Iterable<string>) => {
      const idSet = new Set(ids);
      const entries = get().strokesByTarget[targetId] ?? [];
      const editable = runtime.editableStrokeLayers(get(), targetId);
      const removed = entries.flatMap((entity, index) => idSet.has(entity.id) && editable(entity) ? [{ entity, index }] : []);
      runtime.commit(targetId, { collection: 'strokesByTarget', removed, inserted: [] });
    },
    replaceStrokeWithSlices: (targetId: CanvasTargetId, strokeId: string, slices: Stroke[]) => {
      const entries = get().strokesByTarget[targetId] ?? [];
      const index = entries.findIndex((stroke) => stroke.id === strokeId);
      const original = entries[index];
      if (!original || !runtime.editableStrokeLayers(get(), targetId)(original) || (slices.length === 1 && slices[0] === original)) return;
      const ids = new Set(entries.filter((stroke) => stroke.id !== strokeId).map((stroke) => stroke.id));
      for (const slice of slices) {
        if (slice.targetId !== targetId || ids.has(slice.id)) return;
        ids.add(slice.id);
      }
      runtime.commit(targetId, {
        collection: 'strokesByTarget',
        removed: [{ entity: original, index }],
        inserted: slices.map((entity, offset) => ({ entity: entity.layerId === original.layerId ? entity : { ...entity, layerId: original.layerId }, index: index + offset })),
      });
    },
    addNote: (note: MarkdownNote, explicitId?: LayerId) => insertEntity('notesByTarget', note, note.layerId === 'ai-notes' ? 'ai-notes' : 'tool:text', explicitId),
    updateNote: (targetId: CanvasTargetId, noteId: string, patch: NotePatch) => changeSingle(
      'notesByTarget', targetId, noteId,
      (note) => note && { ...note, ...patch, updatedAt: Date.now() },
    ),
    deleteNote: (targetId: CanvasTargetId, noteId: string) => changeSingle('notesByTarget', targetId, noteId, () => undefined),
    addClipCard: (clip: PdfClipCard) => insertEntity('clipsByTarget', clip, 'tool:images'),
    updateClipCard: (targetId: CanvasTargetId, clipId: string, patch: ClipPatch, options?: { silentImageUpgrade: true }) => {
      if (!canEditWorkspaceContent()) return;
      if (!options?.silentImageUpgrade) {
        changeSingle('clipsByTarget', targetId, clipId, (clip) => clip && { ...clip, ...patch });
        return;
      }
      const state = get();
      const entries = state.clipsByTarget[targetId] ?? [];
      const index = entries.findIndex(({ id }) => id === clipId);
      const previous = entries[index];
      const imageDataUrl = patch.imageDataUrl;
      if (!previous || !imageDataUrl || previous.imageDataUrl === imageDataUrl) return;
      const next = { ...previous, imageDataUrl };
      const updateHistoryImages = (history: Record<string, TargetBatchEdit[][]>) => {
        const upgradeEntries = (items: TargetEdit<'clipsByTarget'>['inserted']) => items.map((entry) =>
          entry.entity.id === clipId && entry.entity.imageDataUrl === previous.imageDataUrl
            ? { ...entry, entity: { ...entry.entity, imageDataUrl } } : entry);
        return runtime.mapHistoryBatches(history, (edit) => edit.collection === 'clipsByTarget'
          ? { ...edit, inserted: upgradeEntries(edit.inserted), removed: upgradeEntries(edit.removed) } : edit);
      };
      set({
        ...applyEdit(state, targetId, {
          collection: 'clipsByTarget',
          removed: [{ entity: previous, index }],
          inserted: [{ entity: next, index }],
        }, false),
        undoByTarget: updateHistoryImages(state.undoByTarget),
        redoByTarget: updateHistoryImages(state.redoByTarget),
        workspaceUndoById: updateHistoryImages(state.workspaceUndoById),
        workspaceRedoById: updateHistoryImages(state.workspaceRedoById),
      });
      invalidateAnchorPreviewCache(targetId);
      runtime.schedulePersistence();
    },
    deleteClipCard: (targetId: CanvasTargetId, clipId: string) => changeSingle('clipsByTarget', targetId, clipId, () => undefined),
    addDocRefCard: (card: DocRefCard) => insertEntity('docRefsByTarget', normalizeDocRefCard(card), 'tool:images', card.layerId),
    createDocRefCard: (targetId: CanvasTargetId, docId: string, position?: Point) => {
      const { documents, docRefsByTarget, addDocRefCard } = get();
      const document = documents.find((doc) => doc.id === docId && doc.trashedAt === null);
      if (!document || targetId.startsWith('doc:')) return false;
      const offset = (docRefsByTarget[targetId]?.length ?? 0) * 24;
      const now = Date.now();
      return addDocRefCard({
        id: crypto.randomUUID(), targetId, docId, titleSnapshot: document.title,
        ...(position ?? { x: 36 + offset, y: 36 + offset }), ...DOC_REF_SIZES.M,
        preset: 'M', createdAt: now, updatedAt: now,
      });
    },
    updateDocRefCard: (targetId: CanvasTargetId, id: string, patch: DocRefPatch) => changeSingle('docRefsByTarget', targetId, id, (card) => {
      if (!card) return undefined;
      const next = normalizeDocRefCard({ ...card, ...(patch.preset && DOC_REF_SIZES[patch.preset]), ...patch });
      return sameValue(card, next) ? card : { ...next, updatedAt: Date.now() };
    }),
    deleteDocRefCard: (targetId: CanvasTargetId, id: string) => changeSingle('docRefsByTarget', targetId, id, () => undefined),
    addPageFrame: (frame: CanvasPageFrame) => insertEntity('pageFramesByTarget', normalizePageFrame(frame), 'tool:images', frame.layerId),
    addPageFramesBatch: (targetId: CanvasTargetId, frames: readonly CanvasPageFrame[]) => {
      if (!frames.length || !canEditWorkspaceContent()) return false;
      const entries = get().pageFramesByTarget[targetId] ?? [];
      const ids = new Set(frames.map(({ id }) => id));
      if (ids.size !== frames.length || entries.some(({ id }) => ids.has(id)) || frames.some((frame) => frame.targetId !== targetId)) return false;

      const inserted: Positioned<CanvasPageFrame>[] = [];
      for (const frame of frames) {
        const entity = routeEntityInsertion(normalizePageFrame(frame), 'tool:images', frame.layerId);
        if (!entity || !runtime.layerWritable(targetId, entity)) return false;
        inserted.push({ entity, index: entries.length + inserted.length });
      }
      runtime.commit(targetId, { collection: 'pageFramesByTarget', removed: [], inserted });
      return true;
    },
    importPageFramesToCanvas: (targetId: CanvasTargetId, docId: string, frames: readonly CanvasPageFrame[]) => {
      if (!frames.length || !canEditWorkspaceContent()) return false;
      const state = get();
      const source = state.documents.find((doc) => doc.id === docId && doc.kind === 'pdf' && doc.trashedAt === null);
      const entries = state.pageFramesByTarget[targetId] ?? [];
      const ids = new Set(frames.map(({ id }) => id));
      if (!source || ids.size !== frames.length || entries.some(({ id }) => ids.has(id)) || frames.some((frame) => frame.targetId !== targetId)) return false;

      const ownerDocId = documentIdForTarget(targetId);
      const prevLayers = documentLayers(state, ownerDocId);
      const doc = state.documents.find(({ id }) => id === ownerDocId);
      const { layerMode, activeLayerId } = doc ?? state;
      const base = source.title.replace(/\.pdf$/i, '').trim() || 'PDF 图层';
      const names = new Set(prevLayers.map(({ name }) => name));
      let name = base;
      for (let suffix = 2; names.has(name); suffix++) name = `${base} (${suffix})`;

      const activeLayer = (layerMode ?? 'auto') === 'manual' ? resolveManualLayer(prevLayers, activeLayerId)
        : prevLayers.find(({ id }) => id === autoLayerIdForBrush(state.activeBrushPreset.kind)) ?? prevLayers.find(({ id }) => id === 'tool:gel');
      const strokeLayers = new Set(state.strokesByTarget[targetId]?.map((stroke) => resolveStrokeLayerId(stroke, prevLayers)));
      const firstInkLayer = prevLayers.findIndex((layer) => layer === activeLayer || brushLayerKeys.has(layer.autoKey) || strokeLayers.has(layer.id));
      const insertIndex = firstInkLayer >= 0 ? firstInkLayer : prevLayers.some(({ id }) => id === 'base') ? 1 : 0;
      const newLayer: LayerMeta = { id: `pdf:${crypto.randomUUID()}`, name, visible: true, locked: false, opacity: 1, isPdfImportLayer: true };
      const layers = [...prevLayers];
      layers.splice(insertIndex, 0, newLayer);
      const inserted = frames.map((frame, index) => ({ entity: normalizePageFrame({ ...frame, layerId: newLayer.id }), index: entries.length + index }));
      const beforeTool = toolSnapshot(state);
      const tool = isSelectionTool(state.activeTool) ? undefined : runtime.activeToolPatch(state, 'select-lasso');
      const afterTool = tool ? runtime.wheelStateForPatch(state, tool) : beforeTool;
      runtime.commit(targetId,
        runtime.layerEdit(ownerDocId, { layers }),
        { collection: 'pageFramesByTarget', removed: [], inserted },
        { collection: 'selection', targetId, beforeIds: state.selectionByTarget[targetId] ?? [], afterIds: [...ids], beforeTool, afterTool },
      );
      return true;
    },
    updatePageFrame: (targetId: CanvasTargetId, id: string, patch: PageFramePatch) => changeSingle('pageFramesByTarget', targetId, id, (frame) => {
      if (!frame) return undefined;
      const next = normalizePageFrame({ ...frame, ...patch });
      return sameValue(frame, next) ? frame : next;
    }),
    deletePageFrame: (targetId: CanvasTargetId, id: string) => changeSingle('pageFramesByTarget', targetId, id, () => undefined),
    addImage: (image: CanvasImage) => insertEntity('imagesByTarget', image, 'tool:images'),
    addImagesBatch: (targetId: CanvasTargetId, images: readonly CanvasImage[]) => {
      if (!images.length || !canEditWorkspaceContent()) return false;
      const entries = get().imagesByTarget[targetId] ?? [];
      const ids = new Set(images.map(({ id }) => id));
      if (ids.size !== images.length || entries.some(({ id }) => ids.has(id)) || images.some((image) => image.targetId !== targetId)) return false;
      const layerId = runtime.creationLayer(targetId, 'tool:images');
      if (!layerId) return false;
      runtime.commit(targetId, {
        collection: 'imagesByTarget',
        removed: [],
        inserted: images.map((image, index) => ({
          entity: image.layerId === layerId ? image : { ...image, layerId },
          index: entries.length + index,
        })),
      });
      return true;
    },
    updateImage: (targetId: CanvasTargetId, id: string, patch: Partial<Omit<CanvasImage, 'id' | 'targetId' | 'createdAt'>>) => changeSingle(
      'imagesByTarget', targetId, id, (image) => image && { ...image, ...patch },
    ),
    transformSelection: (targetId: CanvasTargetId, selection: InkSelection, linkTransforms: SpatialAnchorTransform[] = []) => {
      const pageFrames = selection.pageFrames;
      const zById = pageFrames.length ? new Map(get().pageFramesByTarget[targetId]?.map(({ id, z }) => [id, z])) : undefined;
      const transformed = zById ? { ...selection, pageFrames: pageFrames.map((frame) => ({ ...frame, z: zById.get(frame.id) ?? frame.z })) } : selection;
      runtime.commit(targetId, ...selectionBatch(targetId, transformed, false), runtime.anchorEdits(targetId, linkTransforms));
    },
    updateSelectedStrokesBrush: (targetId: CanvasTargetId, strokeIds: Iterable<string>, patch: Partial<BrushPreset>) => {
      const selected = new Set(strokeIds);
      const properties = Object.keys(patch) as (keyof BrushPreset)[];
      if (!selected.size || !properties.length) return;
      if (properties.length === 1 && 'kind' in patch && (!patch.kind || patch.kind === 'eraser')) return;

      const { color, size, opacity } = patch;
      const shapePatch = { color, size, opacity };
      const updatedAt = Date.now();
      const removed: Positioned<Stroke>[] = [];
      const inserted: Positioned<Stroke>[] = [];
      const state = get();
      const editable = runtime.editableStrokeLayers(state, targetId);
      const layers = documentLayers(state, documentIdForTarget(targetId));
      (state.strokesByTarget[targetId] ?? []).forEach((stroke, index) => {
        if (!selected.has(stroke.id) || !editable(stroke)) return;
        const { shape } = stroke;
        if (!shape && properties.every((key) => Object.is(stroke.brush[key], patch[key]))) return;

        const patched = applyStrokeBrushPatch(stroke, shape ? shapePatch : patch, state.magneticSnapEnabled);
        if (patched === stroke || (shape && patched.shape &&
          shape.strokeColor === patched.shape.strokeColor && shape.fillColor === patched.shape.fillColor &&
          shape.strokeWidth === patched.shape.strokeWidth && shape.opacity === patched.shape.opacity)) return;

        const next = { ...patched, dirty: true, updatedAt };
        next.layerId = resolveStrokeLayerId(stroke, layers);
        removed.push({ entity: stroke, index });
        inserted.push({ entity: { ...next, bbox: strokeBounds(next) }, index });
      });
      runtime.commit(targetId, { collection: 'strokesByTarget', removed, inserted });
      if (typeof patch.color === 'string') get().addRecentColor(patch.color);
    },
    recolorStrokes: (targetId: CanvasTargetId, ids: Iterable<string>, color: string) => get().updateSelectedStrokesBrush(targetId, ids, { color }),
    duplicateSelection: (targetId: CanvasTargetId, selection: InkSelection, routeToActiveLayer?: boolean) => {
      if (!canEditWorkspaceContent()) return [];
      const contents = routeToActiveLayer ? resolvePlacement(targetId, selection) : selection;
      const edits = selectionBatch(targetId, copySelectionToTarget(targetId, contents), true);
      runtime.commit(targetId, ...edits);
      return edits.flatMap((edit) => edit.inserted.map(({ entity }) => entity.id));
    },
    transferSelectionToDocument: (sourceTargetId: CanvasTargetId, ids: Iterable<string>, destinationDocId: string, mode: 'move' | 'copy') => {
      if (!canEditWorkspaceContent()) return 0;
      if (destinationDocId === documentIdForTarget(sourceTargetId)) return 0;
      const destination = get().documents.find((doc) => doc.id === destinationDocId && doc.trashedAt === null);
      if (!destination) return 0;
      const page = destination.kind === 'pdf' ? listPdfPages(destination.pageCount, destination.virtualPages, destination.hiddenPages)[0]?.id ?? 1 : 1;
      const destinationTargetId: CanvasTargetId = destination.kind === 'board'
        ? `board:${destination.id}` : `${destination.kind}-page:${destination.id}:${page}`;
      const source = selectedContent(sourceTargetId, ids);
      const selection = resolvePlacement(destinationTargetId, {
        strokes: source.strokes.filter((item) => runtime.layerWritable(sourceTargetId, item)),
        notes: source.notes.filter((item) => runtime.layerWritable(sourceTargetId, item)),
        images: source.images.filter((item) => runtime.layerWritable(sourceTargetId, item)),
        clips: source.clips.filter((item) => runtime.layerWritable(sourceTargetId, item)),
        docRefs: source.docRefs?.filter((item) => runtime.layerWritable(sourceTargetId, item)),
        pageFrames: source.pageFrames.filter((item) => runtime.layerWritable(sourceTargetId, item)),
      });
      const copied = copySelectionToTarget(destinationTargetId, structuredClone(selection));
      const inserts = selectionBatch(destinationTargetId, copied, true)
        .map((edit) => ({ ...edit, targetId: destinationTargetId }));
      const placedIds = [...selection.strokes, ...selection.notes, ...selection.images, ...selection.clips,
        ...(selection.docRefs ?? []), ...selection.pageFrames].map(({ id }) => id);
      const removals = mode === 'move' ? selectionBatch(sourceTargetId, selectedContent(sourceTargetId, placedIds), false)
        .map((edit) => ({ ...edit, inserted: [] })) : [];
      runtime.commit(sourceTargetId, ...removals, ...inserts);
      return inserts.reduce((count, edit) => count + edit.inserted.length, 0);
    },
    deleteSelection: (targetId: CanvasTargetId, ids: Iterable<string>, linkIds: Iterable<string> = []) => {
      const selectedLinks = new Set(linkIds);
      const edits = selectionBatch(targetId, selectedContent(targetId, ids), false);
      const removed = selectedLinks.size ? get().spatialLinks.flatMap((entity, index) =>
        entity.kind !== 'clip' && selectedLinks.has(entity.id) && (entity.from.targetId === targetId || entity.to.targetId === targetId)
          ? [{ entity, index }] : []) : [];
      runtime.commit(targetId, ...edits.map((edit) => ({ ...edit, inserted: [] })), { collection: 'spatialLinks', removed, inserted: [] });
    },
    eraseStrokes: (targetId: CanvasTargetId, replacements: Map<string, Stroke[]>) => {
      const editable = runtime.editableStrokeLayers(get(), targetId);
      runtime.commit(targetId, strokeEraseEdit(get().strokesByTarget[targetId] ?? [], (stroke) => editable(stroke)
        ? replacements.get(stroke.id)?.map((slice) => slice.layerId === stroke.layerId ? slice : { ...slice, layerId: stroke.layerId }) : undefined));
    },
  };
}
