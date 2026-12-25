// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCollabStore, type RemoteViewportEvent } from '../../store/collabStore';
import {
  canvasViewport, documentViewport, fitCanvasViewport, fitDocumentViewport,
  followedScrollTop, pageOffsetRatio, useDocumentFollow, useFollowCamera,
} from '../collabViewport';

afterEach(() => {
  cleanup();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('viewport adaptation', () => {
  it('contains a 1600 by 900 board in 800 by 600 with equal vertical padding and an aligned center', () => {
    const view = canvasViewport({ x: -200, y: 30, zoom: 2 }, { width: 1600, height: 900 });
    expect(view).toMatchObject({ centerX: 500, centerY: 210, visibleWidth: 800, visibleHeight: 450 });
    const camera = fitCanvasViewport(view, { width: 800, height: 600 });
    expect(camera).toEqual({ x: -100, y: 90, zoom: 1 });
    expect([100, 900].map(x => camera.x + x * camera.zoom)).toEqual([0, 800]);
    expect([-15, 435].map(y => camera.y + y * camera.zoom)).toEqual([75, 525]);
  });

  it('uses the original translation and scale for legacy or incomplete data', () => {
    const camera = { x: 123, y: 456, zoom: 1.5 };
    const size = { width: 800, height: 600 };
    expect(fitCanvasViewport(camera, size)).toEqual(camera);
    expect(fitCanvasViewport({ ...camera, centerX: 3, centerY: 4, visibleWidth: 0, visibleHeight: 240 }, size)).toEqual(camera);
  });

  it('can fit a presenter already at the local minimum zoom', () => {
    const view = canvasViewport({ x: 0, y: 0, zoom: .1 }, { width: 1600, height: 900 });
    expect(fitCanvasViewport(view, { width: 800, height: 600 })).toEqual({ x: 0, y: 75, zoom: .05 });
  });

  it('aligns the same PDF or DOCX region across different pane heights and page sizes', () => {
    const ratio = pageOffsetRatio(1100, 900, { top: 1000, height: 1000 });
    expect(ratio).toBe(.55);
    const view = { x: 0, y: 100, zoom: 1, scrollY: 1100 };
    const local = { top: 800, height: 800 };
    expect(followedScrollTop({ ...view, pageOffsetRatio: ratio }, 600, local)).toBe(940);
    expect(followedScrollTop(view, 600, local)).toBe(900);
    expect(followedScrollTop({ ...view, scrollY: 0 }, 600, local)).toBe(0);
  });
  it('guards zero or invalid page frame heights without returning NaN', () => {
    expect(pageOffsetRatio(100, 400, { top: 0, height: 0 })).toBe(0);
    expect(pageOffsetRatio(100, 0, { top: 0, height: 1000 })).toBe(0);
    const fallback = fitDocumentViewport({ x: 10, y: 20, zoom: 1.2 }, 0, 0, 1, { top: 0, height: 0 }, 0);
    expect(Number.isFinite(fallback.x) && Number.isFinite(fallback.y) && Number.isFinite(fallback.zoom)).toBe(true);
  });

  it('contain-fits normalized PDF/DOCX document viewports across different pane sizes', () => {
    // Leader: 1600x900 pane, zoomed 2x on 800x1000 base page (1600x2000 zoomed page)
    const leaderView = documentViewport(400, 650, 1600, 900, 2, { top: 100, height: 2000, width: 1600 }, 1600);
    expect(leaderView.visiblePageWidth).toBeCloseTo(1);
    expect(leaderView.visiblePageHeight).toBeCloseTo(0.45);
    expect(leaderView.pageCenterXRatio).toBeCloseTo(0.75);
    expect(leaderView.pageOffsetRatio).toBeCloseTo(0.5);

    // Follower: 800x600 pane at currentZoom=1 (800x1000 page) -> contain-fit zoom should be 1.0
    const fitted = fitDocumentViewport(leaderView, 800, 600, 1, { top: 50, height: 1000, width: 800 }, 800);
    expect(fitted.zoom).toBeCloseTo(1);
    expect(fitted.x).toBeCloseTo(200);
    expect(fitted.y).toBeCloseTo(250);

    // Legacy v0.9.x payload without visiblePageWidth/visiblePageHeight falls back cleanly
    const legacy = fitDocumentViewport({ x: 40, y: 100, zoom: 1.5, pageOffsetRatio: 0.5 }, 800, 600, 1.5, { top: 50, height: 1500, width: 1200 }, 1200);
    expect(legacy.zoom).toBeCloseTo(1.5);
    expect(legacy.x).toBe(40);
    expect(legacy.y).toBe(500);
  });
});

function followPeer() {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => window.clearTimeout(id)));
  useCollabStore.setState({ followingClientId: 'peer' });
}

it('tracks a changed target on the already scheduled frame with time-based exponential damping', () => {
  followPeer();
  let camera = { x: 0, y: 0, zoom: 1 };
  const { rerender } = renderHook((x: number) => useFollowCamera('peer', { x, y: 0, zoom: 1 },
    () => camera, (next) => { camera = next; }, () => false), { initialProps: 100 });
  act(() => vi.advanceTimersByTime(24));
  const first = camera.x;
  expect(first).toBeCloseTo(100 * (1 - Math.exp(-24 * .016)));
  rerender(200);
  expect(cancelAnimationFrame).not.toHaveBeenCalled();
  expect(camera.x).toBe(first);
  act(() => vi.advanceTimersByTime(8));
  expect(camera.x).toBeCloseTo(first + (200 - first) * (1 - Math.exp(-24 * .016)));
  act(() => vi.advanceTimersByTime(500));
  expect(camera.x).toBe(200);
  expect(vi.getTimerCount()).toBe(0);
});

it('snaps immediately on initial follow when snapOnStart is enabled, then damps subsequent moves', () => {
  followPeer();
  let camera = { x: 0, y: 0, zoom: 1 };
  const { rerender } = renderHook((x: number) => useFollowCamera('peer', { x, y: 0, zoom: 1 },
    () => camera, (next) => { camera = next; }, () => false, true, 'board:1'), { initialProps: 300 });
  act(() => vi.advanceTimersByTime(24));
  expect(camera.x).toBe(300);
  rerender(400);
  act(() => vi.advanceTimersByTime(24));
  expect(camera.x).toBeGreaterThan(300);
  expect(camera.x).toBeLessThan(400);
});

it('defers reader motion under ink, ignores subpixel drift, pauses on manual scroll, and locks during presentation mode', () => {
  followPeer();
  const pane = { current: document.createElement('div') };
  let writing = true;
  const event: RemoteViewportEvent = { type: 'viewport', clientId: 'peer', ts: 0, activeTargetId: 'pdf-page:doc:1',
    viewport: { x: 20, y: 10, zoom: 1, pageOffsetRatio: .5 } };
  const { result } = renderHook(() => useDocumentFollow(event, pane, { top: 20, height: 1000, width: 800 }, 400, 1, vi.fn(), () => writing, 800, 800));
  act(() => vi.advanceTimersByTime(100));
  expect(pane.current.scrollTop).toBe(0);
  writing = false;
  act(() => vi.advanceTimersByTime(500));
  expect(pane.current.scrollTop).toBe(320);

  // Subpixel rounding drift (<= 1.5px) must NOT self-cancel follow
  pane.current.scrollTop = 321;
  result.current();
  expect(useCollabStore.getState().followPaused).toBe(false);

  // Locked presentation mode must NOT detach on manual wheel/scroll (and restores camera)
  useCollabStore.setState({ presentationMode: true, presenterClientId: 'peer', presentationDetached: false });
  pane.current.scrollTop = 500;
  result.current();
  expect(useCollabStore.getState().followPaused).toBe(false);
  expect(pane.current.scrollTop).toBe(320);

  // Normal follow (non-presentation) pauses on genuine manual scroll
  useCollabStore.setState({ presentationMode: false, presenterClientId: null });
  pane.current.scrollTop = 400;
  result.current();
  expect(useCollabStore.getState()).toMatchObject({ followingClientId: 'peer', followPaused: true });
});
