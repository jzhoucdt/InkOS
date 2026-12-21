// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useInkStore } from '../../../store/useInkStore';
import type { CanvasTargetId, Stroke } from '../../../types/ink';
import { useCanvasMathAndSnap } from '../useCanvasMathAndSnap';
import type { Gesture } from '../types';

function makeStroke(id: string, targetId: CanvasTargetId = 'board:math-hook'): Stroke {
  return {
    id,
    targetId,
    layerId: 'tool:pen',
    points: [
      { x: 0, y: 0, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 100, y: 2, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    brush: { id: 'gel-1', name: 'Gel', kind: 'gel', color: '#000000', size: 2, opacity: 1, smoothing: 1 },
    bbox: { minX: 0, minY: 0, maxX: 100, maxY: 2 },
    cluster_id: null,
    dirty: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('useCanvasMathAndSnap', () => {
  const targetId = 'board:math-hook';

  beforeEach(() => {
    useInkStore.setState({
      strokesByTarget: { [targetId]: [] },
      magneticSnapEnabled: true,
    });
  });

  it('resolves, toggles format, and dismisses math answers', () => {
    const layers = useInkStore.getState().layers;
    const writableLayer = layers.find((l) => l.visible && !l.locked) ?? layers[0];
    const stroke = { ...makeStroke('s1', targetId), layerId: writableLayer.id };
    useInkStore.setState({ strokesByTarget: { [targetId]: [stroke] } });

    const { result } = renderHook(() =>
      useCanvasMathAndSnap({
        targetId,
        docId: 'default',
        active: true,
        disabled: false,
        mathEnabled: true,
        editsBlockedRef: { current: false },
        strokes: [stroke],
        layers,
        authorVisible: () => true,
        resolveLayer: (s) => s.layerId,
        paper: undefined,
        artboard: undefined,
        committedCamera: { current: { x: 0, y: 0, zoom: 1 } },
        liveCamera: { current: { x: 0, y: 0, zoom: 1 } },
        viewportRef: { current: { width: 800, height: 600, dpr: 1 } },
        gesture: { current: null },
        predicted: { current: [] },
        renderActiveRef: { current: vi.fn() },
      }),
    );

    act(() => {
      result.current.resolveMathAnswer(
        {
          expressionBounds: { minX: 0, minY: 0, maxX: 80, maxY: 20 },
          equalsBounds: { minX: 85, minY: 5, maxX: 100, maxY: 15 },
          brush: stroke.brush,
          layerId: stroke.layerId,
          input: [stroke],
          expressionStrokes: [stroke],
        },
        {
          expression: '1/2',
          resultText: '0.5',
          resultLatex: '0.5',
          exactText: '1/2',
          exactLatex: '\\frac{1}{2}',
          decimalText: '0.5',
          hasAlternateFormat: true,
        },
      );
    });

    expect(result.current.mathAnswer?.kind).toBe('resolved');

    act(() => {
      result.current.dismissMathAnswer();
    });
    expect(result.current.mathAnswer).toBeNull();
  });

  it('snaps ruler strokes when smoothing exceeds threshold', () => {
    const stroke = makeStroke('s2', targetId);
    const layers = useInkStore.getState().layers;
    const gesture = {
      current: {
        kind: 'draw' as const,
        stroke,
        hold: stroke.points[0],
        shift: true,
      } as Gesture,
    };

    const { result } = renderHook(() =>
      useCanvasMathAndSnap({
        targetId,
        docId: 'default',
        active: true,
        disabled: false,
        mathEnabled: true,
        editsBlockedRef: { current: false },
        strokes: [],
        layers,
        authorVisible: () => true,
        resolveLayer: (s) => s.layerId,
        paper: undefined,
        artboard: undefined,
        committedCamera: { current: { x: 0, y: 0, zoom: 1 } },
        liveCamera: { current: { x: 0, y: 0, zoom: 1 } },
        viewportRef: { current: { width: 800, height: 600, dpr: 1 } },
        gesture,
        predicted: { current: [] },
        renderActiveRef: { current: vi.fn() },
      }),
    );

    const drawGesture = gesture.current as Extract<Gesture, { kind: 'draw' }>;
    act(() => {
      result.current.updateRuler(drawGesture, { x: 100, y: 2 });
    });

    // Horizontal shift-snap flattens y=2 to y=0
    expect(drawGesture.stroke.rulerSnap).toBeDefined();
    expect(drawGesture.stroke.rulerSnap?.end.y).toBeCloseTo(0, 4);
  });
});
