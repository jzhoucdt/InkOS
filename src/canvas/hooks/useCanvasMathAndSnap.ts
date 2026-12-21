import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { collectLeftExpressionStrokes, detectTrailingEquals, resolveHandwrittenMathPipeline } from '../../engine/handwrittenMath';
import { getWorkspaceOcrBackend } from '../../engine/localOcr';
import type { MathNoteResult } from '../../engine/mathNotes';
import { learnHandwritingFromAcceptedMath } from '../../engine/personalGlyphBank';
import { snapLine, type MagneticSnapOptions } from '../../engine/magneticSnap';
import { rulerSmoothingThreshold } from '../../engine/pressure';
import { computePointsBBox } from '../../engine/spatialIndex';
import { adjustSnappedShape, recognizeShapeWithGuide, snapRecognizedShape } from '../../engine/shapeSnap';
import { selectDocumentLayers, useInkStore } from '../../store/useInkStore';
import { resolveMathAutoMode } from '../../store/libraryState';
import { isWritableLayer } from '../../store/layers';
import type { ArtboardConfig, BBox, CanvasTargetId, LayerId, LayerMeta, PaperConfig, Stroke, StrokePoint } from '../../types/ink';
import { boxCorners } from '../geometry';
import type { Camera, Point } from '../geometry';
import { createComplexMathFallback, createMathAnswer, toggleMathAnswerPreview } from '../mathAnswerBubble';
import type { MathAnswer, MathAnswerContext } from '../mathAnswerBubble';
import { handwrittenMathOptions } from '../MathAnswerEditor';
import { createPaperSnapResolver } from '../paperRenderer';
import {
  holdGuideDuration,
  inlineMathEnabled,
  noStrokes,
  type CanvasViewport,
  type Gesture,
} from './types';

export interface UseCanvasMathAndSnapParams {
  targetId: CanvasTargetId;
  docId: string;
  active: boolean;
  disabled: boolean;
  mathEnabled: boolean;
  editsBlockedRef: MutableRefObject<boolean>;
  strokes: Stroke[];
  layers: LayerMeta[];
  authorVisible: (stroke: Stroke) => boolean;
  resolveLayer: (stroke: Stroke) => LayerId;
  paper: PaperConfig | undefined;
  artboard: ArtboardConfig | undefined;
  committedCamera: MutableRefObject<Camera>;
  liveCamera: MutableRefObject<Camera>;
  viewportRef: MutableRefObject<CanvasViewport>;
  gesture: MutableRefObject<Gesture | null>;
  predicted: MutableRefObject<StrokePoint[]>;
  onUserInteract?: (camera: Camera) => void;
  renderActiveRef: MutableRefObject<() => void>;
}

export function useCanvasMathAndSnap({
  targetId,
  docId,
  active,
  disabled,
  mathEnabled,
  editsBlockedRef,
  strokes,
  layers,
  authorVisible,
  resolveLayer,
  paper,
  artboard,
  committedCamera,
  liveCamera,
  viewportRef,
  gesture,
  predicted,
  onUserInteract,
  renderActiveRef,
}: UseCanvasMathAndSnapParams) {
  const mathRequest = useRef<{ timer: number; controller: AbortController; context: MathAnswerContext } | null>(null);
  const [pendingEquals, setPendingEquals] = useState<BBox | null>(null);
  const mathAnswerRef = useRef<MathAnswer | null>(null);
  const [mathAnswer, setMathAnswer] = useState<MathAnswer | null>(null);
  const [editingMath, setEditingMath] = useState(false);
  const holdTimer = useRef(0);

  const abortMathRequest = useCallback((clearIndicator = true) => {
    const request = mathRequest.current;
    if (!request) return;
    mathRequest.current = null;
    clearTimeout(request.timer);
    request.controller.abort();
    if (clearIndicator) setPendingEquals(null);
  }, []);

  const dismissMathAnswer = useCallback(() => {
    abortMathRequest();
    if (!mathAnswerRef.current) return;
    mathAnswerRef.current = null;
    setMathAnswer(null);
    setEditingMath(false);
  }, [abortMathRequest]);

  const mathInputIsCurrent = useCallback(
    (input: readonly Stroke[], layerId: LayerId): boolean => {
      const state = useInkStore.getState();
      if (
        !inlineMathEnabled(state.workspaceSettings) ||
        !isWritableLayer(selectDocumentLayers(state, docId).find((layer) => layer.id === layerId))
      ) {
        return false;
      }
      const latest = state.strokesByTarget[targetId] ?? noStrokes;
      // Saving a transcription replaces the stroke objects without changing the handwriting.
      return (
        latest === input ||
        (latest.length === input.length &&
          latest.every(
            (stroke, i) =>
              stroke.id === input[i].id &&
              stroke.points === input[i].points &&
              stroke.snappedShape === input[i].snappedShape,
          ))
      );
    },
    [docId, targetId],
  );

  useLayoutEffect(() => {
    const context = mathAnswer ?? mathRequest.current?.context;
    if (!active || disabled || !mathEnabled || (context && !mathInputIsCurrent(context.input, context.layerId))) {
      dismissMathAnswer();
    }
  }, [active, disabled, mathEnabled, targetId, strokes, layers, mathAnswer, mathInputIsCurrent, dismissMathAnswer]);

  useLayoutEffect(() => () => abortMathRequest(false), [abortMathRequest]);

  const showMathAnswer = useCallback((answer: MathAnswer): void => {
    mathAnswerRef.current = answer;
    setMathAnswer(answer);
    setEditingMath(false);
  }, []);

  const resolveMathAnswer = useCallback(
    (context: MathAnswerContext, evaluation: MathNoteResult): void => {
      showMathAnswer(
        createMathAnswer(context, evaluation, targetId, useInkStore.getState().workspaceSettings.mathResultFormat),
      );
    },
    [showMathAnswer, targetId],
  );

  const toggleMathAnswerFormat = useCallback((): void => {
    const answer = mathAnswerRef.current;
    if (answer?.kind === 'resolved' && answer.hasAlternateFormat) {
      showMathAnswer(toggleMathAnswerPreview(answer, targetId));
    }
  }, [showMathAnswer, targetId]);

  const queueMathAnswer = useCallback(
    (stroke: Stroke): void => {
      const state = useInkStore.getState();
      const mode = resolveMathAutoMode(state.workspaceSettings);
      if (mode === 'off') return;

      if (!inlineMathEnabled(state.workspaceSettings)) return;
      const input = state.strokesByTarget[targetId] ?? noStrokes;
      const layerStrokes = input.filter((item) => authorVisible(item) && resolveLayer(item) === stroke.layerId);
      const equalsBounds = detectTrailingEquals(layerStrokes, stroke.id);
      if (!equalsBounds) return;
      const expressionStrokes = collectLeftExpressionStrokes(layerStrokes, equalsBounds);
      if (!expressionStrokes.length) return;

      dismissMathAnswer();
      const expressionBounds = computePointsBBox([
        ...boxCorners(equalsBounds),
        ...expressionStrokes.flatMap(({ bbox }) => boxCorners(bbox)),
      ]);
      const context = {
        expressionBounds,
        equalsBounds,
        brush: stroke.brush,
        layerId: stroke.layerId,
        input,
        expressionStrokes,
      };
      const controller = new AbortController();
      const run = async () => {
        const { signal } = controller;
        if (signal.aborted || !mathInputIsCurrent(input, stroke.layerId)) return;
        const { workspaceSettings } = useInkStore.getState();
        const backend = getWorkspaceOcrBackend(workspaceSettings);
        const { answer, complexFallback, ocrAvailable, recognizedExpression, evalStatus, evalError } =
          await resolveHandwrittenMathPipeline(
            { clusterId: `math:${stroke.id}`, strokes: expressionStrokes },
            isTauri() || Boolean(backend.backendUrl) ? backend : undefined,
            { ...handwrittenMathOptions(workspaceSettings), signal },
          );
        if (signal.aborted || !mathInputIsCurrent(input, stroke.layerId)) return;

        const autoMode = resolveMathAutoMode(workspaceSettings);
        if (answer) {
          resolveMathAnswer(context, answer);
        } else if (autoMode === 'always' && complexFallback) {
          showMathAnswer(
            createComplexMathFallback(context, ocrAvailable, recognizedExpression, evalStatus, evalError),
          );
        }
        // Silent suggestions only show a bubble when an answer resolves.
      };
      const timer = window.setTimeout(() => {
        void run()
          .catch((error: unknown) => {
            if (!controller.signal.aborted) console.error(error);
          })
          .finally(() => {
            if (mathRequest.current?.controller === controller) {
              mathRequest.current = null;
              setPendingEquals(null);
            }
          });
      }, 450);
      mathRequest.current = { timer, controller, context };
      setPendingEquals(equalsBounds);
    },
    [authorVisible, dismissMathAnswer, mathInputIsCurrent, resolveLayer, resolveMathAnswer, showMathAnswer, targetId],
  );

  const acceptMathAnswer = useCallback(
    (answer = mathAnswerRef.current, learn = true): void => {
      if (editsBlockedRef.current) return;
      dismissMathAnswer();
      if (answer?.kind !== 'resolved' || !mathInputIsCurrent(answer.input, answer.layerId)) return;
      const { addStroke, addNote, workspaceSettings } = useInkStore.getState();
      if (answer.strokes.length) {
        const added = answer.strokes.map((stroke) => addStroke(stroke, answer.layerId));
        if (added.some((accepted) => accepted !== false)) onUserInteract?.(liveCamera.current);
      } else {
        const now = Date.now();
        const added = addNote({
          id: crypto.randomUUID(),
          targetId,
          layerId: 'ai-notes',
          x: answer.equalsBounds.maxX + 8,
          y: answer.equalsBounds.minY,
          width: 160,
          height: 64,
          content: answer.result,
          collapsed: false,
          createdAt: now,
          updatedAt: now,
        });
        if (added !== false) onUserInteract?.(liveCamera.current);
      }
      if (learn && workspaceSettings.autoLearnHandwriting !== false && answer.expressionStrokes?.length) {
        void learnHandwritingFromAcceptedMath(answer.expression, answer.expressionStrokes).catch(() => undefined);
      }
    },
    [dismissMathAnswer, editsBlockedRef, liveCamera, mathInputIsCurrent, onUserInteract, targetId],
  );

  const magneticOptions = useCallback((): MagneticSnapOptions => {
    if (!useInkStore.getState().magneticSnapEnabled) return { enabled: false };
    return { paperLine: createPaperSnapResolver(paper, committedCamera.current, viewportRef.current.dpr, artboard) };
  }, [artboard, committedCamera, paper, viewportRef]);

  const updateRuler = useCallback(
    (g: Extract<Gesture, { kind: 'draw' }>, point: Point): void => {
      if (g.stroke.brush.smoothing < rulerSmoothingThreshold) return;
      const [first] = g.stroke.points;
      const last = g.stroke.points.at(-1);
      if (!first || !last || first === last) return;
      const { start, end, guide } = snapLine(first, last, magneticOptions(), g.shift);
      g.stroke.rulerSnap =
        start !== first || end !== last ? { start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y } } : undefined;
      g.magnetic = guide && { guide, point };
    },
    [magneticOptions],
  );

  const startHold = useCallback(
    (g: Extract<Gesture, { kind: 'draw' }>, point: StrokePoint): void => {
      clearTimeout(holdTimer.current);
      const stylus = useInkStore.getState().stylusSettings;
      if (!stylus.holdToSnapEnabled || g.stroke.brush.kind === 'highlighter' || g.stroke.brush.kind === 'neon') return;
      g.hold = point;
      holdTimer.current = window.setTimeout(() => {
        if (gesture.current !== g || g.stroke.points.length < 3 || g.snapped) return;
        const recognized = recognizeShapeWithGuide(g.stroke.points, magneticOptions(), g.shift);
        if (!recognized) return;
        const { fitted, shape, guide } = recognized;
        const anchor = fitted.center ?? fitted.points[0];
        const handle =
          fitted.center && fitted.rx !== undefined
            ? {
                x: anchor.x + fitted.rx * Math.cos(fitted.angle ?? 0),
                y: anchor.y + fitted.rx * Math.sin(fitted.angle ?? 0),
              }
            : fitted.kind === 'line' || fitted.kind === 'arrow'
              ? fitted.points[1]
              : fitted.points.reduce((best, p) =>
                  Math.hypot(p.x - anchor.x, p.y - anchor.y) > Math.hypot(best.x - anchor.x, best.y - anchor.y)
                    ? p
                    : best,
                );
        const start = g.stroke.points[g.stroke.points.length - 1];
        g.snapped = { shape: fitted, anchor, handle, start, label: start };
        g.stroke.rulerSnap = undefined;
        g.stroke.snappedShape = shape;
        predicted.current = [];
        g.magnetic = guide && { guide, point: start, expiresAt: performance.now() + holdGuideDuration };
        renderActiveRef.current();
      }, stylus.holdToSnapDelayMs);
    },
    [gesture, magneticOptions, predicted, renderActiveRef],
  );

  const updateRecognizedShape = useCallback(
    (g: Extract<Gesture, { kind: 'draw' }>, at: Point): void => {
      if (!g.snapped) return;
      const { shape, anchor, handle, start } = g.snapped;
      const adjusted = adjustSnappedShape(shape, anchor, {
        x: handle.x + at.x - start.x,
        y: handle.y + at.y - start.y,
      });
      const snapped = snapRecognizedShape(adjusted, magneticOptions(), g.shift);
      g.stroke.snappedShape = snapped.shape;
      g.snapped.label = at;
      g.magnetic = snapped.guide && {
        guide: snapped.guide,
        point: at,
        expiresAt: performance.now() + holdGuideDuration,
      };
    },
    [magneticOptions],
  );

  return {
    mathRequest,
    pendingEquals,
    mathAnswerRef,
    mathAnswer,
    editingMath,
    setEditingMath,
    dismissMathAnswer,
    mathInputIsCurrent,
    resolveMathAnswer,
    toggleMathAnswerFormat,
    queueMathAnswer,
    acceptMathAnswer,
    holdTimer,
    magneticOptions,
    updateRuler,
    startHold,
    updateRecognizedShape,
  };
}
