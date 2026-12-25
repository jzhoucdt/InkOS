import { useLayoutEffect, useRef, type RefObject } from 'react';
import { getCollabRoomClient, useCollabStore, type RemoteViewportEvent } from '../store/collabStore';
import type { CanvasTargetId } from '../types/ink';
import type { Camera } from './geometry';

type Viewport = RemoteViewportEvent['viewport'];
type Size = { width: number; height: number };
export type PageFrame = { top: number; height: number; width?: number };

export function isPresentationLocked(): boolean {
  const room = useCollabStore.getState();
  return Boolean(room.presentationMode && !room.presentationDetached &&
    room.followingClientId && room.followingClientId === room.presenterClientId);
}

export function pauseFollowingViewport(): void {
  if (isPresentationLocked()) return;
  useCollabStore.getState().pauseFollow();
}

export const stopFollowingViewport = pauseFollowingViewport;

let isFollowingCameraUpdate = false;

export function publishRoomViewport(workspaceId: string | undefined, activeTargetId: CanvasTargetId,
  viewport: Viewport, page?: number): void {
  const room = useCollabStore.getState();
  if (!workspaceId || room.workspaceId !== workspaceId) return;
  const client = getCollabRoomClient();
  const event = { activeTargetId, viewport, page };
  // Keep a local snapshot for a presenter handoff, even when the camera is stationary on exit.
  if (isFollowingCameraUpdate || (room.followingClientId && !room.followPaused)) client?.rememberViewport(event);
  else client?.sendViewport(event);
}

export function canvasViewport({ x, y, zoom }: Camera, { width, height }: Size): Viewport {
  if (!width || !height) return { x, y, zoom };
  return { x, y, zoom, centerX: (width / 2 - x) / zoom, centerY: (height / 2 - y) / zoom,
    visibleWidth: width / zoom, visibleHeight: height / zoom };
}

export function fitCanvasViewport(view: Viewport, { width, height }: Size): Camera {
  const { centerX, centerY, visibleWidth, visibleHeight } = view;
  if (!width || !height || !visibleWidth || !visibleHeight || visibleWidth <= 0 || visibleHeight <= 0 ||
    centerX === undefined || centerY === undefined || ![centerX, centerY, visibleWidth, visibleHeight].every(Number.isFinite)) {
    return { x: view.x, y: view.y, zoom: Math.min(5, Math.max(.1, view.zoom)) };
  }
  const zoom = Math.min(5, width / visibleWidth, height / visibleHeight);
  return { zoom, x: width / 2 - centerX * zoom, y: height / 2 - centerY * zoom };
}

// Anchor the visible center to the page, even when the two readers have different heights.
export function pageOffsetRatio(top: number, height: number, frame: PageFrame): number {
  if (![top, height, frame.top, frame.height].every(Number.isFinite) || frame.height <= 0 || height <= 0) return 0;
  return Math.max(0, Math.min(1, (top + height / 2 - frame.top) / frame.height));
}

export function documentViewport(scrollLeft: number, scrollTop: number, paneWidth: number, paneHeight: number,
  zoom: number, frame: PageFrame, contentWidth: number): Viewport {
  const pageWidth = frame.width ?? contentWidth;
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  if (![scrollLeft, scrollTop, paneWidth, paneHeight, pageWidth, frame.top, frame.height, contentWidth].every(Number.isFinite) ||
    paneWidth <= 0 || paneHeight <= 0 || pageWidth <= 0 || frame.height <= 0) {
    return { x: Number.isFinite(scrollLeft) ? scrollLeft : 0, y: Number.isFinite(scrollTop - frame.top) ? Math.max(0, scrollTop - frame.top) : 0, zoom: safeZoom };
  }
  const pageLeft = Math.max(0, (contentWidth - pageWidth) / 2);
  return {
    x: scrollLeft,
    y: scrollTop - frame.top,
    zoom: safeZoom,
    scrollY: scrollTop,
    pageOffsetRatio: pageOffsetRatio(scrollTop, paneHeight, frame),
    pageCenterXRatio: Math.max(0, Math.min(1, (scrollLeft + paneWidth / 2 - pageLeft) / pageWidth)),
    visiblePageWidth: paneWidth / pageWidth,
    visiblePageHeight: paneHeight / frame.height,
  };
}

export function fitDocumentViewport(view: Viewport, paneWidth: number, paneHeight: number, currentZoom: number,
  frame?: PageFrame, contentWidth?: number): Camera {
  const sourceZoom = Number.isFinite(view.zoom) && view.zoom > 0 ? view.zoom : 1;
  const fallbackZoom = Math.min(5, Math.max(.1, sourceZoom));
  if (!frame || !Number.isFinite(paneWidth) || !Number.isFinite(paneHeight) || paneWidth <= 0 || paneHeight <= 0 ||
    !Number.isFinite(frame.height) || frame.height <= 0 || !Number.isFinite(currentZoom) || currentZoom <= 0) {
    return { x: Math.max(0, Number.isFinite(view.x) ? view.x : 0), y: followedScrollTop(view, Math.max(0, paneHeight || 0), frame), zoom: fallbackZoom };
  }
  const pageHeight = frame.height;
  const pageWidth = frame.width && Number.isFinite(frame.width) && frame.width > 0 ? frame.width : (contentWidth ?? paneWidth);
  const safeContentWidth = contentWidth && Number.isFinite(contentWidth) && contentWidth > 0 ? Math.max(contentWidth, pageWidth) : Math.max(paneWidth, pageWidth);
  let targetZoom = fallbackZoom;
  if (view.visiblePageWidth !== undefined && view.visiblePageHeight !== undefined &&
    Number.isFinite(view.visiblePageWidth) && Number.isFinite(view.visiblePageHeight) &&
    view.visiblePageWidth > 0 && view.visiblePageHeight > 0 && pageWidth > 0) {
    const baseWidth = pageWidth / currentZoom;
    const baseHeight = pageHeight / currentZoom;
    targetZoom = Math.min(5, Math.max(.1, Math.min(
      paneWidth / (view.visiblePageWidth * baseWidth),
      paneHeight / (view.visiblePageHeight * baseHeight),
    )));
  }
  const pageLeft = Math.max(0, (safeContentWidth - pageWidth) / 2);
  const x = view.pageCenterXRatio !== undefined && Number.isFinite(view.pageCenterXRatio)
    ? Math.max(0, pageLeft + Math.max(0, Math.min(1, view.pageCenterXRatio)) * pageWidth - paneWidth / 2)
    : Math.max(0, Number.isFinite(view.x) ? view.x : 0);
  const y = followedScrollTop(view, paneHeight, frame);
  return { x, y, zoom: targetZoom };
}

export function followedScrollTop(view: Viewport, height: number, frame?: PageFrame): number {
  const ratio = view.pageOffsetRatio;
  if (frame && ratio !== undefined && Number.isFinite(ratio)) {
    return Math.max(0, frame.top + Math.max(0, Math.min(1, ratio)) * frame.height - height / 2);
  }
  if (view.scrollY === 0) return 0;
  return Math.max(0, frame ? frame.top + view.y : view.scrollY ?? view.y);
}

export function useFollowCamera(clientId: string | undefined, target: Camera | null, read: () => Camera,
  apply: (camera: Camera) => void, blocked: () => boolean, snapOnStart = false, targetKey?: string) {
  const latest = useRef({ target, read, apply, blocked });
  const wake = useRef<(() => void) | null>(null);
  const needsSnap = useRef(false);
  const hadTarget = useRef(false);
  useLayoutEffect(() => { latest.current = { target, read, apply, blocked }; });

  // Snap once when following begins, switches target, or becomes measured after 0x0.
  useLayoutEffect(() => {
    if (snapOnStart && clientId) needsSnap.current = true;
    hadTarget.current = Boolean(target);
  }, [clientId, snapOnStart, targetKey]);

  useLayoutEffect(() => {
    const hasTarget = Boolean(target);
    if (snapOnStart && clientId && hasTarget && !hadTarget.current) needsSnap.current = true;
    hadTarget.current = hasTarget;
  }, [clientId, snapOnStart, target]);

  // A session owns one clock. Packets only move its destination, including during a stroke.
  useLayoutEffect(() => {
    if (!clientId) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let frame: number | undefined;
    let lastTime = 0;
    let camera: Camera;
    function tick(now: number) {
      frame = undefined;
      const room = useCollabStore.getState();
      const { target, apply, blocked } = latest.current;
      if (!target || room.followPaused || room.followingClientId !== clientId ||
        ![target.x, target.y, target.zoom].every(Number.isFinite) || target.zoom <= 0) return;
      const dt = Math.min(64, Math.max(0, now - lastTime));
      lastTime = now;
      if (blocked()) {
        frame = requestAnimationFrame(tick);
        return;
      }
      const snap = needsSnap.current;
      const alpha = snap || reduceMotion ? 1 : 1 - Math.exp(-24 * dt / 1000);
      needsSnap.current = false;
      const approach = (from: number, to: number, epsilon: number) =>
        alpha === 1 || Math.abs(to - from) <= epsilon ? to : from + alpha * (to - from);
      camera = { x: approach(camera.x, target.x, .1), y: approach(camera.y, target.y, .1),
        zoom: approach(camera.zoom, target.zoom, .0001) };
      isFollowingCameraUpdate = true;
      try {
        apply(camera);
      } finally {
        isFollowingCameraUpdate = false;
      }
      if (camera.x !== target.x || camera.y !== target.y || camera.zoom !== target.zoom) frame = requestAnimationFrame(tick);
    }
    wake.current = () => {
      if (frame !== undefined) return;
      camera = latest.current.read();
      lastTime = performance.now();
      frame = requestAnimationFrame(tick);
    };
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      wake.current = null;
    };
  }, [clientId]);

  useLayoutEffect(() => { wake.current?.(); }, [clientId, target?.x, target?.y, target?.zoom]);
}

export function useDocumentFollow(follow: RemoteViewportEvent | null, pane: RefObject<HTMLDivElement | null>,
  frame: PageFrame | undefined, height: number, zoom: number, setZoom: (value: number) => void,
  isWriting: () => boolean, paneWidth = 0, contentWidth = 0) {
  const view = follow?.viewport;
  const resolvedPaneWidth = paneWidth > 0 ? paneWidth : (pane.current?.clientWidth ?? 0);
  const target = view ? fitDocumentViewport(view, resolvedPaneWidth, height, zoom, frame, contentWidth || resolvedPaneWidth) : null;
  const expected = useRef({ x: 0, y: 0 });
  const userIntentUntil = useRef(0);
  function read() {
    return { x: pane.current?.scrollLeft ?? 0, y: pane.current?.scrollTop ?? 0, zoom };
  }
  // Layout and zoom anchoring can also move the scroller before its async scroll event.
  useLayoutEffect(() => { expected.current = read(); }, [zoom, frame?.top, frame?.height, height, follow?.clientId]);
  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    const markIntent = () => { userIntentUntil.current = performance.now() + 220; };
    const options = { passive: true } as AddEventListenerOptions;
    for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) element.addEventListener(type, markIntent, options);
    return () => { for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) element.removeEventListener(type, markIntent, options); };
  }, [pane]);
  useFollowCamera(follow?.clientId, target, read, (camera) => {
    const element = pane.current;
    if (!element) return;
    element.scrollLeft = camera.x;
    element.scrollTop = camera.y;
    expected.current = read();
    if (target && Math.abs(target.zoom - zoom) > .002) setZoom(target.zoom);
  }, isWriting, true, follow?.activeTargetId);
  return () => {
    const element = pane.current;
    if (!follow || !element) return;
    const { x, y } = expected.current;
    const dx = Math.abs(x - element.scrollLeft), dy = Math.abs(y - element.scrollTop);
    if (isPresentationLocked()) {
      if (dx > 1.5 || dy > 1.5) {
        element.scrollLeft = x;
        element.scrollTop = y;
      }
      return;
    }
    if ((performance.now() < userIntentUntil.current || dx > 32 || dy > 32) && (dx > 1.5 || dy > 1.5)) pauseFollowingViewport();
  };
}
