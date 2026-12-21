// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { useInkStore } from '../../../store/useInkStore';
import { CanvasStrokeIndex } from '../../canvasStrokeIndex';
import { emptySelection } from '../../geometry';
import { useCanvasRendering } from '../useCanvasRendering';

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

describe('useCanvasRendering', () => {
  it('builds a layer stack isolating highlighter ink and computing ink boundaries', () => {
    const rootEl = document.createElement('div');
    Object.defineProperty(rootEl, 'clientWidth', { value: 640 });
    Object.defineProperty(rootEl, 'clientHeight', { value: 480 });
    const layers = useInkStore.getState().layers;
    const canvasStrokes = new CanvasStrokeIndex();
    const visibleLayers = new Set(layers.filter((l) => l.visible).map((l) => l.id));
    const layerOrder = new Map(layers.map((l, i) => [l.id, i]));
    const layerOpacity = new Map(layers.map((l) => [l.id, l.opacity]));

    const { result } = renderHook(() =>
      useCanvasRendering({
        targetId: 'board:render-hook',
        root: { current: rootEl },
        rootRect: { current: null },
        snapPill: { current: null },
        finite: false,
        offscreen: false,
        previewing: false,
        paper: undefined,
        artboard: undefined,
        darkPaper: false,
        tool: 'gel',
        magneticSnapEnabled: true,
        camera: { x: 0, y: 0, zoom: 1 },
        zoom: 1,
        committedCamera: { current: { x: 0, y: 0, zoom: 1 } },
        viewportRef: { current: { width: 640, height: 480, dpr: 1 } },
        sync: null,
        storedStrokes: [],
        strokes: [],
        hiddenAuthorIds: [],
        authorVisible: () => true,
        authorOpacity: () => 1,
        layers,
        manualLayer: undefined,
        visibleLayers,
        layerOrder,
        layerOpacity,
        resolveLayer: (s) => s.layerId,
        imageLayer: (img) => img.layerId ?? 'images',
        noteLayer: (n) => n.layerId ?? 'text',
        canEdit: () => true,
        canvasStrokes,
        objects: { ...emptySelection, docRefs: [], pageFrames: [] },
        hasSelection: false,
        selectedIds: new Set(),
        selectedPreview: emptySelection,
        transform: null,
        refreshEraseSelection: vi.fn(),
        gesture: { current: null },
        predicted: { current: [] },
        pendingStrokes: { current: [] },
        laserTrails: { current: [] },
        lastCanvasPointer: { current: null },
        mathAnswerRef: { current: null },
        mathAnswer: null,
        editingMath: false,
      }),
    );

    expect(result.current.stack.some((entry) => entry.kind === 'ink')).toBe(true);
    expect(result.current.firstInk).toBeGreaterThanOrEqual(0);
    expect(result.current.lastInk).toBeGreaterThanOrEqual(result.current.firstInk);
    expect(result.current.viewport.width).toBe(640);
    expect(result.current.viewport.height).toBe(480);
    expect(result.current.canvasProps.width).toBe(Math.round(640 * result.current.viewport.dpr));
  });
});
