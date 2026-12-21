// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useInkStore } from '../../../store/useInkStore';
import { CanvasStrokeIndex } from '../../canvasStrokeIndex';
import { emptySelection } from '../../geometry';
import { useCanvasClipboardAndImport } from '../useCanvasClipboardAndImport';

describe('useCanvasClipboardAndImport', () => {
  const targetId = 'board:clipboard-hook';

  beforeEach(() => {
    useInkStore.setState({
      notesByTarget: { [targetId]: [] },
      imagesByTarget: { [targetId]: [] },
      strokesByTarget: { [targetId]: [] },
      selectionByTarget: { [targetId]: [] },
    });
  });

  it('creates notes, registers canvas target commands, and handles clear()', () => {
    const layers = useInkStore.getState().layers;
    const canvasStrokes = new CanvasStrokeIndex();
    const visibleLayers = new Set(layers.filter((l) => l.visible).map((l) => l.id));
    const setNoteId = vi.fn();
    const setCrop = vi.fn();
    const setSelectionIds = vi.fn();
    const flushWheelTransform = vi.fn();
    let registeredActions: Record<string, unknown> | undefined;
    const register = vi.fn((_id, actions) => {
      registeredActions = actions as unknown as Record<string, unknown>;
      return () => {};
    });

    const { result } = renderHook(() =>
      useCanvasClipboardAndImport({
        targetId,
        root: { current: null },
        finite: false,
        disabled: false,
        editsBlocked: false,
        editsBlockedRef: { current: false },
        roomMathEnabled: true,
        workspaceId: undefined,
        paneId: undefined,
        linkContext: null,
        paper: undefined,
        artboard: undefined,
        darkPaper: false,
        includePaperBackground: true,
        layers,
        visibleLayers,
        resolveLayer: (s) => s.layerId,
        canvasStrokes,
        objects: { ...emptySelection, docRefs: [], pageFrames: [] },
        zoom: 1,
        viewport: { width: 800, height: 600, dpr: 1 },
        liveCamera: { current: { x: 0, y: 0, zoom: 1 } },
        lastPointer: { current: null },
        local: (e) => ({ x: e.clientX, y: e.clientY }),
        getCenter: () => ({ x: 400, y: 300 }),
        updateCamera: vi.fn(),
        zoomAt: vi.fn(),
        hasSelection: false,
        box: null,
        selection: emptySelection,
        selectionIds: ['n1'],
        setSelectionIds,
        selectedAnchors: [],
        crop: null,
        setCrop,
        setNoteId,
        mathAnswerRef: { current: null },
        mathRequest: { current: null },
        dismissMathAnswer: vi.fn(),
        flushWheelTransformRef: { current: flushWheelTransform },
        register,
        setActiveTarget: vi.fn(),
        onOpenPdf: vi.fn(),
        notify: vi.fn(),
      }),
    );

    expect(register).toHaveBeenCalledWith(targetId, expect.any(Object));

    act(() => {
      result.current.makeNote({ x: 100, y: 120 }, 'Test note');
    });
    expect(useInkStore.getState().notesByTarget[targetId]).toHaveLength(1);
    expect(useInkStore.getState().notesByTarget[targetId]?.[0]?.content).toBe('Test note');
    expect(setNoteId).toHaveBeenCalled();

    const cleared = (registeredActions?.clear as () => boolean)();
    expect(cleared).toBe(true);
    expect(flushWheelTransform).toHaveBeenCalled();
    expect(setSelectionIds).toHaveBeenCalledWith([]);
  });

  it('prevents default on dragover for file drops', () => {
    const layers = useInkStore.getState().layers;
    const { result } = renderHook(() =>
      useCanvasClipboardAndImport({
        targetId,
        root: { current: null },
        finite: false,
        disabled: false,
        editsBlocked: false,
        editsBlockedRef: { current: false },
        roomMathEnabled: true,
        workspaceId: undefined,
        paneId: undefined,
        linkContext: null,
        paper: undefined,
        artboard: undefined,
        darkPaper: false,
        includePaperBackground: true,
        layers,
        visibleLayers: new Set(layers.map((l) => l.id)),
        resolveLayer: (s) => s.layerId,
        canvasStrokes: new CanvasStrokeIndex(),
        objects: { ...emptySelection, docRefs: [], pageFrames: [] },
        zoom: 1,
        viewport: { width: 800, height: 600, dpr: 1 },
        liveCamera: { current: { x: 0, y: 0, zoom: 1 } },
        lastPointer: { current: null },
        local: (e) => ({ x: e.clientX, y: e.clientY }),
        getCenter: () => ({ x: 400, y: 300 }),
        updateCamera: vi.fn(),
        zoomAt: vi.fn(),
        hasSelection: false,
        box: null,
        selection: emptySelection,
        selectionIds: [],
        setSelectionIds: vi.fn(),
        selectedAnchors: [],
        crop: null,
        setCrop: vi.fn(),
        setNoteId: vi.fn(),
        mathAnswerRef: { current: null },
        mathRequest: { current: null },
        dismissMathAnswer: vi.fn(),
        flushWheelTransformRef: { current: vi.fn() },
        register: () => () => {},
        setActiveTarget: vi.fn(),
        onOpenPdf: vi.fn(),
        notify: vi.fn(),
      }),
    );

    const preventDefault = vi.fn();
    result.current.handleDragOver({
      preventDefault,
      dataTransfer: { types: ['Files'], dropEffect: 'none' },
    } as never);
    expect(preventDefault).toHaveBeenCalled();
  });
});
