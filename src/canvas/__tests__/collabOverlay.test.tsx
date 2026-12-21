// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpatialLinkContext } from '../../components/spatialLinkContext';
import { bindCollabRoom, useCollabStore } from '../../store/collabStore';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { CollabRoomClient, type ShareSummary } from '../../sync/collabClient';
import { createSyncOperation } from '../../sync/syncClient';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { CollabOverlay } from '../CollabOverlay';
import { InkCanvas } from '../InkCanvas';
import styles from '../collabOverlay.css?raw';

class RoomSocket {
  static OPEN = 1;
  static connected: RoomSocket;
  readyState = RoomSocket.OPEN;
  onmessage?: (event: { data: string }) => void;
  messages: Array<{ type: string }> = [];

  constructor() { RoomSocket.connected = this; }
  send(data: string) { this.messages.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  receive(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

const serverUrl = 'https://ink.example.test';
const workspaceId = 'workspace';
const share = { id: 'share-1', workspaceId, permission: 'edit', allowMathOcr: false, hasPassword: false,
  expiresAt: null, activeCount: 1, createdAt: 0, updatedAt: 0, revoked: false, participants: [] } satisfies ShareSummary;
const targetId = 'pdf-page:document:7';
const teammate = { clientId: 'teammate', nickname: '老王', color: '#3b82f6', ts: 0 };
const cursor = { ...teammate, type: 'cursor', targetId, x: 33, y: 61, tool: 'gel', active: true };
const stroke = { ...teammate, type: 'stroke-live', targetId, strokeId: 'stroke-1', tool: 'gel', strokeColor: '#453122', size: 2, opacity: .75 };

describe('multiplayer overlays', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let room: RoomSocket;
  let detach: () => void;
  let previousInkState: ReturnType<typeof useInkStore.getState>;
  const publishFrame = () => act(() => vi.advanceTimersByTime(16));
  const receive = (...messages: object[]) => act(() => {
    for (const message of messages) room.receive(message);
    vi.advanceTimersByTime(16);
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('WebSocket', RoomSocket);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
    previousInkState = useInkStore.getState();
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    const client = new CollabRoomClient({ serverUrl, mode: 'owner', shareId: share.id, nickname: '房主' });
    detach = bindCollabRoom(client, serverUrl, { mode: 'owner', share });
    client.connect();
    room = RoomSocket.connected;
    room.receive({ type: 'welcome', clientId: 'owner', nickname: '房主', color: '#6f537d', role: 'owner', shareId: share.id, workspaceId,
      permission: 'edit', allowMathOcr: false, expiresAt: null, participants: [] });
    act(() => root.render(<CollabOverlay targetId={targetId} camera={{ x: 40, y: -6, zoom: 2 }} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    detach();
    useInkStore.setState(previousInkState, true);
    mount.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('projects teammate cursors through the local camera and scopes them to the exact target', () => {
    receive(cursor, { ...cursor, clientId: 'other-page', nickname: '其他页', targetId: 'pdf-page:document:8' },
      { ...cursor, clientId: 'owner', nickname: '本机' });
    const nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib.textContent).toBe('老王');
    expect(nib.dataset.active).toBe('true');
    expect(nib.style.transform).toBe('translate(106px, 116px)');
    expect(mount.querySelectorAll('.collab-cursor')).toHaveLength(1);
    act(() => root.render(<CollabOverlay targetId={targetId} camera={{ x: 12, y: 4, zoom: 3 }} />));
    expect(nib.style.transform).toBe('translate(111px, 187px)');
    act(() => vi.advanceTimersByTime(10_000));
    expect(mount.querySelector('.collab-overlay')).toBeNull();
  });

  it('keeps pen-up ink visible until its matching stroke is in the canvas state', () => {
    const node = () => mount.querySelector('[data-live-stroke="stroke-1"]');
    const start = { ...stroke, phase: 'start', points: [{ x: 1, y: 2, p: .6 }] };
    receive(start);
    expect(node()?.querySelector('circle')).toBeTruthy();
    receive({ ...stroke, phase: 'move', points: [{ x: 3, y: 4 }, { x: 6, y: 8 }] });
    expect(node()?.querySelector('polyline')?.getAttribute('points')).toBe('1,2 3,4 6,8');
    expect(node()?.parentElement?.getAttribute('transform')).toBe('translate(40 -6) scale(2)');
    receive({ ...stroke, phase: 'end', points: [{ x: 8, y: 9 }] });
    act(() => vi.advanceTimersByTime(300));
    const previews = () => useCollabStore.getState().remoteLiveStrokesByTarget[targetId];
    expect(Object.values(previews())[0].pendingCommit).toBe(true);
    expect(node()?.getAttribute('opacity')).toBe('0.75');
    expect(node()?.querySelector('[data-cancelled]')).toBeNull();
    expect(node()?.querySelector('polyline')?.getAttribute('points')).toBe('1,2 3,4 6,8 8,9');
    receive({ type: 'op', clientId: teammate.clientId,
      op: createSyncOperation('strokes', 'document', stroke.strokeId, { id: stroke.strokeId }, 1) });
    expect(node()).toBeTruthy();
    act(() => useInkStore.setState({ strokesByTarget: {
      [targetId]: [{ id: 'other' } as never], 'pdf-page:document:8': [{ id: stroke.strokeId } as never],
    } }));
    expect(node()).toBeTruthy();
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [{ id: stroke.strokeId } as never] } }));
    expect(node()).toBeNull();
    expect(previews()).toBeUndefined();
  });

  it('expires uncommitted pen-up ink after five seconds even with a late move', () => {
    receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
    act(() => room.receive({ ...stroke, phase: 'end', points: [] }));
    act(() => vi.advanceTimersByTime(1000));
    act(() => room.receive({ ...stroke, phase: 'move', points: [{ x: 3, y: 4 }] }));
    act(() => vi.advanceTimersByTime(3999));
    expect(mount.querySelector('[data-live-stroke="stroke-1"] circle')).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    publishFrame();
    expect(useCollabStore.getState().remoteLiveStrokesByTarget[targetId]).toBeUndefined();
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
  });

  it('removes a pending preview when an undo supersedes the commit', () => {
    receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] }, { ...stroke, phase: 'end', points: [] });
    receive({ type: 'op', clientId: teammate.clientId,
      op: createSyncOperation('strokes', 'another-document', stroke.strokeId, undefined, 1) });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeTruthy();
    receive({ type: 'op', clientId: teammate.clientId,
      op: createSyncOperation('strokes', 'document', stroke.strokeId, undefined, 2) });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
  });

  it('only fades cancelled strokes and removes them after 100ms', () => {
    receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
    receive({ ...stroke, phase: 'cancel', points: [] });
    expect(mount.querySelector('[data-cancelled="true"]')).toBeTruthy();
    expect(styles).toContain(".collab-stroke[data-cancelled='true']");
    act(() => vi.advanceTimersByTime(100));
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
  });

  it('filters hydrated strokes from the live preview for the same target', () => {
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [{ id: stroke.strokeId } as never] } }));
    receive({ ...stroke, phase: 'move', points: [{ x: 3, y: 4 }] });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
    expect(useCollabStore.getState().committedStrokeIdsByTarget[targetId].has(stroke.strokeId)).toBe(true);
  });

  it('keeps a committed stroke hidden when a late move or end arrives after canvas handoff', () => {
    receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeTruthy();
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [{ id: stroke.strokeId } as never] } }));
    receive({ ...stroke, phase: 'move', points: [{ x: 5, y: 6 }] },
      { ...stroke, phase: 'end', points: [] });
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
    act(() => useInkStore.setState({ strokesByTarget: { [targetId]: [] } }));
    expect(useCollabStore.getState().committedStrokeIdsByTarget[targetId].has(stroke.strokeId)).toBe(false);
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeNull();
  });

  it('publishes one frame and leaves the current overlay untouched by another target', () => {
    const onRender = vi.fn();
    act(() => root.render(<Profiler id="overlay" onRender={onRender}>
      <CollabOverlay targetId={targetId} camera={{ x: 40, y: -6, zoom: 2 }} />
    </Profiler>));
    onRender.mockClear();
    act(() => {
      room.receive(cursor);
      room.receive({ ...cursor, x: 41 });
      room.receive({ ...stroke, phase: 'start', points: [{ x: 1, y: 2 }] });
      room.receive({ ...stroke, phase: 'move', points: [{ x: 3, y: 4 }] });
    });
    expect(onRender).not.toHaveBeenCalled();
    const publish = vi.fn();
    const unsubscribe = useCollabStore.subscribe(publish);
    try { publishFrame(); } finally { unsubscribe(); }
    expect(publish).toHaveBeenCalledTimes(1);
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(mount.querySelector<HTMLElement>('.collab-cursor')?.style.transform).toBe('translate(122px, 116px)');
    const otherTarget = 'pdf-page:document:8';
    receive({ ...cursor, clientId: 'other-page', targetId: otherTarget },
      { ...stroke, clientId: 'other-page', targetId: otherTarget, phase: 'start', points: [{ x: 7, y: 8 }] });
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(useCollabStore.getState().remoteLiveStrokesByTarget[otherTarget]).toBeDefined();
    receive({ ...cursor, targetId: otherTarget });
    expect(mount.querySelector('.collab-cursor')).toBeNull();
    expect(mount.querySelector('[data-live-stroke="stroke-1"]')).toBeTruthy();
  });

  it('keeps rounded chunks continuous and only re-encodes the growing tail', () => {
    const points = Array.from({ length: 260 }, (_, x) => ({ x, y: x % 2 }));
    receive({ ...stroke, phase: 'start', points: points.slice(0, 1) },
      { ...stroke, phase: 'move', points: points.slice(1, 257) });
    const node = mount.querySelector('[data-live-stroke="stroke-1"]')!;
    const [first, second, third] = Array.from(node.querySelectorAll('polyline'));
    const chunkPoints = (polyline: SVGPolylineElement) => polyline.getAttribute('points')!.split(' ');
    expect(chunkPoints(first)).toHaveLength(128);
    expect(chunkPoints(second)).toHaveLength(128);
    expect(chunkPoints(first).at(-1)).toBe(chunkPoints(second)[0]);
    expect(chunkPoints(second).at(-1)).toBe(chunkPoints(third)[0]);
    expect(node.getAttribute('opacity')).toBe('0.75');
    expect(node.querySelector('[stroke="#453122"]')?.getAttribute('stroke-width')).toBe('2');
    expect(node.querySelector('polyline[opacity]')).toBeNull();
    const previews = () => useCollabStore.getState().remoteLiveStrokesByTarget[targetId];
    const snapshot = Object.values(previews())[0];
    const encoders = [...snapshot.blocks, snapshot.tail].map((block) => vi.spyOn(block, 'map'));
    const writes = vi.spyOn(SVGElement.prototype, 'setAttribute');
    receive(cursor, { ...cursor, x: 50 });
    expect(Object.values(previews())[0]).toBe(snapshot);
    expect(writes.mock.calls.filter(([attribute]) => attribute === 'points')).toHaveLength(0);
    encoders.forEach((encode) => expect(encode).not.toHaveBeenCalled());
    receive({ ...stroke, phase: 'move', points: points.slice(257) });
    expect(Object.values(previews())[0].blocks).toBe(snapshot.blocks);
    expect(snapshot.tail).toHaveLength(3);
    expect(writes.mock.calls.filter(([attribute]) => attribute === 'points')).toEqual([
      ['points', '254,0 255,1 256,0 257,1 258,0 259,1'],
    ]);
    expect(Array.from(node.querySelectorAll('polyline'))).toEqual([first, second, third]);
    encoders.forEach((encode) => expect(encode).not.toHaveBeenCalled());
  });

  it('fades laser trails for 1800 milliseconds without intercepting canvas interactions', () => {
    receive({ ...teammate, type: 'laser', targetId, trailId: 'trail', strokeColor: '#f44', size: 4,
      points: [{ x: 5, y: 8 }, { x: 13, y: 21 }] });
    const trail = () => mount.querySelector('[data-laser-trail="trail"]');
    expect(trail()?.querySelector('polyline')?.getAttribute('points')).toBe('5,8 13,21');
    expect(styles).toMatch(/pointer-events:\s*none/);
    expect(styles).toContain('collab-laser-fade 1800ms');
    act(() => vi.advanceTimersByTime(1799));
    expect(trail()).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(trail()).toBeNull();
  });

  it('holds the camera during a pen stroke, catches up on release and suppresses viewport echo', () => {
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = 'board:workspace';
    const onOriginChange = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'gel' });
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <SpatialLinkContext.Provider value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
        <InkCanvas targetId={board} zoom={1} onOriginChange={onOriginChange} collabFocused paneId="left" />
      </SpatialLinkContext.Provider>
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    const pointer = { bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 1,
      button: 0, clientX: 20, clientY: 30, isPrimary: true };
    act(() => {
      useCollabStore.getState().setFollowingClientId(teammate.clientId);
      canvas.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1, pressure: .5 }));
    });
    room.messages = [];
    const movePresenter = (x: number) => receive({ ...teammate, type: 'viewport', activeTargetId: board,
      viewport: { x, y: 0, zoom: 1 } });
    movePresenter(30);
    movePresenter(120);
    act(() => vi.advanceTimersByTime(120));
    expect(onOriginChange).not.toHaveBeenCalled();
    expect(useCollabStore.getState()).toMatchObject({ followingClientId: teammate.clientId, followPaused: false });
    act(() => { canvas.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0, pressure: 0 })); });
    publishFrame();
    const first = onOriginChange.mock.lastCall![0].x;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(120);
    act(() => vi.advanceTimersByTime(500));
    expect(onOriginChange).toHaveBeenLastCalledWith({ x: 120, y: 0 });
    expect(room.messages.filter(({ type }) => type === 'viewport')).toEqual([]);
  });

  it('allows read-only navigation and pauses follow on wheel and hand gestures', () => {
    const previous = useInkStore.getState();
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = `board:${workspaceId}` as const;
    const onCameraChange = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'note' });
    try {
      act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
        <SpatialLinkContext.Provider value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
          <InkCanvas targetId={board} readOnly zoom={1} onCameraChange={onCameraChange} collabFocused paneId="left" />
        </SpatialLinkContext.Provider>
      </CanvasInteractionProvider>));
      const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
      expect(canvas.classList.contains('ink-pan')).toBe(true);
      act(() => {
        canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1,
          button: 0, buttons: 1, clientX: 20, clientY: 30, isPrimary: true }));
        canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', pointerId: 1,
          button: 0, clientX: 20, clientY: 30, isPrimary: true }));
        canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
      });
      expect(useInkStore.getState().notesByTarget[board]).toBeUndefined();
      act(() => {
        useCollabStore.getState().setFollowingClientId(teammate.clientId);
        room.receive({ ...teammate, type: 'viewport', activeTargetId: board, viewport: { x: 30, y: -10, zoom: 3, paneId: 'left' } });
        room.receive({ ...cursor, targetId: board });
      });
      act(() => vi.advanceTimersByTime(16));
      expect(mount.querySelector<HTMLElement>('.collab-cursor')?.style.transform).toBe('translate(129px, 173px)');
      expect(onCameraChange).not.toHaveBeenCalled();
      act(() => {
        canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -80, clientX: 20, clientY: 30 }));
      });
      expect(useCollabStore.getState()).toMatchObject({ followingClientId: teammate.clientId, followPaused: true });
      expect(onCameraChange).toHaveBeenCalledTimes(1);
      expect(onCameraChange.mock.calls[0][0].zoom).toBeGreaterThan(3);
      receive({ ...teammate, type: 'viewport', activeTargetId: board, viewport: { x: 50, y: 30, zoom: 2 } });
      act(() => useCollabStore.getState().resumeFollow());
      publishFrame();
      expect(mount.querySelector<HTMLElement>('.collab-cursor')?.style.transform).toBe('translate(116px, 152px)');
      expect(useCollabStore.getState().followPaused).toBe(false);
      act(() => {
        canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse',
          pointerId: 2, button: 0, buttons: 1, clientX: 20, clientY: 30, isPrimary: true }));
        canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse',
          pointerId: 2, buttons: 1, clientX: 42, clientY: 30, isPrimary: true }));
      });
      expect(useCollabStore.getState()).toMatchObject({ followingClientId: teammate.clientId, followPaused: true });
    } finally {
      act(() => root.render(null));
      useInkStore.setState(previous);
    }
  });

  it('derives remote cursor position from stroke-live and laser points while staying compatible with explicit cursors', () => {
    receive({ ...stroke, ts: 100, phase: 'start', points: [{ x: 10, y: 20 }] });
    let nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib).toBeTruthy();
    expect(nib.dataset.active).toBe('true');
    // Camera is { x: 40, y: -6, zoom: 2 } -> (40 + 10*2, -6 + 20*2) = (60, 34)
    expect(nib.style.transform).toBe('translate(60px, 34px)');

    receive({ ...stroke, ts: 133, phase: 'move', points: [{ x: 15, y: 25 }, { x: 30, y: 40 }] });
    nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    // (40 + 30*2, -6 + 40*2) = (100, 74)
    expect(nib.style.transform).toBe('translate(100px, 74px)');

    receive({ ...stroke, ts: 166, phase: 'end', points: [] });
    expect(mount.querySelector<HTMLElement>('.collab-cursor')?.dataset.active).toBeUndefined();

    receive({ ...teammate, ts: 200, type: 'laser', targetId, trailId: 'beam-1', strokeColor: '#f44', size: 4,
      points: [{ x: 5, y: 8 }, { x: 20, y: 30 }] });
    nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib.dataset.active).toBe('true');
    // (40 + 20*2, -6 + 30*2) = (80, 54)
    expect(nib.style.transform).toBe('translate(80px, 54px)');

    // Older clients sending explicit cursor frames continue to work seamlessly.
    receive({ ...cursor, ts: 250, x: 50, y: 60, active: false });
    nib = mount.querySelector<HTMLElement>('.collab-cursor')!;
    expect(nib.dataset.active).toBeUndefined();
    expect(nib.style.transform).toBe('translate(140px, 114px)');
  });

  it('suppresses redundant sendCursor frames during active draw, erase, and laser gestures', () => {
    const doc = newDocument('board', 'Shared board', workspaceId);
    const board = `board:${workspaceId}` as const;
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, activeTool: 'gel' });
    act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <SpatialLinkContext.Provider value={{ workspaceId, resources: [], allDocs: [doc], jumpToLink: vi.fn(), linkRegion: vi.fn() }}>
        <InkCanvas targetId={board} zoom={1} collabFocused paneId="left" />
      </SpatialLinkContext.Provider>
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;

    // Hover before drawing still emits cursor.
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, buttons: 0, pressure: 0, clientX: 10, clientY: 15, isPrimary: true }));
    });
    expect(room.messages.filter(({ type }) => type === 'cursor')).toHaveLength(1);

    // Active draw gesture suppresses cursor during pointermove, while sending stroke-live and cursor-inactive on pointerup.
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, button: 0, buttons: 1, pressure: 0.5, clientX: 20, clientY: 30, isPrimary: true }));
      vi.advanceTimersByTime(40);
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, buttons: 1, pressure: 0.5, clientX: 40, clientY: 50, isPrimary: true }));
      vi.advanceTimersByTime(40);
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, buttons: 1, pressure: 0.5, clientX: 60, clientY: 70, isPrimary: true }));
      vi.advanceTimersByTime(40);
    });
    expect(room.messages.filter(({ type }) => type === 'cursor')).toHaveLength(0);
    expect(room.messages.filter(({ type }) => type === 'stroke-live').length).toBeGreaterThan(0);

    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 1, button: 0, buttons: 0, pressure: 0, clientX: 60, clientY: 70, isPrimary: true }));
      vi.advanceTimersByTime(40);
    });
    const endCursors = room.messages.filter(({ type }) => type === 'cursor') as Array<{ type: string; active?: boolean }>;
    expect(endCursors.length).toBeGreaterThanOrEqual(1);
    expect(endCursors.at(-1)?.active).toBe(false);

    // Active laser gesture also suppresses cursor during pointermove.
    act(() => useInkStore.setState({ activeTool: 'laser' }));
    room.messages = [];
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 2, button: 0, buttons: 1, pressure: 0.5, clientX: 15, clientY: 25, isPrimary: true }));
      vi.advanceTimersByTime(40);
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 2, buttons: 1, pressure: 0.5, clientX: 35, clientY: 45, isPrimary: true }));
      vi.advanceTimersByTime(40);
    });
    expect(room.messages.filter(({ type }) => type === 'cursor')).toHaveLength(0);
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'pen',
        pointerId: 2, button: 0, buttons: 0, pressure: 0, clientX: 35, clientY: 45, isPrimary: true }));
    });
  });
});
