// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';
import * as inkRasterClient from '../../workers/inkRasterClient';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { strokeBounds } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import * as strokeRenderer from '../strokeRenderer';
import * as tileCacheModule from '../tileCache';
import { getTileCacheStats, InkTileCache } from '../tileCache';

const targetId = 'board:tile-cache-pool';

function makeStroke(
  id: string,
  layerId: string,
  kind: Stroke['brush']['kind'],
  color: string,
  coordinates: readonly (readonly [number, number])[],
): Stroke {
  const points = coordinates.map(([x, y], timestamp) => ({ x, y, pressure: 0.65, tiltX: 0, tiltY: 0, timestamp }));
  const brush = { id: kind, name: kind, kind, color, size: 12, opacity: 1, smoothing: 0.4 };
  return {
    id, targetId, layerId, brush, points, bbox: strokeBounds({ brush, points }), pointerType: 'pen',
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
}

function mockContext(canvas: HTMLCanvasElement | TestBitmap) {
  return {
    canvas, beginPath: vi.fn(), clearRect: vi.fn(), clip: vi.fn(), drawImage: vi.fn(), fill: vi.fn(),
    fillRect: vi.fn(), rect: vi.fn(), resetTransform: vi.fn(), restore: vi.fn(), save: vi.fn(), setTransform: vi.fn(),
    stroke: vi.fn(), setLineDash: vi.fn(),
  };
}

class TestBitmap {
  private readonly context = mockContext(this);

  constructor(public width: number, public height: number) {}

  getContext() { return this.context; }
}

function mountInkCanvas(strokes: Stroke[]) {
  const board = newDocument('board', 'Tile Cache Pool Test', 'tile-cache-pool');
  const initial = useInkStore.getInitialState();
  useInkStore.setState({
    ...initial,
    documents: [board],
    activeTabId: board.id,
    activeTool: 'gel',
    activeBrushPreset: initial.brushSlots.find(({ kind }) => kind === 'gel')!,
    strokesByTarget: { [targetId]: strokes },
    magneticSnapEnabled: false,
    stylusSettings: { ...initial.stylusSettings, holdToSnapEnabled: false },
  }, true);

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('OffscreenCanvas', TestBitmap);
  vi.stubGlobal('Path2D', class {
    moveTo() {}
    lineTo() {}
    quadraticCurveTo() {}
    closePath() {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  const contexts = new Map<HTMLCanvasElement, ReturnType<typeof mockContext>>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    if (!contexts.has(this)) contexts.set(this, mockContext(this));
    return contexts.get(this) as unknown as CanvasRenderingContext2D;
  } as unknown as HTMLCanvasElement['getContext']);

  const seenCaches = new Set<InkTileCache>();
  const origSetContent = InkTileCache.prototype.setContent;
  vi.spyOn(InkTileCache.prototype, 'setContent').mockImplementation(function (this: InkTileCache, ...args) {
    seenCaches.add(this);
    return origSetContent.apply(this, args);
  });

  let peakTileBytes = 0;
  const origPaint = InkTileCache.prototype.paint;
  vi.spyOn(InkTileCache.prototype, 'paint').mockImplementation(function (this: InkTileCache, ...args) {
    const result = origPaint.apply(this, args);
    peakTileBytes = Math.max(peakTileBytes, getTileCacheStats().bytes);
    return result;
  });

  const registerSpy = vi.spyOn(tileCacheModule, 'registerTileCache');
  const clearSpy = vi.spyOn(InkTileCache.prototype, 'clear');
  const releaseSpy = vi.spyOn(inkRasterClient, 'releaseRasterStrokes');
  const rasterizeSpy = vi.spyOn(inkRasterClient, 'rasterizeInkTileIncrementally');
  const drawSpy = vi.spyOn(strokeRenderer, 'drawStroke');

  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);

  function ActivateTarget() {
    const { setActiveTarget } = useCanvasInteraction();
    useLayoutEffect(() => setActiveTarget(targetId), [setActiveTarget]);
    return null;
  }

  act(() => {
    root.render(
      <CanvasInteractionProvider onOpenPdf={() => {}}>
        <ActivateTarget />
        <InkCanvas targetId={targetId} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    );
  });

  return {
    mount,
    board,
    seenCaches,
    registerSpy,
    clearSpy,
    releaseSpy,
    rasterizeSpy,
    drawSpy,
    getPeakTileBytes: () => peakTileBytes,
    resetPeakTileBytes: () => { peakTileBytes = getTileCacheStats().bytes; },
    unmount: () => {
      act(() => root.unmount());
      mount.remove();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('persistent ref-backed InkTileCache pool', () => {
  const sampleStrokes = () => [
    makeStroke('hl-1', 'tool:highlighter', 'highlighter', '#ffe025', [[40, 60], [220, 60]]),
    makeStroke('gel-1', 'tool:gel', 'gel', '#17243a', [[40, 140], [220, 140]]),
    makeStroke('pencil-1', 'tool:pencil', 'pencil', '#334155', [[40, 220], [220, 220]]),
  ];

  it('allocates zero new InkTileCache instances on layer rename and lock toggle', () => {
    const harness = mountInkCanvas(sampleStrokes());
    try {
      const initialCaches = harness.seenCaches.size;
      const initialStats = getTileCacheStats();
      expect(initialCaches).toBeGreaterThanOrEqual(2);
      expect(initialStats.entries).toBeGreaterThan(0);

      harness.registerSpy.mockClear();
      harness.clearSpy.mockClear();
      harness.releaseSpy.mockClear();
      harness.drawSpy.mockClear();

      act(() => useInkStore.getState().renameLayer('tool:gel', 'Main Ink'));
      act(() => useInkStore.getState().renameLayer('tool:highlighter', 'Yellow Marker'));
      act(() => useInkStore.getState().setLayerLocked('tool:gel', true));
      act(() => useInkStore.getState().setLayerLocked('tool:gel', false));
      act(() => useInkStore.getState().setLayerLocked('tool:highlighter', true));

      expect(harness.seenCaches.size).toBe(initialCaches);
      expect(harness.registerSpy).not.toHaveBeenCalled();
      expect(harness.clearSpy).not.toHaveBeenCalled();
      expect(harness.releaseSpy).not.toHaveBeenCalled();
      expect(harness.drawSpy).not.toHaveBeenCalled();
      expect(getTileCacheStats()).toEqual(initialStats);
    } finally {
      harness.unmount();
    }
  });

  it('updates CSS opacity and visibility on single-layer bands without clearing tiles or releasing raster strokes', () => {
    const harness = mountInkCanvas(sampleStrokes());
    try {
      const initialCaches = harness.seenCaches.size;
      const initialStats = getTileCacheStats();
      const highlighterCanvas = harness.mount.querySelector<HTMLCanvasElement>('.ink-static-canvas[data-layer-id="tool:highlighter"]')!;
      expect(highlighterCanvas).toBeTruthy();
      expect(highlighterCanvas.style.mixBlendMode).toBe('multiply');
      expect(highlighterCanvas.style.opacity).toBe('1');

      harness.registerSpy.mockClear();
      harness.clearSpy.mockClear();
      harness.releaseSpy.mockClear();
      harness.rasterizeSpy.mockClear();
      harness.drawSpy.mockClear();
      harness.resetPeakTileBytes();

      for (const opacity of [0.8, 0.55, 0.3, 0.1, 0.75]) {
        act(() => useInkStore.getState().setLayerOpacity('tool:highlighter', opacity));
        expect(highlighterCanvas.style.opacity).toBe(String(opacity));
        expect(highlighterCanvas.style.mixBlendMode).toBe('multiply');
      }

      act(() => useInkStore.getState().setLayerVisibility('tool:highlighter', false));
      expect(highlighterCanvas.style.visibility).toBe('hidden');
      act(() => useInkStore.getState().setLayerVisibility('tool:highlighter', true));
      expect(highlighterCanvas.style.visibility).toBe('');

      expect(harness.seenCaches.size).toBe(initialCaches);
      expect(harness.registerSpy).not.toHaveBeenCalled();
      expect(harness.clearSpy).not.toHaveBeenCalled();
      expect(harness.releaseSpy).not.toHaveBeenCalled();
      expect(harness.rasterizeSpy).not.toHaveBeenCalled();
      expect(harness.drawSpy).not.toHaveBeenCalled();
      expect(getTileCacheStats()).toEqual(initialStats);
      expect(harness.getPeakTileBytes()).toBeLessThanOrEqual(initialStats.bytes);
    } finally {
      harness.unmount();
    }
  });

  it('invalidates only the owning multi-layer band on opacity drag and keeps merged-band CSS opacity inactive', () => {
    const harness = mountInkCanvas(sampleStrokes());
    try {
      const initialCaches = harness.seenCaches.size;
      const mergedCanvas = harness.mount.querySelector<HTMLCanvasElement>('.ink-static-canvas:not([data-layer-id])')!;
      expect(mergedCanvas).toBeTruthy();
      expect(mergedCanvas.style.opacity).toBe('');

      harness.registerSpy.mockClear();
      harness.clearSpy.mockClear();
      harness.releaseSpy.mockClear();
      harness.drawSpy.mockClear();

      act(() => useInkStore.getState().setLayerOpacity('tool:gel', 0.45));

      expect(mergedCanvas.style.opacity).toBe('');
      expect(harness.seenCaches.size).toBe(initialCaches);
      expect(harness.registerSpy).not.toHaveBeenCalled();
      expect(harness.clearSpy).not.toHaveBeenCalled();
      expect(harness.releaseSpy).not.toHaveBeenCalled();
      // Only strokes from the merged band should be redrawn; the highlighter band stays untouched.
      const drawnIds = new Set(harness.drawSpy.mock.calls.map(([, stroke]) => stroke.id));
      expect(drawnIds.has('gel-1')).toBe(true);
      expect(drawnIds.has('pencil-1')).toBe(true);
      expect(drawnIds.has('hl-1')).toBe(false);
    } finally {
      harness.unmount();
    }
  });

  it('clears only removed bands on visibility toggle without a transient 2x tile memory spike', () => {
    const harness = mountInkCanvas(sampleStrokes());
    try {
      const initialCaches = harness.seenCaches.size;
      const baselineBytes = getTileCacheStats().bytes;
      expect(baselineBytes).toBeGreaterThan(0);

      harness.registerSpy.mockClear();
      harness.clearSpy.mockClear();
      harness.drawSpy.mockClear();
      harness.resetPeakTileBytes();

      // Hide every layer belonging to the merged ink band so that only that band is removed.
      const mergedLayerIds = ['tool:pencil', 'tool:gel', 'tool:fountain', 'tool:engineering', 'tool:neon', 'tool:shape', 'ai-notes'];
      act(() => {
        for (const id of mergedLayerIds) useInkStore.getState().setLayerVisibility(id, false);
      });

      expect(harness.seenCaches.size).toBe(initialCaches);
      expect(harness.registerSpy).not.toHaveBeenCalled();
      expect(harness.clearSpy).toHaveBeenCalledTimes(1);
      // Highlighter band remains intact and is not redrawn.
      expect(harness.drawSpy.mock.calls.some(([, stroke]) => stroke.id === 'hl-1')).toBe(false);
      expect(getTileCacheStats().bytes).toBeGreaterThan(0);
      expect(getTileCacheStats().bytes).toBeLessThan(baselineBytes);
      expect(harness.getPeakTileBytes()).toBeLessThanOrEqual(baselineBytes);
    } finally {
      harness.unmount();
    }
  });

  it('unregisters and clears every pooled InkTileCache on unmount', () => {
    const harness = mountInkCanvas(sampleStrokes());
    const pooledCount = harness.seenCaches.size;
    expect(pooledCount).toBeGreaterThanOrEqual(2);
    expect(getTileCacheStats().entries).toBeGreaterThan(0);

    harness.clearSpy.mockClear();
    harness.unmount();

    expect(harness.clearSpy).toHaveBeenCalledTimes(pooledCount);
    expect(getTileCacheStats()).toEqual({ entries: 0, bytes: 0 });
  });

  it('benchmarks zero cache reallocations, zero raster releases, and 1x peak tile bytes across layer metadata edits', () => {
    const harness = mountInkCanvas(sampleStrokes());
    try {
      const initialCaches = harness.seenCaches.size;
      const baselineBytes = getTileCacheStats().bytes;
      harness.releaseSpy.mockClear();
      harness.rasterizeSpy.mockClear();
      harness.resetPeakTileBytes();

      act(() => useInkStore.getState().renameLayer('tool:gel', 'Bench Ink'));
      act(() => useInkStore.getState().setLayerLocked('tool:gel', true));
      act(() => useInkStore.getState().setLayerLocked('tool:gel', false));
      for (let step = 1; step <= 10; step++) {
        act(() => useInkStore.getState().setLayerOpacity('tool:highlighter', 1 - step * 0.08));
      }
      act(() => useInkStore.getState().setLayerVisibility('tool:highlighter', false));
      act(() => useInkStore.getState().setLayerVisibility('tool:highlighter', true));
      act(() => useInkStore.getState().setLayerOpacity('tool:gel', 0.6));

      const metrics = {
        newCacheAllocations: harness.seenCaches.size - initialCaches,
        releaseRasterStrokesCalls: harness.releaseSpy.mock.calls.length,
        workerRasterizeCallsOnSingleLayer: harness.rasterizeSpy.mock.calls.length,
        baselineTileBytes: baselineBytes,
        peakTileBytes: harness.getPeakTileBytes(),
      };

      expect(metrics.newCacheAllocations).toBe(0);
      expect(metrics.releaseRasterStrokesCalls).toBe(0);
      expect(metrics.peakTileBytes).toBeLessThanOrEqual(baselineBytes);
    } finally {
      harness.unmount();
    }
  });
});
