import { useLayoutEffect, useRef, type RefObject } from 'react';
import { getCollabRoomClient, useCollabStore, type RemoteViewportEvent } from '../store/collabStore';
import type { CanvasTargetId } from '../types/ink';
import type { Camera } from './geometry';

type Viewport = RemoteViewportEvent['viewport'];
type Size = { width: number; height: number };
type PageFrame = { top: number; height: number };

export function pauseFollowingViewport(): void {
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
  return Math.max(0, Math.min(1, (top + height / 2 - frame.top) / frame.height));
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
  apply: (camera: Camera) => void, blocked: () => boolean) {
  const latest = useRef({ target, read, apply, blocked });
  const wake = useRef<(() => void) | null>(null);
  useLayoutEffect(() => { latest.current = { target, read, apply, blocked }; });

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
      const alpha = reduceMotion ? 1 : 1 - Math.exp(-24 * dt / 1000);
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
  isWriting: () => boolean) {
  const view = follow?.viewport;
  const target = view ? { x: Math.max(0, view.x), y: followedScrollTop(view, height, frame),
    zoom: Math.min(5, Math.max(.1, view.zoom)) } : null;
  const expected = useRef({ x: 0, y: 0 });
  function read() {
    return { x: pane.current?.scrollLeft ?? 0, y: pane.current?.scrollTop ?? 0, zoom };
  }
  // Layout and zoom anchoring can also move the scroller before its async scroll event.
  useLayoutEffect(() => { expected.current = read(); }, [zoom, frame?.top, frame?.height, height, follow?.clientId]);
  useFollowCamera(follow?.clientId, target, read, (camera) => {
    const element = pane.current;
    if (!element) return;
    element.scrollLeft = camera.x;
    element.scrollTop = camera.y;
    expected.current = read();
    if (camera.zoom !== zoom) setZoom(camera.zoom);
  }, isWriting);
  return () => {
    if (!follow || !pane.current) return;
    const { x, y } = expected.current;
    if (x !== pane.current.scrollLeft || y !== pane.current.scrollTop) pauseFollowingViewport();
  };
}
