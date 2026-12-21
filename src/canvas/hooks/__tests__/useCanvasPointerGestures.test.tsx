// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useInkStore } from '../../../store/useInkStore';
import { CanvasStrokeIndex } from '../../canvasStrokeIndex';
import { emptySelection } from '../../geometry';
import { PalmRejectionController } from '../../palmRejection';
import { clampFiniteStrokeBBox, cropPoint, getTransform, initialTransform, sanitizeCamera } from '../types';
import { useCanvasPointerGestures } from '../useCanvasPointerGestures';

describe('useCanvasPointerGestures & hook pure helpers', () => {
  it('sanitizes cameras, clamps finite stroke bboxes, and computes move transforms', () => {
    expect(sanitizeCamera({ x: Number.NaN, y: 1e9, zoom: 50 })).toEqual({ x: 0, y: 1e7, zoom: 5 });
    expect(
      clampFiniteStrokeBBox(
        { minX: -50, minY: -50, maxX: 500, maxY: 500 },
        { minX: 0, minY: 0, maxX: 200, maxY: 200 },
        10,
      ),
    ).toEqual({ minX: -10, minY: -10, maxX: 210, maxY: 210 });

    const moved = getTransform(
      {
        kind: 'transform',
        handle: 'move',
        start: { x: 10, y: 20 },
        box: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
        moved: false,
        preview: initialTransform,
      },
      { x: 35, y: 50 },
      false,
    );
    expect(moved.matrix.e).toBe(25);
    expect(moved.matrix.f).toBe(30);

    const cropped = cropPoint({ x: 10, y: 20, width: 100, height: 50 } as never, { x: 60, y: 45 });
    expect(cropped).toEqual({ x: 0.5, y: 0.5 });
  });

  it('wires rootHandlers and dismisses math answer on Escape keydown', () => {
    const rootEl = document.createElement('div');
    const layers = useInkStore.getState().layers;
    const dismissMathAnswer = vi.fn();
    const flushWheelTransformRef = { current: () => {} };

    const { result } = renderHook(() =>
      useCanvasPointerGestures({
        targetId: 'board:gesture-hook',
        root: { current: rootEl },
        nib: { current: null },
        sidePill: { current: null },
        snapPill: { current: null },
        finite: false,
        disabled: false,
        readOnly: false,
        offscreen: false,
        offscreenRef: { current: false },
        editsBlocked: false,
        editsBlockedRef: { current: false },
        pickingLinkTarget: false,
        collabPage: undefined,
        tool: 'gel',
        brush: useInkStore.getState().activeBrushPreset,
        wheelZoomSensitivity: undefined,
        camera: { x: 0, y: 0, zoom: 1 },
        zoom: 1,
        liveCamera: { current: { x: 0, y: 0, zoom: 1 } },
        viewport: { width: 800, height: 600, dpr: 1 },
        spaceHeld: { current: false },
        palm: new PalmRejectionController(),
        sync: null,
        liveRoom: () => null,
        sendLiveInk: vi.fn(),
        setActiveTarget: vi.fn(),
        setWriting: vi.fn(),
        local: (e) => ({ x: e.clientX, y: e.clientY }),
        updateCamera: vi.fn(),
        zoomAt: vi.fn(),
        pan: vi.fn(),
        strokes: [],
        layers,
        layerOrder: new Map(layers.map((l, i) => [l.id, i])),
        layerOpacity: new Map(layers.map((l) => [l.id, l.opacity])),
        resolveLayer: (s) => s.layerId,
        imageLayer: (img) => img.layerId ?? 'images',
        noteLayer: (n) => n.layerId ?? 'text',
        canEdit: () => true,
        canvasStrokes: new CanvasStrokeIndex(),
        objects: { ...emptySelection, docRefs: [], pageFrames: [] },
        editableObjects: { notes: [], clips: [], docRefs: [], images: [], pageFrames: [] },
        targetAnchors: [],
        movingFrameBounds: [],
        snapTargetBounds: [],
        hasSelection: false,
        box: null,
        selectionIds: [],
        setSelectionIds: vi.fn(),
        setTransform: vi.fn(),
        crop: null,
        setCrop: vi.fn(),
        setNoteId: vi.fn(),
        gesture: { current: null },
        predicted: { current: [] },
        pendingStrokes: { current: [] },
        laserTrails: { current: [] },
        lastPointer: { current: null },
        lastCanvasPointer: { current: null },
        releasePen: { current: undefined },
        activeFrame: { current: 0 },
        maskHover: { current: null },
        maskPeeks: { current: new Map() },
        animateMaskPeeks: vi.fn(),
        resetMaskHover: vi.fn(),
        renderActive: vi.fn(),
        holdTimer: { current: 0 },
        magneticOptions: () => ({ enabled: false }),
        updateRuler: vi.fn(),
        startHold: vi.fn(),
        updateRecognizedShape: vi.fn(),
        mathRequest: { current: null },
        mathAnswerRef: { current: { kind: 'resolved' } as never },
        editingMath: false,
        setEditingMath: vi.fn(),
        dismissMathAnswer,
        queueMathAnswer: vi.fn(),
        acceptMathAnswer: vi.fn(),
        makeNote: vi.fn(),
        openPageFrame: vi.fn(),
        flushWheelTransformRef,
      }),
    );

    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    act(() => {
      result.current.rootHandlers.onKeyDown({
        key: 'Escape',
        preventDefault,
        stopPropagation,
      } as never);
    });

    expect(preventDefault).toHaveBeenCalled();
    expect(dismissMathAnswer).toHaveBeenCalled();
    expect(flushWheelTransformRef.current).toBe(result.current.flushWheelTransform);
  });
});
