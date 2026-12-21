import { inkDb, personalInkDb } from '../../db/inkDb';
import { accountCacheBlocked } from '../../db/accountSessionGuard';
import { documentIdForTarget } from '../../sync/syncClient';
import {
  ensureAutoLayer,
  isWritableLayer,
  normalizeLayerOpacity,
  normalizeLayers,
  resolveImageLayerId,
  resolveManualLayer,
  resolveNoteLayerId,
  resolveStrokeLayerId,
} from '../layers';
import type { CanvasTargetId, LayerId, LayerMeta, LayerMode, Stroke } from '../../types/ink';
import {
  historyWorkspaceId,
  inkCollections,
  sameValue,
  workspaceIdForDocument,
  type InkCollection,
  type InkEntity,
  type InkGetState,
  type InkSetState,
  type InkStore,
  type InkStoreRuntime,
  type LayerSnapshot,
  type LayerStateEdit,
  type TargetBatchEdit,
  type TargetEdit,
} from './types';

export const AI_AUTHOR_KEY = 'via:mcp';

export function selectActiveLayers(state: InkStore): LayerMeta[] {
  return selectDocumentLayers(state, state.activeTabId);
}

export function selectDocumentLayers(state: InkStore, docId: string | null): LayerMeta[] {
  return normalizeLayers(state.documents.find((doc) => doc.id === docId)?.layers ?? state.layers);
}

/** Build one predicate per filter change, shared by canvas, selection and eraser. */
export function authorFilterHelper(hiddenAuthorIds: readonly string[], layers: readonly LayerMeta[]) {
  if (!hiddenAuthorIds.length) return () => true;
  const hidden = new Set(hiddenAuthorIds);
  const hideAi = hidden.has(AI_AUTHOR_KEY);
  const aiLayers = new Set(layers.filter((layer) => layer.isAiLayer).map((layer) => layer.id));
  return (stroke: Stroke): boolean => {
    if (stroke.authorUserId && hidden.has(stroke.authorUserId)) return false;
    if (!hideAi) return true;
    // Remote strokes may arrive before the document's AI layer metadata.
    if (stroke.via === 'mcp' || stroke.layerId?.startsWith('ai-')) return false;
    return !aiLayers.has(resolveStrokeLayerId(stroke, layers));
  };
}

export function editableStrokeLayers(state: InkStore, targetId: CanvasTargetId): (stroke: Stroke) => boolean {
  const layers = selectDocumentLayers(state, documentIdForTarget(targetId));
  const writable = new Set(layers.filter(isWritableLayer).map(({ id }) => id));
  const visible = authorFilterHelper(state.hiddenAuthorIds, layers);
  return (stroke) => visible(stroke) && writable.has(resolveStrokeLayerId(stroke, layers));
}

export function entityLayerId(entity: InkEntity<InkCollection>, layers: LayerMeta[]): LayerId {
  if ('brush' in entity) return resolveStrokeLayerId(entity, layers);
  if ('content' in entity) return resolveNoteLayerId(entity, layers);
  return resolveImageLayerId(entity, layers);
}

export function layerSnapshot(state: InkStore, docId: string | null): LayerSnapshot {
  const doc = state.documents.find(({ id }) => id === docId);
  const { layerMode, activeLayerId } = doc ?? state;
  return { layers: selectDocumentLayers(state, docId), layerMode, activeLayerId };
}

export function createLayersSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  function saveLayers(docId: string | null, patch: LayerSnapshot, staged?: Partial<InkStore>): void {
    if (docId && (staged?.documents ?? get().documents).some((doc) => doc.id === docId)) {
      runtime.saveDocumentPatch(docId, patch, staged);
    } else runtime.savePreferences({ ...patch, ...('layerMode' in patch && { layerMode: patch.layerMode ?? 'auto' }) }, staged);
  }

  function layerEdit(docId: string | null, patch: LayerSnapshot, coalesceKey?: string): LayerStateEdit {
    const before = layerSnapshot(get(), docId);
    return {
      collection: 'layers',
      docId,
      before,
      after: { ...before, ...patch },
      ...(coalesceKey && { coalesceKey, timestamp: Date.now() }),
    };
  }

  function commitLayers(docId: string | null, patch: LayerSnapshot, coalesceKey?: string): void {
    const edit = layerEdit(docId, patch, coalesceKey);
    if (sameValue(edit.before, edit.after)) return;
    const state = get();
    runtime.commitWorkspace(docId ? workspaceIdForDocument(state.documents, docId) : historyWorkspaceId(state), [edit]);
  }

  function patchLayer(id: LayerId, patch: Partial<LayerMeta>, docId: string | null, coalesceKey?: string): void {
    const state = get();
    if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
    const layers = selectDocumentLayers(state, docId);
    if (layers.some((layer) => layer.id === id)) {
      commitLayers(docId, { layers: layers.map((layer) => layer.id === id ? { ...layer, ...patch } : layer) }, coalesceKey);
    }
  }

  function layerOwner(docId?: string): string | null {
    return docId === undefined ? get().activeTabId : docId;
  }

  function creationLayer(targetId: CanvasTargetId, autoId: LayerId, explicitId?: LayerId): LayerId | null {
    const state = get();
    const docId = documentIdForTarget(targetId);
    const doc = state.documents.find(({ id }) => id === docId);
    const layers = selectDocumentLayers(state, docId);
    const mode = doc ? doc.layerMode ?? 'auto' : state.layerMode;
    const activeId = doc ? doc.activeLayerId : state.activeLayerId;
    const manualLayer = mode === 'manual' && autoId !== 'ai-notes'
      ? resolveManualLayer(layers, activeId) : undefined;
    const id = explicitId ?? manualLayer?.id ?? (mode === 'manual' && autoId !== 'ai-notes' ? undefined : autoId);
    const ensured = id === autoId ? ensureAutoLayer(layers, autoId) : layers;
    const layer = ensured.find((item) => item.id === id);
    if (!layer || layer.locked || !layer.visible) {
      const message = !layer ? '\u6ca1\u6709\u53ef\u5199\u56fe\u5c42' : layer.locked ? '\u5f53\u524d\u56fe\u5c42\u5df2\u9501\u5b9a' : '\u5f53\u524d\u56fe\u5c42\u5df2\u9690\u85cf';
      set({ layerNotice: { targetId, text: message } });
      return null;
    }
    if (ensured !== layers) saveLayers(docId, { layers: ensured });
    return layer.id;
  }

  function layerWritable(targetId: CanvasTargetId, entity: InkEntity<InkCollection>): boolean {
    if (inkDb === personalInkDb && accountCacheBlocked()) return false;
    const layers = selectDocumentLayers(get(), documentIdForTarget(targetId));
    const id = entityLayerId(entity, layers);
    return isWritableLayer(layers.find((layer) => layer.id === id));
  }

  runtime.saveLayers = saveLayers;
  runtime.layerEdit = layerEdit;
  runtime.commitLayers = commitLayers;
  runtime.creationLayer = creationLayer;
  runtime.layerWritable = layerWritable;
  runtime.editableStrokeLayers = editableStrokeLayers;

  return {
    layerNotice: null as { targetId: CanvasTargetId; text: string } | null,
    hiddenAuthorIds: [] as string[],
    highlightedAuthorId: null as string | null,
    protectOwnerLayer: false,
    allowForkExport: true,
    isSharedWorkspace: false,
    workspaceOwnerUserId: null as string | null,

    toggleAuthorVisibility: (authorKey: string) => set((state) => {
      if (state.hiddenAuthorIds.includes(authorKey)) {
        return { hiddenAuthorIds: state.hiddenAuthorIds.filter((key) => key !== authorKey) };
      }
      const hiddenAuthorIds = [...state.hiddenAuthorIds, authorKey];
      const next = { ...state, hiddenAuthorIds };
      // Drop hidden strokes from existing selections before keyboard edits can act on them.
      const selectionByTarget: InkStore['selectionByTarget'] = {};
      for (const target of Object.keys(state.selectionByTarget) as CanvasTargetId[]) {
        const ids = runtime.editableSelectionIds(next, target, state.selectionByTarget[target] ?? []);
        if (ids.length) selectionByTarget[target] = ids;
      }
      return { hiddenAuthorIds, selectionByTarget };
    }),
    resetAuthorFilter: () => set({ hiddenAuthorIds: [] }),
    setHighlightedAuthorId: (highlightedAuthorId: string | null) => set((state) => ({
      highlightedAuthorId,
      ...(highlightedAuthorId && state.hiddenAuthorIds.includes(highlightedAuthorId)
        ? { hiddenAuthorIds: state.hiddenAuthorIds.filter((id) => id !== highlightedAuthorId) } : {}),
    })),
    setCollaborationPolicy: (policy: Partial<Pick<InkStore, 'protectOwnerLayer' | 'allowForkExport' | 'isSharedWorkspace' | 'workspaceOwnerUserId'>>) => set(policy),
    toggleLayerVisibility: (id: LayerId, explicitDocId?: string) => {
      const docId = layerOwner(explicitDocId);
      const state = get();
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      const layer = selectDocumentLayers(state, docId).find((item) => item.id === id);
      if (layer) patchLayer(id, { visible: !layer.visible }, docId);
    },
    setLayerVisibility: (id: LayerId, visible: boolean, explicitDocId?: string) => patchLayer(id, { visible }, layerOwner(explicitDocId)),
    setLayerLocked: (id: LayerId, locked: boolean, explicitDocId?: string) => patchLayer(id, { locked }, layerOwner(explicitDocId)),
    setLayerOpacity: (id: LayerId, opacity: number, explicitDocId?: string) => patchLayer(id, { opacity: normalizeLayerOpacity(opacity) }, layerOwner(explicitDocId), id),
    setLayerMode: (layerMode: LayerMode, explicitDocId?: string) => {
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !get().documents.some((doc) => doc.id === docId)) return;
      commitLayers(docId, { layerMode });
    },
    selectLayer: (id: LayerId, explicitDocId?: string) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      if (selectDocumentLayers(state, docId).some((layer) => layer.id === id)) {
        saveLayers(docId, { layerMode: 'manual', activeLayerId: id });
      }
    },
    createLayer: (explicitDocId?: string) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return '';
      const layers = selectDocumentLayers(state, docId);
      const id = `custom:${crypto.randomUUID()}`;
      let index = 1;
      while (layers.some(({ name }) => name === `图层 ${index}`)) index++;
      const layer: LayerMeta = {
        id, name: `图层 ${index}`, visible: true, locked: false, opacity: 1,
        ...(state.isSharedWorkspace ? { visibility: 'shared' as const, ownerUserId: state.workspaceSettings.accountId } : {}),
      };
      commitLayers(docId, { layers: [...layers, layer], layerMode: 'manual', activeLayerId: id });
      return id;
    },
    createPrivateDraftLayer: (explicitDocId?: string) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return '';
      const currentUserId = state.workspaceSettings.accountId || (!state.isSharedWorkspace ? 'local' : '');
      if (!currentUserId) {
        set({ layerNotice: { targetId: docId ? `board:${docId}` : 'board:local', text: '请先登录后创建私有草稿层' } });
        return '';
      }
      const layers = selectDocumentLayers(state, docId);
      const existingNames = new Set(layers.map(({ name }) => name));
      let name = '私有草稿';
      let index = 2;
      while (existingNames.has(name)) name = `私有草稿 ${index++}`;
      const id = `private:${crypto.randomUUID()}`;
      const layer: LayerMeta = {
        id, name, visible: true, locked: false, opacity: 1, visibility: 'private', ownerUserId: currentUserId,
      };
      commitLayers(docId, { layers: [...layers, layer], layerMode: 'manual', activeLayerId: id });
      return id;
    },
    renameLayer: (id: LayerId, name: string, explicitDocId?: string) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      const layers = selectDocumentLayers(state, docId);
      const layer = layers.find((item) => item.id === id);
      const trimmed = name.trim();
      if (!layer || !trimmed || trimmed === layer.name) return;
      commitLayers(docId, {
        layers: layers.map((item) => item === layer ? { ...layer, name: trimmed } : item),
        layerMode: 'manual', ...(isWritableLayer(layer) ? { activeLayerId: id } : {}),
      });
    },
    reorderLayer: (id: LayerId, destination: LayerId, explicitDocId?: string) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      const layers = [...selectDocumentLayers(state, docId)];
      const from = layers.findIndex((item) => item.id === id);
      const to = layers.findIndex((item) => item.id === destination);
      if (from < 0 || to < 0 || from === to) return;
      const [layer] = layers.splice(from, 1);
      layers.splice(to, 0, layer);
      commitLayers(docId, { layers, layerMode: 'manual' });
    },
    deleteLayer: (id: LayerId, explicitDocId?: string) => {
      const state = get();
      const docId = layerOwner(explicitDocId);
      if (docId !== null && !state.documents.some((doc) => doc.id === docId)) return;
      const doc = state.documents.find((item) => item.id === docId);
      const layers = selectDocumentLayers(state, docId);
      const layer = layers.find((item) => item.id === id);
      if (!layer || layer.system || layer.locked || !layers.some((item) => item.id !== id && isWritableLayer(item))) return;
      const edits: TargetBatchEdit[] = [];
      for (const collection of inkCollections) {
        for (const key of Object.keys(state[collection])) {
          const targetId = key as CanvasTargetId;
          if (documentIdForTarget(targetId) !== docId) continue;
          const removed = state[collection][targetId].flatMap((entity, index) =>
            entityLayerId(entity, layers) === id ? [{ entity, index }] : []);
          if (removed.length) edits.push({ collection, targetId, removed, inserted: [] } as TargetEdit);
        }
      }
      const next = layers.filter((item) => item.id !== id);
      edits.push(layerEdit(docId, {
        layers: next,
        ...((doc ? doc.activeLayerId : state.activeLayerId) === id ? { activeLayerId: resolveManualLayer(next)?.id } : {}),
      }));
      runtime.commitWorkspace(docId ? workspaceIdForDocument(state.documents, docId) : historyWorkspaceId(state), edits);
    },
    getCreationLayer: creationLayer,
  };
}
