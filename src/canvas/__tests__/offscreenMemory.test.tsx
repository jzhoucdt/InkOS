// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { PaperConfig, Stroke } from '../../types/ink';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvasInteraction';
import { strokeBounds } from '../geometry';
import { InkCanvas } from '../InkCanvas';
import * as paperRenderer from '../paperRenderer';
import * as strokeRenderer from '../strokeRenderer';
import { getTileCacheStats } from '../tileCache';

const targetId = 'board:offscreen-memory';

function makeStroke(id: string, x = 80, y = 90): Stroke {
  const points = [
    { x, y, pressure: 0.6, tiltX: 0, tiltY: 0, timestamp: 1 },
    { x: x + 120, y: y + 40, pressure: 0.6, tiltX: 0, tiltY: 0, timestamp: 2 },
  ];
  const brush = { id: 'gel', name: 'Gel', kind: 'gel' as const, color: '#17243a', size: 6, opacity: 1, smoothing: 0.4 };
  return {
    id, targetId, layerId: 'main', brush, points, bbox: strokeBounds({ brush, points }),
    pointerType: 'pen', cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  };
}

function mockContext(canvas: HTMLCanvasElement | TestBitmap) {
  return {
    canvas, beginPath: vi.fn(), clearRect: vi.fn(), clip: vi.fn(), drawImage: vi.fn(), fill: vi.fn(),
    fillRect: vi.fn(), lineTo: vi.fn(), moveTo: vi.fn(), rect: vi.fn(), resetTransform: vi.fn(),
    restore: vi.fn(), save: vi.fn(), setLineDash: vi.fn(), setTransform: vi.fn(), stroke: vi.fn(),
    strokeStyle: '', fillStyle: '', lineWidth: 1,
  };
}

class TestBitmap {
  private readonly context = mockContext(this);

  constructor(public width: number, public height: number) {}

  getContext() { return this.context; }
}

const defaultPaper: PaperConfig = { pattern: 'grid', tone: 'white', spacing: 28, opacity: 1 };

function setupDomEnv(width = 1200, height = 700, dpr = 1) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('OffscreenCanvas', TestBitmap);
  vi.stubGlobal('Path2D', class {
    moveTo() {}
    lineTo() {}
    quadraticCurveTo() {}
    closePath() {}
  });
  Object.defineProperty(window, 'devicePixelRatio', { value: dpr, configurable: true });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  const contexts = new Map<HTMLCanvasElement, ReturnType<typeof mockContext>>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    if (!contexts.has(this)) contexts.set(this, mockContext(this));
    return contexts.get(this) as unknown as CanvasRenderingContext2D;
  } as unknown as HTMLCanvasElement['getContext']);
  return contexts;
}

function ActivateTarget() {
  const { setActiveTarget } = useCanvasInteraction();
  useLayoutEffect(() => setActiveTarget(targetId), [setActiveTarget]);
  return null;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('InkCanvas offscreen and unmount memory release', () => {
  it('shrinks offscreen DOM canvases to 0x0, releases cached tile bitmaps, and repaints cleanly on return', () => {
    const board = newDocument('board', 'Offscreen memory', 'offscreen-memory');
    const ink = makeStroke('stroke-1');
    const initial = useInkStore.getInitialState();
    useInkStore.setState({
      ...initial,
      documents: [board],
      activeTabId: board.id,
      activeTool: 'gel',
      strokesByTarget: { [targetId]: [ink] },
      selectionByTarget: { [targetId]: [] },
    }, true);

    setupDomEnv(1200, 700, 1);
    const drawStrokeSpy = vi.spyOn(strokeRenderer, 'drawStroke').mockImplementation(() => {});
    const renderPaperSpy = vi.spyOn(paperRenderer, 'renderPaper').mockImplementation(() => {});

    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    const renderCanvas = (offscreen: boolean) => {
      act(() => root.render(
        <CanvasInteractionProvider onOpenPdf={() => {}}>
          <ActivateTarget />
          <InkCanvas targetId={targetId} paper={defaultPaper} zoom={1} initialOrigin={{ x: 0, y: 0 }} offscreen={offscreen} />
        </CanvasInteractionProvider>,
      ));
    };

    try {
      renderCanvas(false);
      const canvases = [...mount.querySelectorAll('canvas')];
      const staticCount = mount.querySelectorAll('.ink-static-canvas:not(.ink-selected-strokes)').length;
      expect(staticCount).toBeGreaterThanOrEqual(1);
      expect(canvases.length).toBe(staticCount + 3); // paper, static(s), live, active
      for (const canvas of canvases) {
        expect(canvas.width).toBe(1200);
        expect(canvas.height).toBe(700);
      }
      expect(getTileCacheStats().bytes).toBeGreaterThan(0);

      // Move offscreen: DOM canvases shrink to 0x0 and tile bitmaps are released immediately.
      renderCanvas(true);
      for (const canvas of [...mount.querySelectorAll('canvas')]) {
        expect(canvas.width).toBe(0);
        expect(canvas.height).toBe(0);
      }
      expect(getTileCacheStats().bytes).toBe(0);
      expect(getTileCacheStats().entries).toBe(0);

      // Return to visible: dimensions restore and strokes + paper repaint cleanly.
      drawStrokeSpy.mockClear();
      renderPaperSpy.mockClear();
      renderCanvas(false);
      for (const canvas of [...mount.querySelectorAll('canvas')]) {
        expect(canvas.width).toBe(1200);
        expect(canvas.height).toBe(700);
      }
      expect(getTileCacheStats().bytes).toBeGreaterThan(0);
      expect(renderPaperSpy).toHaveBeenCalled();
      expect(drawStrokeSpy.mock.calls.some(([, s]) => s.id === ink.id)).toBe(true);
    } finally {
      act(() => root.unmount());
    }
  });

  it('zeroes width and height of paper, static, live, active, and selection canvases on unmount', () => {
    const board = newDocument('board', 'Unmount cleanup', 'offscreen-memory');
    const ink = makeStroke('stroke-unmount');
    const initial = useInkStore.getInitialState();
    useInkStore.setState({
      ...initial,
      documents: [board],
      activeTabId: board.id,
      activeTool: 'select-lasso',
      strokesByTarget: { [targetId]: [ink] },
      selectionByTarget: { [targetId]: [ink.id] },
    }, true);

    setupDomEnv(1000, 600, 1);
    vi.spyOn(strokeRenderer, 'drawStroke').mockImplementation(() => {});
    vi.spyOn(paperRenderer, 'renderPaper').mockImplementation(() => {});

    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={() => {}}>
        <ActivateTarget />
        <InkCanvas targetId={targetId} paper={defaultPaper} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
      </CanvasInteractionProvider>,
    ));

    const paperEl = mount.querySelector<HTMLCanvasElement>('.ink-paper-canvas')!;
    const staticEl = mount.querySelector<HTMLCanvasElement>('.ink-static-canvas:not(.ink-selected-strokes)')!;
    const liveEl = mount.querySelector<HTMLCanvasElement>('.ink-live-canvas')!;
    const activeEl = mount.querySelector<HTMLCanvasElement>('.ink-active-canvas')!;
    const selectionEl = mount.querySelector<HTMLCanvasElement>('.ink-selected-strokes')!;
    const allCanvases = [paperEl, staticEl, liveEl, activeEl, selectionEl];

    for (const canvas of allCanvases) {
      expect(canvas).toBeTruthy();
      expect(canvas.width).toBe(1000);
      expect(canvas.height).toBe(600);
    }

    act(() => root.unmount());

    for (const canvas of allCanvases) {
      expect(canvas.width).toBe(0);
      expect(canvas.height).toBe(0);
    }
    expect(getTileCacheStats().bytes).toBe(0);
  });

  it('includes selectionCanvas in canvasCount for aggregate DPR budgeting when hasSelection is true', () => {
    const board = newDocument('board', 'Selection DPR budget', 'offscreen-memory');
    const ink = makeStroke('stroke-dpr');
    const initial = useInkStore.getInitialState();
    useInkStore.setState({
      ...initial,
      documents: [board],
      activeTabId: board.id,
      activeTool: 'select-lasso',
      strokesByTarget: { [targetId]: [ink] },
      selectionByTarget: { [targetId]: [] },
    }, true);

    // Viewport 2000x1000 at DPR 3 with paper + 1 static ink + live + active = 4 canvases.
    // Aggregate budget = 64,000,000 px:
    //   without selection (4 canvases): dpr = sqrt(64M / (2M * 4)) = sqrt(8) ~= 2.8284 -> width = 5657
    //   with selection    (5 canvases): dpr = sqrt(64M / (2M * 5)) = sqrt(6.4) ~= 2.5298 -> width = 5060
    setupDomEnv(2000, 1000, 3);
    vi.spyOn(strokeRenderer, 'drawStroke').mockImplementation(() => {});
    vi.spyOn(paperRenderer, 'renderPaper').mockImplementation(() => {});

    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);

    try {
      act(() => root.render(
        <CanvasInteractionProvider onOpenPdf={() => {}}>
          <ActivateTarget />
          <InkCanvas targetId={targetId} paper={defaultPaper} zoom={1} initialOrigin={{ x: 0, y: 0 }} />
        </CanvasInteractionProvider>,
      ));

      const staticCanvases = mount.querySelectorAll<HTMLCanvasElement>('.ink-static-canvas:not(.ink-selected-strokes)');
      const staticCanvas = staticCanvases[0]!;
      const baseCanvasCount = staticCanvases.length + 2 + 1; // static(s) + live + active + paper
      const expectedWithoutSelection = Math.round(2000 * Math.sqrt(64_000_000 / (2000 * 1000 * baseCanvasCount)));
      expect(staticCanvas.width).toBe(expectedWithoutSelection);

      act(() => {
        useInkStore.setState({ selectionByTarget: { [targetId]: [ink.id] } });
      });

      const selectionCanvas = mount.querySelector<HTMLCanvasElement>('.ink-selected-strokes')!;
      expect(selectionCanvas).toBeTruthy();
      const expectedWithSelection = Math.round(2000 * Math.sqrt(64_000_000 / (2000 * 1000 * (baseCanvasCount + 1))));
      expect(expectedWithSelection).toBeLessThan(expectedWithoutSelection);
      expect(staticCanvas.width).toBe(expectedWithSelection);
      expect(selectionCanvas.width).toBe(expectedWithSelection);
    } finally {
      act(() => root.unmount());
    }
  });
});
