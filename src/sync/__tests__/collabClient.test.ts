import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishRoomViewport } from '../../canvas/collabViewport';
import { bindCollabRoom, getGuestShareAuthHeaders, useCollabStore } from '../../store/collabStore';
import {
  CollabHttpError, CollabRoomClient, createWorkspaceShare, fetchShareBootstrap, fetchShareInfo, getWorkspaceShare, MAX_ROOM_BUFFERED_BYTES,
  revokeWorkspaceShare, rotateWorkspaceShare, SHARE_BOOTSTRAP_TIMEOUT_MS, unlockShare, updateWorkspaceShare, type CollabEvents,
} from '../collabClient';
import { createSyncOperation } from '../syncClient';
import type { StrokePoint } from '../../types/ink';

class RoomSocket {
  static OPEN = 1;
  static instances: RoomSocket[] = [];
  bufferedAmount = 0;
  readyState = 0;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  readonly frames: Array<Record<string, unknown>> = [];

  constructor(readonly url: URL) { RoomSocket.instances.push(this); }
  send(message: string) { this.frames.push(JSON.parse(message)); }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  receive(data: object) { this.onmessage?.({ data: JSON.stringify(data) }); }
  open() { this.readyState = RoomSocket.OPEN; this.onopen?.(); }
}

const serverUrl = 'https://ink.example.test/sync/';
const share = { id: 'share-1', workspaceId: 'work-1', permission: 'edit', allowMathOcr: false, hasPassword: false,
  expiresAt: null, activeCount: 1, createdAt: 5, updatedAt: 5, revoked: false, participants: [] } as const;
const welcome: CollabEvents['welcome'] = { type: 'welcome', clientId: 'self', nickname: '墨', color: '#415078', role: 'guest',
  shareId: share.id, workspaceId: share.workspaceId, permission: 'edit', allowMathOcr: false, expiresAt: null, participants: [], strokeCodec: 'd1' };
const targetId = 'board:work-1';

let cleanup: (() => void) | undefined;

function joinedRoom() {
  const client = new CollabRoomClient({ mode: 'guest', serverUrl, token: 'public-token', sessionToken: 'room session', nickname: '墨 笔' });
  cleanup = () => client.disconnect();
  client.connect();
  const [socket] = RoomSocket.instances;
  socket.open();
  socket.receive(welcome);
  return { client, socket };
}

beforeEach(() => {
  RoomSocket.instances = [];
  vi.stubGlobal('WebSocket', RoomSocket);
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('share HTTP contract', () => {
  it('uses bearer auth for every owner route and sends cookies only to the same origin', async () => {
    const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementation(async () => Response.json({ share, token: 'public-token', sharePath: '/s/public-token' }));
    vi.stubGlobal('fetch', fetcher);
    const owner = { serverUrl, authToken: ' owner-token ' };
    expect((await createWorkspaceShare(owner, { workspaceId: 'work-1', expiresInHours: 96 })).token).toBe('public-token');
    await getWorkspaceShare(owner, 'work / 1');
    await updateWorkspaceShare(owner, 'share / 1', { clearPassword: true });
    await rotateWorkspaceShare(owner, 'share / 1');
    await revokeWorkspaceShare(owner, 'share / 1');
    expect(fetcher.mock.calls.map(([url, init]) => [url, init.method ?? 'GET'])).toEqual([
      ['https://ink.example.test/sync/api/shares', 'POST'],
      ['https://ink.example.test/sync/api/shares?workspaceId=work+%2F+1', 'GET'],
      ['https://ink.example.test/sync/api/shares/share%20%2F%201', 'PATCH'],
      ['https://ink.example.test/sync/api/shares/share%20%2F%201/rotate', 'POST'],
      ['https://ink.example.test/sync/api/shares/share%20%2F%201', 'DELETE'],
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init.credentials).toBe('same-origin');
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer owner-token');
    }
    expect(JSON.parse(fetcher.mock.calls[2][1].body as string)).toEqual({ clearPassword: true });
  });

  it('isolates guest credentials and reports HTTP cooldown', async () => {
    const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockImplementation(async () => Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    await fetchShareInfo(serverUrl, 'public-token');
    await unlockShare(serverUrl, 'public-token', 'work-room');
    await fetchShareBootstrap(serverUrl, 'public-token', 'session');
    expect(fetcher.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['info', 'unlock', 'bootstrap']);
    expect(JSON.parse(fetcher.mock.calls[1][1].body as string)).toEqual({ password: 'work-room' });
    expect(new Headers(fetcher.mock.calls[2][1].headers).get('X-InkOS-Share-Session')).toBe('session');
    for (const [, init] of fetcher.mock.calls) {
      expect(new Headers(init.headers).has('Authorization')).toBe(false);
      expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
    }
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '19' } }));
    await expect(unlockShare(serverUrl, 'public-token', 'work-room')).rejects.toMatchObject<Partial<CollabHttpError>>({ status: 429, retryAfter: 19 });
  });

  it('aborts a stalled share request at the deadline', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    })));
    const result = createWorkspaceShare({ serverUrl }, { workspaceId: 'work-1' });
    const rejected = expect(result).rejects.toMatchObject({
      name: 'TimeoutError', message: '请求超时，请检查网络连接后重试',
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps bootstrap running past the ordinary share deadline and aborts it at 60 seconds', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn((_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('signal is aborted without reason', 'AbortError')), { once: true });
    }));
    vi.stubGlobal('fetch', fetcher);
    expect(SHARE_BOOTSTRAP_TIMEOUT_MS).toBe(60_000);
    const bootstrap = expect(fetchShareBootstrap(serverUrl, 'public-token')).rejects.toMatchObject({
      name: 'TimeoutError', message: '请求超时，请检查网络连接后重试',
    });
    const info = expect(fetchShareInfo(serverUrl, 'public-token')).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(15_000);
    await info;
    expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await bootstrap;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('forwards caller cancellation while reading share JSON and clears the deadline', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, { signal }: RequestInit) => ({
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    })));
    const caller = new AbortController();
    const result = fetchShareInfo(serverUrl, 'public-token', caller.signal);
    const reason = new DOMException('Share closed', 'AbortError');
    caller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('room socket', () => {
  it('uses separate owner and guest paths and keeps the latest throttled cursor and viewport', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    const owner = new CollabRoomClient({ mode: 'owner', serverUrl, shareId: 'share-1', nickname: '房主', authToken: 'owner-token' });
    owner.connect();
    const [ownerSocket] = RoomSocket.instances.splice(0);
    expect(ownerSocket.url.pathname).toBe('/sync/api/shares/share-1/ws');
    expect(ownerSocket.url.searchParams.get('token')).toBe('owner-token');
    owner.disconnect();

    const { client, socket } = joinedRoom();
    expect(socket.url.protocol).toBe('wss:');
    expect(socket.url.pathname).toBe('/sync/api/share/public-token/ws');
    expect(socket.url.searchParams.get('nickname')).toBe('墨 笔');
    expect(socket.url.searchParams.get('session')).toBe('room session');
    expect(socket.url.searchParams.has('token')).toBe(false);
    for (const x of [1, 2, 3]) {
      client.sendCursor({ targetId, x, y: 4, tool: 'pen' });
      client.sendViewport({ activeTargetId: targetId, viewport: { x, y: 4, zoom: 2 } });
    }
    expect(socket.frames).toHaveLength(2);
    vi.advanceTimersByTime(33);
    expect(socket.frames.at(-1)).toMatchObject({ type: 'cursor', x: 3, clientId: 'self' });
    vi.advanceTimersByTime(117);
    expect(socket.frames.at(-1)).toMatchObject({ type: 'viewport', viewport: { x: 3, zoom: 2 } });
  });

  it('batches incremental stroke points and flushes the move before pen-up', () => {
    vi.useFakeTimers();
    const { client, socket } = joinedRoom();
    const stroke = { strokeId: 'stroke-1', targetId, tool: 'pen', strokeColor: '#191918', size: 2, opacity: 1 } as const;
    client.sendStrokeLive({ ...stroke, phase: 'start', points: [{ x: 0, y: 0 }] });
    client.sendStrokeLive({ ...stroke, phase: 'move', points: [{ x: 1, y: 2 }] });
    client.sendStrokeLive({ ...stroke, phase: 'move', points: [{ x: 2, y: 3, p: 0.7 }] });
    expect(socket.frames).toHaveLength(1);
    client.sendStrokeLive({ ...stroke, phase: 'end', points: [] });
    expect(socket.frames.map(({ phase, points }) => ({ phase, points }))).toEqual([
      { phase: 'start', points: [{ x: 0, y: 0 }] },
      { phase: 'move', points: [{ x: 1, y: 2 }, { x: 2, y: 3, p: 0.7 }] },
      { phase: 'end', points: [] },
    ]);
    vi.advanceTimersByTime(33);
    expect(socket.frames).toHaveLength(3);
  });

  it('suppresses operation echoes, emits acknowledgements and preserves other clients’ operations', () => {
    const { client, socket } = joinedRoom();
    const listener = vi.fn();
    const ack = vi.fn();
    client.on('op', listener);
    client.on('op-ack', ack);
    const sent = createSyncOperation('strokes', 'work-1', 'stroke-1');
    expect(client.sendOp(sent)).toBe('sent');
    expect(client.sendOp(sent)).toBe('blocked');
    socket.receive({ type: 'op-ack', opId: sent.opId, cursor: 5 });
    socket.receive({ type: 'op', clientId: 'peer', op: { ...sent, cursor: 5 } });
    const another = createSyncOperation('notes', 'work-1', 'note-1');
    socket.receive({ type: 'op', clientId: 'peer', op: { ...another, cursor: 6 } });
    expect(ack).toHaveBeenCalledWith({ type: 'op-ack', opId: sent.opId, cursor: 5 });
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'op', clientId: 'peer', op: { ...another, cursor: 6 } });
  });

  it.each([1200, 80_000])('sends %i stroke samples within the broadcast limit and restores normal points', (length) => {
    const { client, socket } = joinedRoom();
    const points = Array.from({ length }, (_, i) => ({
      x: -120.236 + Math.sin(i / 39) * 70, y: i * .17129, pressure: .5 + Math.cos(i / 3) * .33,
      tiltX: i % 70 - 35.017, tiltY: 45.32, timestamp: 1_800_000_000_000 + i * 4.162,
    }));
    const value = { id: 'long', targetId, points, label: '笔'.repeat(200) };
    const op = createSyncOperation('strokes', 'work-1', value.id, value);
    const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data)).byteLength;
    const originalBytes = bytes({ ...op, value });
    const queuedBytes = bytes(op);
    expect(client.sendOp(op)).toBe('sent');
    expect(socket.frames).toHaveLength(1);
    expect(bytes(op)).toBe(queuedBytes);
    const wire = socket.frames[0].op as typeof op;
    expect(bytes(wire)).toBeLessThan(originalBytes / 4);
    const broadcast = { type: 'op', clientId: 'p'.repeat(128), op: { ...wire, opId: 'remote', cursor: 1234567890123456789 } };
    expect(bytes(broadcast)).toBeLessThan(65_536);
    const received = vi.fn();
    client.on('op', received);
    socket.receive(broadcast);
    const restored: StrokePoint[] = received.mock.calls[0][0].op.value.points;
    if (length === 1200) expect(restored).toHaveLength(length);
    else expect(restored.length).toBeLessThan(length);
    expect(restored.length).toBeGreaterThan(1000);
    for (const i of length === 1200 ? [0, 1, 473, -1] : [0, -1]) {
      const actual = restored.at(i)!;
      const expected = points.at(i)!;
      expect(actual.x).toBeCloseTo(expected.x, 2);
      expect(actual.y).toBeCloseTo(expected.y, 2);
      expect(actual.pressure).toBeCloseTo(expected.pressure, 3);
      expect(actual.tiltX).toBeCloseTo(expected.tiltX, 1);
      expect(actual.tiltY).toBeCloseTo(expected.tiltY, 1);
      expect(Math.abs(actual.timestamp - expected.timestamp)).toBeLessThanOrEqual(.51);
    }
  });

  it('reserves space for the server envelope even if the original raw stroke barely fits', () => {
    const { client, socket } = joinedRoom();
    const value = { id: 'metadata', points: [{ x: 1, y: 2 }], label: '' };
    const op = createSyncOperation('strokes', 'work-1', value.id, value);
    op.value = value;
    value.label = 'a'.repeat(65_535 - JSON.stringify({ type: 'op', op }).length);
    expect(JSON.stringify({ type: 'op', op })).toHaveLength(65_535);
    expect(client.sendOp(op)).toBe('too-large');
    expect(socket.frames).toHaveLength(0);
  });

  it('falls back to a bounded point array when an older server omits codec support', () => {
    const { client, socket } = joinedRoom();
    expect(socket.url.searchParams.get('strokeCodec')).toBe('d1');
    socket.receive({ ...welcome, strokeCodec: undefined });
    const points = Array.from({ length: 8000 }, (_, x) => ({ x, y: -x - 1 }));
    const legacyValue = { id: 'legacy', points };
    const op = createSyncOperation('strokes', 'work-1', 'legacy', legacyValue);
    op.value = legacyValue;
    expect(client.sendOp(op)).toBe('sent');
    const frame = socket.frames[0];
    expect(JSON.stringify(frame).length).toBeLessThan(65_536 - 512);
    const sent = (frame.op as { value: { points: typeof points } }).value.points;
    expect([sent[0], sent.at(-1)]).toEqual([points[0], points.at(-1)]);
  });

  it('accepts legacy strokes and mixed optional d1 fields and drops invalid point data', () => {
    const { client, socket } = joinedRoom();
    const points = [{ x: -1.23, y: 2.5, pressure: 0, timestamp: 100 }, { x: 3, y: 4, tiltX: -5 }];
    const mixedValue = { id: 'mixed', points };
    const op = createSyncOperation('strokes', 'work-1', 'mixed', mixedValue);
    op.value = mixedValue;
    const received = vi.fn();
    client.on('op', received);
    const deliver = (points: unknown) => socket.receive({ type: 'op', clientId: 'remote', op: { ...op, opId: 'other',
      cursor: 1, value: { id: 'mixed', points } } });
    deliver(points);
    const wire = { d1: [-123, 250, 0, null, null, 1000, 423, 150, null, -50, null, null] };
    deliver(wire);
    deliver({ d1: [1, 2] });
    deliver({ d1: [1, null, 1, 2, 3, 4] });
    deliver({ d1: [1, 2, 'bad', 2, 3, 4] });
    expect(received.mock.calls.map(([event]) => event.op.value.points)).toEqual([points, points]);
    expect(client.sendOp(op)).toBe('sent');
    expect(socket.frames[0]).toMatchObject({ op: { value: { points: wire } } });
  });

  it('accepts 65,536 UTF-8 bytes and rejects one extra byte in a Chinese operation', () => {
    const { client, socket } = joinedRoom();
    const op = createSyncOperation('notes', 'work-1', 'note-1', { content: '' });
    const emptyBytes = new TextEncoder().encode(JSON.stringify({ type: 'op', op })).byteLength;
    const budget = 65_536 - emptyBytes;
    const content = '墨'.repeat(Math.floor(budget / 3)) + 'x'.repeat(budget % 3);
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const tooLarge = client.sendOp({ ...op, value: { content: content + 'x' } });
    const toJSON = vi.fn(() => ({ content }));
    const sent = client.sendOp({ ...op, value: { toJSON } });
    const encodedBytes = encode.mock.results.map(({ value }) => value.byteLength);
    encode.mockRestore();

    expect(tooLarge).toBe('too-large');
    expect(sent).toBe('sent');
    expect(toJSON).toHaveBeenCalledOnce();
    expect(encodedBytes).toEqual([65_537, 65_536]);
    expect(socket.frames).toEqual([{ type: 'op', op: { ...op, value: { content } } }]);
  });

  it('signals available buffer capacity without sending or retaining a blocked operation', () => {
    vi.useFakeTimers();
    const { client, socket } = joinedRoom();
    const op = createSyncOperation('notes', 'work-1', 'note-1');
    const ready = vi.fn();
    client.on('send-ready', ready);
    socket.bufferedAmount = MAX_ROOM_BUFFERED_BYTES;
    expect(client.sendOp(op)).toBe('blocked');
    client.sendCursor({ targetId, x: 1, y: 2, tool: 'pen' });
    vi.advanceTimersByTime(150);
    expect(ready).not.toHaveBeenCalled();
    expect(socket.frames).toHaveLength(0);

    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(75);
    expect(ready).toHaveBeenCalledOnce();
    expect(socket.frames).toHaveLength(0);
    expect(client.sendOp(op)).toBe('sent');
    expect(socket.frames).toEqual([{ type: 'op', op }]);

    socket.bufferedAmount = MAX_ROOM_BUFFERED_BYTES;
    expect(client.sendOp(createSyncOperation('notes', 'work-1', 'note-2'))).toBe('blocked');
    client.disconnect();
    vi.advanceTimersByTime(150);
    expect(ready).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends heartbeats, backs off after a failed connection, and stops retrying on terminal close', () => {
    vi.useFakeTimers();
    const { socket } = joinedRoom();
    vi.advanceTimersByTime(25_000);
    expect(socket.frames.at(-1)).toEqual({ type: 'ping' });
    socket.receive({ type: 'pong' });
    vi.advanceTimersByTime(25_000);
    expect(socket.frames).toHaveLength(2);
    vi.advanceTimersByTime(25_500);
    expect(RoomSocket.instances).toHaveLength(2);
    expect(RoomSocket.instances[1].url.searchParams.get('clientId')).toBe('self');
    RoomSocket.instances[1].close(1006);
    vi.advanceTimersByTime(999);
    expect(RoomSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    RoomSocket.instances[2].close(4401);
    vi.advanceTimersByTime(120_000);
    expect(RoomSocket.instances).toHaveLength(3);
  });

  it.each([4402, 4403, 4404, 4410, 4426])('treats close %s as terminal', (code) => {
    vi.useFakeTimers();
    const { client, socket } = joinedRoom();
    const status = vi.fn();
    client.on('status', status);
    socket.close(code);
    vi.advanceTimersByTime(60_000);
    expect(RoomSocket.instances).toHaveLength(1);
    expect(status).toHaveBeenCalledWith(expect.objectContaining({ status: 'closed' }));
    expect(RoomSocket.instances).toHaveLength(1);
    const expected = ({ 4402: 'payment-required', 4403: 'forbidden', 4404: 'unavailable', 4410: 'revoked', 4426: 'upgrade-required' } as const)[code as 4402 | 4403 | 4404 | 4410 | 4426];
    expect(status).toHaveBeenCalledWith(expect.objectContaining({ reason: expected }));
  });
});

describe('room state', () => {
  it('updates room participants on presence and clears them on disconnect', () => {
    const { client, socket } = joinedRoom();
    cleanup = bindCollabRoom(client, serverUrl, { mode: 'guest', share, token: 'public-token', participants: [] });
    const owner = { clientId: 'owner', nickname: 'Owner', color: '#385641', role: 'owner' };
    const peer = { clientId: 'peer', nickname: 'Peer', color: '#415078', role: 'guest' };
    socket.receive({ ...welcome, participants: [owner, peer] });
    expect(useCollabStore.getState().participants).toEqual([owner, peer]);
    socket.receive({ type: 'presence', participants: [peer] });
    expect(useCollabStore.getState().participants).toEqual([peer]);
    socket.close(1006);
    expect(useCollabStore.getState().participants).toEqual([]);
  });

  it('uses welcome frames, suppresses queued echoes, and resumes from the latest paused frame', () => {
    vi.useFakeTimers();
    const { client, socket } = joinedRoom();
    cleanup = bindCollabRoom(client, serverUrl, { mode: 'guest', share, token: 'public-token', participants: [] });
    const peer = { clientId: 'peer', nickname: '同学', color: '#385641', role: 'guest' };
    const viewport = { x: 10, y: 12, zoom: 1, centerX: 790, centerY: 438, visibleWidth: 1600, visibleHeight: 900 };
    const frame = { type: 'viewport', clientId: 'peer', activeTargetId: targetId, viewport, ts: 1 };
    socket.receive({ ...welcome, participants: [peer], viewports: { peer: frame }, followStates: { peer: 'self' } });
    const room = useCollabStore.getState;
    expect(room().followers).toEqual(['peer']);
    client.sendViewport({ activeTargetId: targetId, viewport });
    client.sendViewport({ activeTargetId: targetId, viewport: { ...viewport, x: 99 } });
    room().setFollowingClientId('peer');
    expect(room().followers).toEqual([]);
    expect(room().followedViewport).toEqual(frame);
    expect(socket.frames.slice(-2)).toEqual([
      { type: 'follow_state', followingClientId: 'peer' }, { type: 'viewport_request', targetClientId: 'peer' },
    ]);
    socket.receive({ type: 'viewport_request', clientId: 'peer' });
    vi.advanceTimersByTime(300);
    expect(socket.frames.filter(({ type }) => type === 'viewport')).toHaveLength(1);
    room().pauseFollow();
    socket.receive({ ...frame, ts: 2 });
    expect(room()).toMatchObject({ followPaused: true, followingClientId: 'peer', followedViewport: null });
    room().resumeFollow();
    socket.receive({ type: 'follow_state', clientId: 'self', followingClientId: null });
    expect(room()).toMatchObject({ followPaused: false, followedViewport: { ts: 2 } });
    socket.receive({ type: 'follow_state', clientId: 'self', followingClientId: 'peer' });
    socket.receive({ type: 'follow_state', clientId: 'self', followingClientId: null });
    expect(room().followingClientId).toBeNull();
    room().setFollowingClientId('peer');
    socket.receive({ type: 'follow_state', clientId: 'peer', followingClientId: 'self' });
    expect(room()).toMatchObject({ followingClientId: null, followers: ['peer'] });
    socket.receive({ type: 'spotlight', ...peer, userName: peer.nickname, timestamp: 3, viewport: { ...frame, ts: 3 } });
    expect(room().spotlight?.userName).toBe(peer.nickname);
    room().setFollowingClientId('peer');
    expect(room()).toMatchObject({ followedViewport: { ts: 3 }, spotlight: null });
    socket.receive({ type: 'presence', participants: [] });
    expect(room()).toMatchObject({ followingClientId: null, followers: [], followedViewport: null });
  });

  it('refreshes the newest local camera for requests and sends it before a spotlight', () => {
    const { client, socket } = joinedRoom();
    cleanup = bindCollabRoom(client, serverUrl, { mode: 'guest', share, token: 'public-token', participants: [] });
    socket.receive(welcome);
    for (const x of [1, 2]) client.sendViewport({ activeTargetId: targetId, viewport: { x, y: 0, zoom: 1 } });
    socket.receive({ type: 'viewport_request', clientId: 'peer', targetClientId: 'self' });
    expect(socket.frames.at(-1)).toMatchObject({ type: 'viewport', viewport: { x: 2 } });
    client.sendSpotlight();
    expect(socket.frames.slice(-2)).toMatchObject([{ type: 'viewport', viewport: { x: 2 } }, { type: 'spotlight' }]);
    const room = useCollabStore.getState();
    room.setFollowingClientId('peer');
    const before = socket.frames.length;
    publishRoomViewport(share.workspaceId, targetId, { x: 77, y: 12, zoom: 2 });
    socket.receive({ type: 'viewport_request', clientId: 'other' });
    expect(socket.frames).toHaveLength(before);
    room.setFollowingClientId(null);
    client.sendSpotlight();
    expect(socket.frames.slice(-2)).toMatchObject([{ type: 'viewport', viewport: { x: 77 } }, { type: 'spotlight' }]);
  });

  it('expires ephemeral events and applies follow, config, and terminal close updates', () => {
    vi.useFakeTimers();
    const { client, socket } = joinedRoom();
    cleanup = bindCollabRoom(client, serverUrl, { mode: 'guest', share, token: 'public-token', sessionToken: 'session', participants: [] });
    socket.receive(welcome);
    expect(getGuestShareAuthHeaders()).toEqual({ 'X-InkOS-Share-Token': 'public-token', 'X-InkOS-Share-Session': 'session' });
    const peer = { clientId: 'peer', nickname: '同学', color: '#385641', role: 'guest' };
    socket.receive({ type: 'presence', participants: [peer] });
    const viewport = { type: 'viewport', clientId: 'peer', activeTargetId: targetId, viewport: { x: 10, y: 20, zoom: 1.5 }, ts: 1 };
    socket.receive(viewport);
    useCollabStore.getState().setFollowingClientId('peer');
    expect(useCollabStore.getState().followedViewport).toEqual(viewport);
    socket.receive({ type: 'cursor', ...peer, targetId, x: 1, y: 2, ts: 1 });
    socket.receive({ type: 'laser', ...peer, trailId: 'beam-1', points: [{ x: 1, y: 2 }], targetId, size: 2, strokeColor: '#385641', ts: 1 });
    vi.advanceTimersByTime(16);
    expect(Object.keys(useCollabStore.getState().remoteLasersByTarget[targetId] ?? {})).toHaveLength(1);
    vi.advanceTimersByTime(1800);
    expect(useCollabStore.getState().remoteLasersByTarget).toEqual({});
    expect(Object.keys(useCollabStore.getState().remoteCursorsByTarget[targetId] ?? {})).toEqual(['peer']);
    vi.advanceTimersByTime(8200);
    expect(useCollabStore.getState().remoteCursorsByTarget).toEqual({});
    socket.receive({ type: 'room-config', permission: 'view', allowMathOcr: true, expiresAt: 400 });
    expect(useCollabStore.getState()).toMatchObject({ permission: 'view', allowMathOcr: true, expiresAt: 400 });
    socket.receive({ type: 'room-closed', reason: 'rotated' });
    expect(useCollabStore.getState()).toMatchObject({ connectionStatus: 'closed', closedReason: 'rotated', followingClientId: null });
    vi.advanceTimersByTime(30_000);
    expect(RoomSocket.instances).toHaveLength(1);
  });

  it('throttles sendLaser and scales cursor, stroke-live, and laser intervals by participant count', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    const { client, socket } = joinedRoom();
    const participants = Array.from({ length: 12 }, (_, idx) => ({
      clientId: `peer-${idx}`, nickname: `P${idx}`, color: '#527d9a', role: 'guest' as const,
    }));
    socket.receive({ type: 'presence', participants });

    // For 12 participants: cursor interval is 100ms, stroke-live and laser intervals are 66ms.
    client.sendCursor({ targetId, x: 1, y: 1, tool: 'pen' });
    client.sendCursor({ targetId, x: 2, y: 2, tool: 'pen' });
    expect(socket.frames.filter(({ type }) => type === 'cursor')).toHaveLength(1);
    vi.advanceTimersByTime(50);
    expect(socket.frames.filter(({ type }) => type === 'cursor')).toHaveLength(1);
    vi.advanceTimersByTime(50);
    expect(socket.frames.filter(({ type }) => type === 'cursor')).toHaveLength(2);
    expect(socket.frames.at(-1)).toMatchObject({ type: 'cursor', x: 2, y: 2 });

    // sendLaser throttles and coalesces queued points within the 66ms window.
    const laserBase = { targetId, strokeColor: '#ff0000', size: 4 } as const;
    client.sendLaser({ ...laserBase, trailId: 't1', points: [{ x: 1, y: 1 }] });
    client.sendLaser({ ...laserBase, trailId: 't2', points: [{ x: 2, y: 2 }] });
    client.sendLaser({ ...laserBase, trailId: 't3', points: [{ x: 3, y: 3 }] });
    expect(socket.frames.filter(({ type }) => type === 'laser')).toHaveLength(1);
    vi.advanceTimersByTime(40);
    expect(socket.frames.filter(({ type }) => type === 'laser')).toHaveLength(1);
    vi.advanceTimersByTime(26);
    const lasers = socket.frames.filter(({ type }) => type === 'laser');
    expect(lasers).toHaveLength(2);
    expect(lasers[1]).toMatchObject({ type: 'laser', trailId: 't3', points: [{ x: 2, y: 2 }, { x: 3, y: 3 }] });

    // sendStrokeLive move batches flush at 66ms for 12 participants instead of 33ms.
    const stroke = { strokeId: 's-adapt', targetId, tool: 'pen', strokeColor: '#111111', size: 2, opacity: 1 } as const;
    client.sendStrokeLive({ ...stroke, phase: 'move', points: [{ x: 4, y: 5 }] });
    vi.advanceTimersByTime(33);
    expect(socket.frames.filter(({ type }) => type === 'stroke-live')).toHaveLength(0);
    vi.advanceTimersByTime(33);
    expect(socket.frames.filter(({ type }) => type === 'stroke-live')).toHaveLength(1);
  });
});
