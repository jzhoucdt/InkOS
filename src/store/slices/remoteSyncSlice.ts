import { workspaceContainsTarget, workspaceContentScope } from '../../db/workspaceContent';
import { stripLegacyTranscriptionStrokeIds } from '../../engine/transcriptionFingerprint';
import { revertBatch } from '../../sync/aclClient';
import { documentIdForTarget } from '../../sync/syncClient';
import { useCollabStore } from '../collabStore';
import { normalizePageFrame } from '../pageFrames';
import { invalidateAnchorPreviewCache } from '../spatialLinkPreview';
import type { CanvasPageFrame, CanvasTargetId, RemoteSessionState, Stroke } from '../../types/ink';
import {
  compareTargetRows,
  emptyPendingEntities,
  groupTargetRows,
  recordIncrementalStrokeChange,
  type AiBatch,
  type AiBatchUndo,
  type ByTarget,
  type InkGetState,
  type InkSetState,
  type InkStore,
  type InkStoreRuntime,
  type RemoteWorkspaceBatch,
  type TargetRows,
} from './types';

export function createRemoteSyncSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  function hasUnflushedWorkspaceEdit(workspaceId: string, collection: RemoteWorkspaceBatch['collection'], id: string): boolean {
    const key = collection === 'spatialLinks' ? collection : (`${collection}ByTarget` as const);
    return runtime.pendingEntities[key].has(id) || Boolean(runtime.writingEntities?.[key].has(id)) ||
      Boolean(runtime.streamLocalEdits.get(workspaceId)?.has(`${collection}:${id}`));
  }

  function beginRemoteWorkspaceBatches(workspaceId: string): void {
    const entry = runtime.workspaceEntry(runtime.workspaceCache(), workspaceId);
    entry.remoteRows ??= emptyPendingEntities();
    runtime.streamLocalEdits.set(workspaceId, new Set());
  }

  function applyRemoteWorkspaceBatch(workspaceId: string, batch: RemoteWorkspaceBatch): void {
    const state = get();
    const cache = runtime.workspaceCache();
    if (cache.activeId !== workspaceId && !state.hydratedWorkspaceIds.includes(workspaceId) &&
        !state.hydratingWorkspaceIds.includes(workspaceId)) return;
    const entry = runtime.workspaceEntry(cache, workspaceId);
    if (entry.deleted) return;
    const { collection, documentIds, deleteIds = [] } = batch;
    const remote = entry.remoteRows ??= emptyPendingEntities();
    const scope = entry.scope ??= workspaceContentScope(workspaceId, state.documents);
    if (documentIds) {
      entry.remoteDocumentIds ??= new Set();
      for (const id of documentIds) entry.remoteDocumentIds.add(id);
    }
    const belongs = (targetId: CanvasTargetId) => workspaceContainsTarget(scope, targetId)
      || Boolean(documentIds?.has(documentIdForTarget(targetId)));
    const clean = (id: string) => !hasUnflushedWorkspaceEdit(workspaceId, collection, id);
    const deletes = new Set(deleteIds.filter(clean));
    if (collection === 'spatialLinks') {
      const puts = new Map((batch.puts ?? []).filter(({ id, workspaceId: owner }) => owner === workspaceId && clean(id))
        .map((row) => [row.id, row]));
      for (const id of deletes) remote.spatialLinks.set(id, null);
      for (const [id, row] of puts) remote.spatialLinks.set(id, row);
      const links = state.spatialLinks.flatMap((row) => {
        if (row.workspaceId !== workspaceId) return [row];
        const put = puts.get(row.id);
        puts.delete(row.id);
        return put ? [put] : deletes.has(row.id) ? [] : [row];
      }).concat([...puts.values()]);
      if (links.length !== state.spatialLinks.length || links.some((link, index) => link !== state.spatialLinks[index])) {
        set({ spatialLinks: links });
        invalidateAnchorPreviewCache();
      }
      return;
    }

    const key = `${collection}ByTarget` as const;
    const overlay: Map<string, TargetRows | null> = remote[key];
    const byTarget: ByTarget<TargetRows> = state[key];
    const puts = new Map<string, TargetRows>();
    for (let row of batch.puts ?? []) {
      if (!clean(row.id) || !belongs(row.targetId)) continue;
      if (collection === 'strokes') row = stripLegacyTranscriptionStrokeIds(row as Stroke);
      if (collection === 'pageFrames') row = normalizePageFrame(row as CanvasPageFrame);
      puts.set(row.id, row);
    }
    for (const id of deletes) overlay.set(id, null);
    for (const [id, row] of puts) overlay.set(id, row);
    const additions = groupTargetRows([...puts.values()]);
    const targets = new Set(Object.keys(additions) as CanvasTargetId[]);
    if (deletes.size || puts.size) {
      for (const target of Object.keys(byTarget) as CanvasTargetId[]) {
        if (!targets.has(target) && belongs(target) && byTarget[target].some(({ id }) => deletes.has(id) || puts.has(id))) {
          targets.add(target);
        }
      }
    }
    let next: ByTarget<TargetRows> | undefined;
    for (const target of targets) {
      const previous = byTarget[target] ?? [];
      const existingIds = new Set(previous.map(({ id }) => id));
      const incoming = (additions[target] ?? []).filter(({ id }) => !existingIds.has(id));
      const rows: TargetRows[] = [];
      let index = 0;
      const seen = new Set<string>();
      for (const row of previous) {
        const put = puts.get(row.id);
        if (seen.has(row.id) || (put ? put.targetId !== target : deletes.has(row.id))) continue;
        seen.add(row.id);
        while (index < incoming.length && compareTargetRows(incoming[index], row) < 0) rows.push(incoming[index++]);
        rows.push(put ?? row);
      }
      rows.push(...incoming.slice(index));
      if (rows.length === previous.length && rows.every((row, i) => row === previous[i])) continue;
      next ??= { ...byTarget };
      next[target] = rows;
      (entry.targets ??= new Set()).add(target);
    }
    if (next) {
      set({ [key]: next } as Partial<InkStore>);
      invalidateAnchorPreviewCache();
    }
  }

  function finishRemoteWorkspaceBatches(workspaceId: string): void {
    const entry = runtime.workspaceCache().entries.get(workspaceId);
    if (entry?.remoteRows) {
      entry.remoteRows = undefined;
      entry.remoteDocumentIds = undefined;
      runtime.contentRevision++;
    }
    runtime.streamLocalEdits.delete(workspaceId);
  }

  function applyRoomStrokes(workspaceId: string, targetId: CanvasTargetId, changes: ReadonlyMap<string, Stroke | null>): boolean {
    const state = get();
    const entry = runtime.workspaceCache().entries.get(workspaceId);
    const mounted = useCollabStore.getState().committedStrokeIdsByTarget[targetId] !== undefined;
    if (state.activeTabId !== workspaceId || !state.hydratedWorkspaceIds.includes(workspaceId) ||
        entry?.deleted || entry?.remoteRows || runtime.eraseSessions.has(targetId) ||
        (!mounted && targetId !== `board:${workspaceId}`) ||
        !workspaceContainsTarget(entry?.scope ?? workspaceContentScope(workspaceId, state.documents), targetId)) return false;
    for (const id of changes.keys()) if (hasUnflushedWorkspaceEdit(workspaceId, 'strokes', id)) return false;

    const previous = state.strokesByTarget[targetId] ?? [];
    const removed: Stroke[] = [];
    const inserted = [...changes.values()].filter((row): row is Stroke => row !== null).sort(compareTargetRows);
    const next: Stroke[] = [];
    let index = 0;
    for (const row of previous) {
      if (changes.has(row.id)) {
        removed.push(row);
        continue;
      }
      while (index < inserted.length && compareTargetRows(inserted[index], row) < 0) next.push(inserted[index++]);
      next.push(row);
    }
    next.push(...inserted.slice(index));
    runtime.contentRevision++;
    if (!removed.length && !inserted.length) return true;
    if (entry) (entry.targets ??= new Set()).add(targetId);
    recordIncrementalStrokeChange(previous, next, removed, inserted);
    set({
      strokesByTarget: { ...state.strokesByTarget, [targetId]: next },
      ...runtime.unaffectedHistory(state, new Set(changes.keys())),
    });
    invalidateAnchorPreviewCache(targetId);
    return true;
  }

  return {
    userHasNavigatedLocally: false,
    localLastInteractionAt: 0,
    pendingRemoteHandoff: null as RemoteSessionState | null,
    recentAiBatch: null as (AiBatch & { undo?: AiBatchUndo }) | null,

    beginRemoteWorkspaceBatches,
    applyRemoteWorkspaceBatch,
    applyRoomStrokes,
    finishRemoteWorkspaceBatches,
    hasUnflushedWorkspaceEdit,
    markLocalNavigation: () => set({ userHasNavigatedLocally: true, localLastInteractionAt: Date.now() }),
    setPendingRemoteHandoff: (pendingRemoteHandoff: RemoteSessionState | null) => set({ pendingRemoteHandoff }),
    dismissPendingRemoteHandoff: () => set({ pendingRemoteHandoff: null }),
    recordAiBatch: (batch: AiBatch) => {
      if (!batch.batchId.trim() || batch.count <= 0) return;
      const previous = get().recentAiBatch;
      if (previous?.batchId !== batch.batchId) {
        set({ recentAiBatch: batch });
        return;
      }
      set({
        recentAiBatch: {
          ...previous,
          ...batch,
          count: previous.count + batch.count,
          timestamp: Math.max(previous.timestamp, batch.timestamp),
        },
      });
    },
    dismissAiBatch: () => set({ recentAiBatch: null }),
    undoAiBatch: async () => {
      const { recentAiBatch: batch, workspaceSettings: { serverUrl, authToken } } = get();
      if (!batch || batch.undo?.status === 'pending' || batch.undo?.status === 'success') return;
      const pending = { status: 'pending' } as const;
      set({ recentAiBatch: { ...batch, undo: pending } });
      let undo: AiBatchUndo;
      try {
        if (!serverUrl.trim() || navigator.onLine === false) {
          undo = { status: 'error', message: '无法连接同步服务器，请联网后重试' };
        } else {
          const { reverted, skipped } = await revertBatch(serverUrl, authToken, batch.batchId, true);
          const message = skipped.length
            ? `AI 的 ${reverted.length} 项修改已撤销（${skipped.length} 项因你随后编辑而跳过）`
            : `已撤销 AI 的 ${reverted.length} 项编辑`;
          undo = { status: 'success', message };
        }
      } catch {
        undo = { status: 'error', message: '撤销失败，请稍后重试' };
      }
      // Another batch may have arrived, or the user may have dismissed this one.
      const current = get().recentAiBatch;
      if (current?.undo === pending) set({ recentAiBatch: { ...current, undo } });
    },
  };
}
