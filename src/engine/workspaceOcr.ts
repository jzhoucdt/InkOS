import { useEffect, useRef } from 'react';
import { useOptionalWritingSource } from '../canvas/canvasInteraction';
import { isWritingFrozen, subscribeWritingFreeze } from '../runtime/writingFreeze';
import { evaluateMathNote } from './mathNotes';
import { assignDirtyClusters } from './cluster';
import { collectLeftExpressionStrokes, detectTrailingEquals } from './handwrittenMath';
import { createLocalOcrProvider, getWorkspaceOcrBackend, isGuestMathAvailable } from './localOcr';
import { useCollabStore } from '../store/collabStore';
import { getIncrementalStrokeChanges, useInkStore } from '../store/useInkStore';
import type { BBox, CanvasTargetId, Stroke } from '../types/ink';
import { hashStrokeIds } from './transcriptionFingerprint';

export const MAX_AUTO_OCR_CLUSTER_STROKES = 120;

const EMPTY_STROKES: readonly Stroke[] = [];

const trailingEquals = /[=\uff1d]\s*(?:\$\$?|\\[\])])?$/;
const symbolicCommand = /^(?:solve|diff|integrate)\s*\(/i;

function clusterBox(strokes: Stroke[]): BBox {
  return strokes.reduce((box, { bbox }) => ({ minX: Math.min(box.minX, bbox.minX), minY: Math.min(box.minY, bbox.minY),
    maxX: Math.max(box.maxX, bbox.maxX), maxY: Math.max(box.maxY, bbox.maxY) }), strokes[0].bbox);
}

function endsWithHandwrittenEquals(group: Stroke[], bbox: BBox): boolean {
  const last = group[group.length - 1];
  const equals = detectTrailingEquals(group, last.id);
  return Boolean(equals && equals.maxX >= bbox.maxX - last.brush.size
    && collectLeftExpressionStrokes(group.filter(({ layerId }) => layerId === last.layerId), equals).length);
}

function sameStrokeGeometry(left: Stroke, right: Stroke): boolean {
  return left.id === right.id && left.targetId === right.targetId && left.layerId === right.layerId
    && left.updatedAt === right.updatedAt && left.createdAt === right.createdAt && left.dirty === right.dirty
    && left.pointerType === right.pointerType && left.pressureGamma === right.pressureGamma
    && left.points === right.points && left.bbox === right.bbox && left.brush === right.brush
    && left.shape === right.shape && left.rulerSnap === right.rulerSnap;
}

function isTranscriptionWriteback(
  removed: readonly Stroke[], inserted: readonly Stroke[],
): boolean {
  if (removed.length !== inserted.length || removed.length === 0) return false;
  const insertedById = new Map(inserted.map((stroke) => [stroke.id, stroke]));
  return removed.every((stroke) => {
    const replacement = insertedById.get(stroke.id);
    return replacement !== undefined && sameStrokeGeometry(stroke, replacement);
  });
}

export function useWorkspaceOcr(targetId: CanvasTargetId, writing: boolean, ready: boolean): void {
  const writingSource = useOptionalWritingSource();
  // Subscribe to geometry/content generations only. OCR write-back replaces the
  // stroke array and transcription fields, but must not cancel the remaining
  // clusters from the same generation.
  const settings = useInkStore((state) => state.workspaceSettings);
  const guest = useCollabStore((state) => state.mode === 'guest');
  const guestCanRecognize = useCollabStore((state) => state.permission === 'edit' && state.allowMathOcr && state.connectionStatus !== 'closed');
  const { mathAutoEval } = settings;
  const engine = guest && !guestCanRecognize ? 'disabled' : settings.ocrProvider;
  // Array identity is the store's cheap monotonic content token. It changes
  // when strokes change, while transcription write-back keeps the active OCR
  // run alive because the work itself is never cancelled by this selector.
  const strokes = useInkStore((state) => engine === 'disabled'
    ? EMPTY_STROKES
    : (state.strokesByTarget[targetId] ?? EMPTY_STROKES));
  const latestStrokes = useRef<readonly Stroke[]>(strokes);
  latestStrokes.current = strokes;
  const strokesRevision = useRef<{ strokes: readonly Stroke[] | undefined; value: number }>({ strokes: undefined, value: 0 });
  if (engine !== 'disabled' && strokesRevision.current.strokes !== strokes) {
    const delta = getIncrementalStrokeChanges(strokesRevision.current.strokes, strokes);
    if (delta.changed && !isTranscriptionWriteback(delta.removed, delta.inserted)) strokesRevision.current.value += 1;
    strokesRevision.current.strokes = strokes;
  }
  const strokesGeneration = strokesRevision.current.value;
  const { backendUrl, authToken, shareHeaders } = getWorkspaceOcrBackend(settings);
  const shareToken = shareHeaders?.['X-InkOS-Share-Token'];
  const shareSession = shareHeaders?.['X-InkOS-Share-Session'];
  useEffect(() => {
    if (!ready || writing || engine === 'disabled') return;
    const blocked = () => writingSource?.isWriting() || isWritingFrozen();
    let cancelRun: (() => void) | undefined;
    const schedule = () => {
      cancelRun?.();
      cancelRun = undefined;
      if (blocked() || !latestStrokes.current.length) return;
      const controller = new AbortController();
      const run = async () => {
        if (controller.signal.aborted || blocked()) return;
        const currentStrokes = latestStrokes.current;
        if (!currentStrokes.some(({ dirty, transcription, updatedAt }) =>
          dirty && (!transcription || updatedAt > transcription.updatedAt))) return;
        const roomHeaders = shareToken ? { 'X-InkOS-Share-Token': shareToken, 'X-InkOS-Share-Session': shareSession } : undefined;
        const provider = createLocalOcrProvider({ engine, backendUrl, authToken, shareHeaders: roomHeaders,
          ...(guest ? { mode: 'formula' } : {}) });
        const eligible = currentStrokes.filter(({ layerId, brush }) => layerId !== 'ai-notes' && !['highlighter', 'eraser'].includes(brush.kind));
        const groups = new Map<string, Stroke[]>();
        assignDirtyClusters(eligible).forEach(({ cluster_id }, index) => {
          if (!cluster_id) return;
          const group = groups.get(cluster_id);
          if (group) group.push(eligible[index]);
          else groups.set(cluster_id, [eligible[index]]);
        });
        for (const group of groups.values()) {
          if (controller.signal.aborted || blocked() || (guest && (!roomHeaders || !isGuestMathAvailable(roomHeaders)))) return;
          if (group.length > MAX_AUTO_OCR_CLUSTER_STROKES) continue;
          const ids = group.map(({ id }) => id).sort();
          const savedIds = new Set(group.flatMap(({ cluster_id }) => cluster_id ? [cluster_id] : []));
          if (!group.some(({ dirty, transcription, updatedAt }) => dirty && (!transcription || updatedAt > transcription.updatedAt))) continue;
          if (group.some(({ transcription }) => transcription?.source === 'cloud-vlm') && group.every(({ transcription }) => transcription)) continue;
          const clusterId = savedIds.size === 1 ? [...savedIds][0] : `ocr:${ids[0]}`;
          try {
            const result = await provider.recognize({ clusterId, strokes: group }, controller.signal);
            if (controller.signal.aborted || blocked()) return;
            if (guest && result.provider === 'heuristic') continue;
            const text = result.text.trim(), latex = result.latex?.trim();
            if (!text && !latex) continue;
            const bbox = clusterBox(group), updatedAt = Date.now();
            const state = useInkStore.getState();
            if (!state.saveLocalTranscription(group, { clusterId, text, latex, bbox, updatedAt,
              strokeCount: ids.length, strokeHash: hashStrokeIds(ids), source: 'local-ocr' })) continue;
            const recognized = text || latex || '';
            const content = symbolicCommand.test(recognized) && !trailingEquals.test(recognized) ? `= ${recognized}` : recognized;
            const math = mathAutoEval ? evaluateMathNote(content) : null;
            if (math) {
              if (!math.plotPoints && ([text, latex ?? ''].some((value) => trailingEquals.test(value))
                || endsWithHandwrittenEquals(group, bbox))) continue;
              const id = `math:${targetId}:${clusterId}`;
              if (state.notesByTarget[targetId]?.some((note) => note.id === id)) state.updateNote(targetId, id, { content });
              else state.addNote({ id, targetId, layerId: 'ai-notes', content, x: bbox.minX, y: bbox.maxY + 8,
                width: 240, height: math.plotPoints ? 170 : 112, collapsed: false, createdAt: updatedAt, updatedAt });
            }
          } catch (error) {
            if (!controller.signal.aborted) console.error(error);
          }
        }
      };
      const timer = setTimeout(() => { void run().catch(console.error); }, 950);
      cancelRun = () => { clearTimeout(timer); controller.abort(); };
    };
    const unsubscribeWriting = writingSource?.subscribeWriting(schedule);
    const unsubscribeFreeze = subscribeWritingFreeze(schedule);
    schedule();
    return () => {
      unsubscribeWriting?.();
      unsubscribeFreeze();
      cancelRun?.();
    };
  }, [authToken, backendUrl, engine, guest, mathAutoEval, ready, shareToken, shareSession, strokesGeneration, targetId, writing, writingSource]);
}

export function WorkspaceOcrSubscription({ targetId, writing = false, ready }: {
  targetId: CanvasTargetId | null | undefined;
  writing?: boolean;
  ready: boolean;
}) {
  useWorkspaceOcr(targetId ?? ('' as CanvasTargetId), writing, ready && Boolean(targetId));
  return null;
}
