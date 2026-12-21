import { strokeBounds, type Point } from '../../canvas/geometry';
import { computePointsBBox, sliceStrokeByEraser, StrokeSpatialIndex } from '../../engine/spatialIndex';
import type { CanvasTargetId, EraserMode, Stroke } from '../../types/ink';
import {
  getIncrementalStrokeChanges,
  strokeEraseEdit,
  type ErasePreviewChange,
  type ErasePreviewListener,
  type EraseReplacements,
  type EraseSession,
  type InkGetState,
  type InkSetState,
  type InkStoreRuntime,
} from './types';

export const MAX_HYDRATED_WORKSPACES_LIMIT = 2;

export function createEraseSessionSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  function notifyErasePreview(targetId: CanvasTargetId, changes: readonly ErasePreviewChange[]): void {
    if (!changes.length) return;
    for (const listener of runtime.erasePreviewListeners.get(targetId) ?? []) listener(changes);
  }

  function publishErasePreview(targetId: CanvasTargetId, session: EraseSession): void {
    session.frame = undefined;
    if (runtime.eraseSessions.get(targetId) !== session) return;
    const changes: ErasePreviewChange[] = [];
    if (runtime.erasePreviewListeners.has(targetId)) {
      for (const [original, change] of session.pending) {
        changes.push({
          original,
          previous: change.previous ?? [original],
          current: session.replacements.get(original) ?? [original],
          removed: [...change.removed],
          inserted: [...change.inserted],
        });
      }
    }
    session.pending.clear();
    notifyErasePreview(targetId, changes);
  }

  function getPublishedErasePreview(targetId: CanvasTargetId): EraseReplacements | undefined {
    const session = runtime.eraseSessions.get(targetId);
    if (!session?.replacements.size) return undefined;
    if (!session.pending.size) return session.replacements;
    // Only a new consumer or a changed committed source needs a snapshot.
    const published = new Map(session.replacements);
    for (const [original, { previous }] of session.pending) {
      if (previous) published.set(original, previous);
      else published.delete(original);
    }
    return published.size ? published : undefined;
  }

  function discardEraseSession(targetId: CanvasTargetId): EraseSession | undefined {
    const session = runtime.eraseSessions.get(targetId);
    if (!session) return undefined;
    runtime.eraseSessions.delete(targetId);
    if (session.frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(session.frame);
    return session;
  }

  function resetPublishedErasePreview(targetId: CanvasTargetId, session: EraseSession): void {
    if (!runtime.erasePreviewListeners.has(targetId)) return;
    const changes: ErasePreviewChange[] = [];
    for (const [original, fragments] of session.replacements) {
      const pending = session.pending.get(original);
      const previous = pending ? pending.previous : fragments;
      if (previous) changes.push({ original, previous, current: [original], removed: previous, inserted: [original] });
    }
    notifyErasePreview(targetId, changes);
  }

  function clearErasePreview(targetId: CanvasTargetId): void {
    const session = discardEraseSession(targetId);
    if (session && get().hydratedWorkspaceIds.length > MAX_HYDRATED_WORKSPACES_LIMIT) {
      runtime.scheduleWorkspaceLimit(runtime.workspaceCache());
    }
    if (get().erasePreviewByTarget[targetId]) {
      const preview = { ...get().erasePreviewByTarget };
      delete preview[targetId];
      set({ erasePreviewByTarget: preview });
    }
    if (session) resetPublishedErasePreview(targetId, session);
  }

  runtime.discardEraseSession = discardEraseSession;
  runtime.resetPublishedErasePreview = resetPublishedErasePreview;
  runtime.clearErasePreview = clearErasePreview;

  return {
    erasePreviewByTarget: {} as Partial<Record<CanvasTargetId, EraseReplacements>>,

    beginEraseSession: (targetId: CanvasTargetId) => {
      clearErasePreview(targetId);
      const source = get().strokesByTarget[targetId];
      runtime.eraseSessions.set(targetId, {
        source,
        index: new StrokeSpatialIndex(source),
        owners: new WeakMap(),
        replacements: new Map(),
        pending: new Map(),
      });
    },
    applyLiveErase: (targetId: CanvasTargetId, points: readonly Point[], radius: number, mode: EraserMode) => {
      const session = runtime.eraseSessions.get(targetId);
      if (!session || !points.length || !Number.isFinite(radius) || radius < 0) return;
      const state = get();
      const source = state.strokesByTarget[targetId];
      if (session.source !== source) {
        const { removed, inserted } = getIncrementalStrokeChanges(session.source, source ?? []);
        for (const stroke of removed) {
          for (const part of session.replacements.get(stroke) ?? [stroke]) session.index.remove(part.id);
        }
        for (const stroke of inserted) {
          for (const part of session.replacements.get(stroke) ?? [stroke]) session.index.insert(part);
        }
        session.source = source;
      }
      const layers = runtime.editableStrokeLayers(state, targetId);
      for (const stroke of session.index.queryViewport(computePointsBBox(points, radius))) {
        if (!layers(stroke)) continue;
        const slices = sliceStrokeByEraser(stroke, points, radius + stroke.brush.size * .25);
        if (slices.length === 1 && slices[0] === stroke) continue;

        const original = session.owners.get(stroke) ?? stroke;
        const previous = session.replacements.get(original);
        let change = session.pending.get(original);
        if (!change) {
          change = { previous, removed: new Set(), inserted: new Set() };
          session.pending.set(original, change);
        }
        if (!change.inserted.delete(stroke)) change.removed.add(stroke);

        const fragments = mode === 'partial' ? slices.map((slice) =>
          slice.pointerType ? { ...slice, bbox: strokeBounds(slice) } : slice) : [];
        if (previous) {
          const remaining: Stroke[] = [];
          for (const part of previous) {
            if (part === stroke) {
              for (const fragment of fragments) remaining.push(fragment);
            } else {
              remaining.push(part);
            }
          }
          session.replacements.set(original, remaining);
        } else {
          session.replacements.set(original, fragments);
        }
        session.index.remove(stroke.id);
        for (const fragment of fragments) {
          session.owners.set(fragment, original);
          session.index.insert(fragment);
          change.inserted.add(fragment);
        }
      }
      if (!session.pending.size || session.frame !== undefined) return;
      if (!state.erasePreviewByTarget[targetId]) {
        set({ erasePreviewByTarget: { ...get().erasePreviewByTarget, [targetId]: session.replacements } });
      }
      if (runtime.eraseSessions.get(targetId) !== session) return;
      if (typeof requestAnimationFrame === 'function') {
        session.frame = requestAnimationFrame(() => publishErasePreview(targetId, session));
      } else {
        publishErasePreview(targetId, session);
      }
    },
    getPublishedErasePreview,
    subscribeErasePreview: (targetId: CanvasTargetId, listener: ErasePreviewListener) => {
      let listeners = runtime.erasePreviewListeners.get(targetId);
      if (!listeners) runtime.erasePreviewListeners.set(targetId, listeners = new Set());
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) runtime.erasePreviewListeners.delete(targetId);
      };
    },
    commitEraseSession: (targetId: CanvasTargetId) => {
      const session = runtime.eraseSessions.get(targetId);
      if (!session) return;
      if (session.replacements.size) {
        const state = get();
        const layers = runtime.editableStrokeLayers(state, targetId);
        runtime.commit(targetId, strokeEraseEdit(state.strokesByTarget[targetId] ?? [], (stroke) =>
          layers(stroke) ? session.replacements.get(stroke) : undefined));
      }
      clearErasePreview(targetId);
    },
    cancelEraseSession: clearErasePreview,
  };
}
