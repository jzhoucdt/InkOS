import { useEffect } from 'react';
import { handwritingFtsEntries, markdownFtsEntry, replaceTargetFts } from './ftsIndex';
import { inkDb } from './inkDb';
import { getIncrementalStrokeChanges, useInkStore } from '../store/useInkStore';
import type { CanvasTargetId } from '../types/ink';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { enqueueLegacyStrokeIdsForCleanup } from './legacyStrokeCleanup';

export function useWorkspaceIndex(ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    const schedule = (targetId: CanvasTargetId, source: 'markdown' | 'handwriting') => {
      const key = `${source}:${targetId}`;
      const previous = pending.get(key);
      if (previous !== undefined) clearTimeout(previous);
      pending.set(key, setTimeout(() => {
        pending.delete(key);
        void (async () => {
          const current = useInkStore.getState();
          let entries;
          if (source === 'markdown') {
            const notes = current.notesByTarget[targetId] ?? await inkDb.notes.where('targetId').equals(targetId).toArray();
            entries = notes.map(markdownFtsEntry);
          } else {
            let strokes = current.strokesByTarget[targetId];
            if (!strokes) {
              const streamed: typeof current.strokesByTarget[typeof targetId] = [];
              const legacyIds: string[] = [];
              await inkDb.strokes.where('targetId').equals(targetId).each((stroke) => {
                if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
                streamed.push(stripLegacyTranscriptionStrokeIds(stroke));
              });
              if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(inkDb, legacyIds);
              strokes = streamed;
            }
            entries = handwritingFtsEntries(targetId, strokes);
          }
          await replaceTargetFts(targetId, source, entries);
        })().catch(console.error);
      }, 2500));
    };
    const update: Parameters<typeof useInkStore.subscribe>[0] = (state, previous) => {
      if (!previous.hydrated && state.hydrated) return;
      const evicted = previous.hydratedWorkspaceIds.some((id) => !state.hydratedWorkspaceIds.includes(id));
      const refresh = (targets: string[]) => new Set(targets as CanvasTargetId[]);
      if (state.notesByTarget !== previous.notesByTarget) {
        for (const id of refresh([...Object.keys(state.notesByTarget), ...Object.keys(previous.notesByTarget)])) {
          if (state.notesByTarget[id] === previous.notesByTarget[id]) continue;
          if (evicted && !state.notesByTarget[id]) continue;
          schedule(id, 'markdown');
        }
      }
      if (state.strokesByTarget !== previous.strokesByTarget) {
        for (const id of refresh([...Object.keys(state.strokesByTarget), ...Object.keys(previous.strokesByTarget)])) {
          if (state.strokesByTarget[id] === previous.strokesByTarget[id]) continue;
          if (evicted && !state.strokesByTarget[id]) continue;
          const before = previous.strokesByTarget[id] ?? [];
          const after = state.strokesByTarget[id] ?? [];
          const delta = getIncrementalStrokeChanges(previous.strokesByTarget[id], after);
          if (!delta.changed) continue;
          if (delta.recorded && delta.removed.length === 0 && delta.inserted.length > 0
            && delta.inserted.every((stroke) => !stroke.transcription)) continue;
          if (before.every((stroke) => !stroke.transcription) && after.every((stroke) => !stroke.transcription)) continue;
          schedule(id, 'handwriting');
        }
      }
    };
    const unsubscribe = useInkStore.subscribe(update);
    return () => {
      unsubscribe();
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, [ready]);
}
