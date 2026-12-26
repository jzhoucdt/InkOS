import type { CanvasTargetId, InkDocument, InkSelection, SpatialLink } from '../types/ink';
import { decodeRoomOperation, serializeRoomOperation } from './collabStrokeCodec';
import { withRequestTimeout } from './requestTimeout';
import { normalizeSyncUrl, type RemoteOperation, type SyncConfig, type SyncEntityVersionMeta, type SyncOperation } from './syncClient';

export const SHARE_BOOTSTRAP_TIMEOUT_MS = 60_000;

export type SharePermission = 'view' | 'edit';
export type CollabConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'closed';

export interface CollabParticipant {
  clientId: string;
  nickname: string;
  color: string;
  role: 'owner' | 'guest';
  activeTargetId?: CanvasTargetId;
  page?: number;
  avatarUrl?: string;
}

export function sanitizeAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : undefined;
  } catch {
    return undefined;
  }
}

interface ShareConfig {
  permission: SharePermission;
  allowMathOcr: boolean;
  expiresAt: number | null;
}

interface ShareState extends ShareConfig {
  workspaceId: string;
  activeCount: number;
  allow_fork_export?: boolean;
  protect_owner_layer?: boolean;
}

export interface ShareSummary extends ShareState {
  id: string;
  hasPassword: boolean;
  expiresInHours?: number | null;
  createdAt: number;
  updatedAt: number;
  revoked: boolean;
  participants: CollabParticipant[];
}

export interface ShareInfo extends ShareState {
  shareId: string;
  title: string;
  requiresPassword: boolean;
  unlocked: boolean;
  participants: CollabParticipant[];
}

export interface ShareBootstrap extends Omit<InkSelection, 'pageFrames'> {
  allowedResourceIds?: string[] | null;
  share: ShareState & { id: string; hasPassword: boolean };
  cursor: number;
  workspace: InkDocument;
  documents: InkDocument[];
  pageFrames?: InkSelection['pageFrames'];
  spatialLinks: SpatialLink[];
  blobHashes: string[];
  participants: CollabParticipant[];
  versions?: Partial<Record<'strokes' | 'notes' | 'clips' | 'images' | 'docRefs' | 'pageFrames' | 'spatialLinks', Record<string, SyncEntityVersionMeta>>>;
}

export interface ShareBundleTargetEntry {
  targetId: string;
  chunks: string[];
  bytes: number;
  entityCount: number;
}

export interface ShareSkeletonBundle {
  shareId: string;
  workspaceId: string;
  cursor: number;
  encoding: 'identity' | 'gzip' | 'zstd';
  chunkBytes?: number;
  createdAt: number;
  targets: ShareBundleTargetEntry[];
  metaChunks: string[];
  metaBytes: number;
  opChunks: string[];
  opBytes: number;
}

export interface ShareSkeleton {
  share: ShareBootstrap['share'];
  cursor: number;
  workspace: InkDocument;
  documents: InkDocument[];
  allowedResourceIds?: string[] | null;
  participants: CollabParticipant[];
  blobHashes: string[];
  initialTargetId?: string | null;
  totalEntities: number;
  bundle: ShareSkeletonBundle;
}

export interface ShareSkeletonProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface ShareOptions {
  permission?: SharePermission;
  allowMathOcr?: boolean;
  password?: string | null;
  expiresInHours?: number | null;
}

export interface UpdateShareOptions extends ShareOptions {
  clearPassword?: boolean;
  clearExpiry?: boolean;
}

interface ShareLink {
  share: ShareSummary;
  token: string;
  sharePath: string;
}

export class CollabHttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter: number | null = null,
    message = `分享请求失败（${status}）`,
    readonly code?: string,
    readonly detail?: string,
    readonly actionUrl?: string,
    readonly actionLabel?: string,
  ) {
    super(message);
    this.name = 'CollabHttpError';
  }
}

type OwnerAuth = Pick<SyncConfig, 'serverUrl' | 'authToken'>;

function sharePath(token: string) {
  return `/api/share/${encodeURIComponent(token)}`;
}

function ownerPath(shareId: string) {
  return `/api/shares/${encodeURIComponent(shareId)}`;
}

async function request<T>(config: OwnerAuth, path: string, init: RequestInit = {}, body?: unknown,
  timeoutMs?: number): Promise<T> {
  const headers = new Headers(init.headers);
  if (config.authToken?.trim()) headers.set('Authorization', `Bearer ${config.authToken.trim()}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return withRequestTimeout(init.signal, async (signal) => {
    const response = await fetch(`${normalizeSyncUrl(config.serverUrl)}${path}`, {
      // The desktop WebView calls a different origin. Owner auth there uses the explicit bearer header.
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', ...init, headers, signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const value = response.headers.get('Retry-After');
      const seconds = value && (/^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000));
      let code = response.headers.get('X-InkOS-Error-Code') || undefined;
      let detail: string | undefined;
      let actionUrl: string | undefined;
      let actionLabel: string | undefined;
      try {
        const parsed = await response.json() as { code?: unknown; detail?: unknown; message?: unknown; action_url?: unknown; action_label?: unknown; actionUrl?: unknown; actionLabel?: unknown };
        if (typeof parsed?.code === 'string' && parsed.code.trim()) code = parsed.code.trim();
        actionUrl = typeof parsed.action_url === 'string' ? parsed.action_url : typeof parsed.actionUrl === 'string' ? parsed.actionUrl : undefined;
        actionLabel = typeof parsed.action_label === 'string' ? parsed.action_label : typeof parsed.actionLabel === 'string' ? parsed.actionLabel : undefined;
        if (typeof parsed?.detail === 'string' && parsed.detail.trim()) {
          detail = parsed.detail.trim();
        } else if (typeof parsed?.message === 'string' && parsed.message.trim()) {
          detail = parsed.message.trim();
        } else if (parsed?.detail && typeof parsed.detail === 'object') {
          const nested = parsed.detail as { code?: unknown; detail?: unknown; message?: unknown; action_url?: unknown; action_label?: unknown; actionUrl?: unknown; actionLabel?: unknown };
          if (!code && typeof nested.code === 'string' && nested.code.trim()) code = nested.code.trim();
          if (typeof nested.detail === 'string' && nested.detail.trim()) detail = nested.detail.trim();
          else if (typeof nested.message === 'string' && nested.message.trim()) detail = nested.message.trim();
          if (typeof nested.action_url === 'string') actionUrl = nested.action_url;
          else if (typeof nested.actionUrl === 'string') actionUrl = nested.actionUrl;
          if (typeof nested.action_label === 'string') actionLabel = nested.action_label;
          else if (typeof nested.actionLabel === 'string') actionLabel = nested.actionLabel;
        }
      } catch {
        // Non-JSON error bodies still preserve HTTP status and Retry-After.
      }
      throw new CollabHttpError(
        response.status,
        typeof seconds === 'number' && Number.isFinite(seconds) ? Math.max(0, seconds) : null,
        detail || `分享请求失败（${response.status}）`,
        code,
        detail,
        actionUrl,
        actionLabel,
      );
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }, timeoutMs);
}

export { request as requestShareApi };

export function createWorkspaceShare(config: OwnerAuth, input: ShareOptions & { workspaceId: string }) {
  return request<ShareLink>(config, '/api/shares', { method: 'POST' }, input);
}

export function getWorkspaceShare(config: OwnerAuth, workspaceId: string, signal?: AbortSignal) {
  return request<{ share: ShareSummary | null; shares: ShareSummary[] }>(config, `/api/shares?${new URLSearchParams({ workspaceId })}`, { signal });
}

export function updateWorkspaceShare(config: OwnerAuth, shareId: string, input: UpdateShareOptions) {
  return request<{ share: ShareSummary }>(config, ownerPath(shareId), { method: 'PATCH' }, input);
}

export function rotateWorkspaceShare(config: OwnerAuth, shareId: string) {
  return request<ShareLink>(config, `${ownerPath(shareId)}/rotate`, { method: 'POST' });
}

export function revokeWorkspaceShare(config: OwnerAuth, shareId: string) {
  return request<{ ok: true; id: string }>(config, ownerPath(shareId), { method: 'DELETE' });
}

export function fetchShareInfo(serverUrl: string, token: string, signal?: AbortSignal, options?: { prepareBundle?: boolean }) {
  const query = options?.prepareBundle ? '?prepareBundle=true' : '';
  return request<ShareInfo>({ serverUrl }, `${sharePath(token)}/info${query}`, { signal, credentials: 'omit' });
}

export function unlockShare(serverUrl: string, token: string, password: string, signal?: AbortSignal) {
  return request<{ sessionToken: string; expiresAt: number }>(
    { serverUrl }, `${sharePath(token)}/unlock`, { method: 'POST', signal, credentials: 'omit' }, { password },
  );
}

export function fetchShareBootstrap(serverUrl: string, token: string, sessionToken?: string, signal?: AbortSignal) {
  return request<ShareBootstrap>({ serverUrl }, `${sharePath(token)}/bootstrap`, {
    credentials: 'omit', signal, headers: sessionToken ? { 'X-InkOS-Share-Session': sessionToken } : undefined,
  }, undefined, SHARE_BOOTSTRAP_TIMEOUT_MS);
}

export function fetchShareSkeleton(serverUrl: string, token: string, sessionToken?: string, signal?: AbortSignal,
  onProgress?: (progress: ShareSkeletonProgress) => void) {
  const headers = new Headers();
  if (sessionToken) headers.set('X-InkOS-Share-Session', sessionToken);
  return withRequestTimeout(signal, async (requestSignal) => {
    const response = await fetch(`${normalizeSyncUrl(serverUrl)}${sharePath(token)}/skeleton`, {
      headers, signal: requestSignal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    if (!response.ok) throw new CollabHttpError(response.status);
    const totalBytes = Number(response.headers.get('Content-Length')) || 0;
    const reader = response.body?.getReader();
    if (!reader) {
      const value = await response.json() as ShareSkeleton;
      onProgress?.({ loadedBytes: 0, totalBytes, percent: totalBytes ? 100 : 100 });
      return value;
    }
    const parts: Uint8Array[] = [];
    let loadedBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loadedBytes += value.byteLength;
      onProgress?.({ loadedBytes, totalBytes, percent: totalBytes ? Math.min(99, Math.floor(loadedBytes / totalBytes * 100)) : 0 });
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(concatBytes(parts, loadedBytes));
    onProgress?.({ loadedBytes, totalBytes, percent: 100 });
    return JSON.parse(text) as ShareSkeleton;
  }, SHARE_BOOTSTRAP_TIMEOUT_MS);
}

function concatBytes(parts: Uint8Array[], byteLength: number): Uint8Array {
  const result = new Uint8Array(byteLength);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

interface LiveIdentity {
  clientId: string;
  nickname: string;
  color: string;
  ts: number;
}

export interface CollabPoint { x: number; y: number; p?: number; t?: number }

export interface CursorEvent extends LiveIdentity {
  type: 'cursor'; targetId: CanvasTargetId; x: number; y: number; tool: string; active?: boolean; page?: number;
}

export interface StrokeLiveEvent extends LiveIdentity {
  type: 'stroke-live'; strokeId: string; targetId: CanvasTargetId; phase: 'start' | 'move' | 'end' | 'cancel';
  tool: string; strokeColor: string; size: number; opacity: number; points: CollabPoint[];
}

export interface LaserEvent extends LiveIdentity {
  type: 'laser'; trailId: string; targetId: CanvasTargetId; points: CollabPoint[]; strokeColor: string; size: number;
}

export interface RemoteViewportEvent extends Omit<LiveIdentity, 'nickname' | 'color'> {
  type: 'viewport'; activeTargetId: CanvasTargetId; page?: number; nickname?: string; color?: string;
  viewport: {
    x: number; y: number; zoom: number; scrollY?: number; paneId?: string;
    centerX?: number; centerY?: number; visibleWidth?: number; visibleHeight?: number;
    pageOffsetRatio?: number;
    pageCenterXRatio?: number;
    visiblePageWidth?: number;
    visiblePageHeight?: number;
  };
}

export interface SpotlightEvent {
  type: 'spotlight';
  clientId: string;
  userName: string;
  color: string;
  timestamp: number;
  viewport?: RemoteViewportEvent;
}

export interface CollabEvents {
  welcome: ShareConfig & { type: 'welcome'; clientId: string; role: 'owner' | 'guest'; nickname: string; color: string;
    shareId: string; workspaceId: string; participants: CollabParticipant[]; blobHashes?: string[]; cursor?: number; catchUpTruncated?: boolean;
    strokeCodec?: 'd1'; viewports?: Record<string, RemoteViewportEvent>; followStates?: Record<string, string>;
    presentationMode?: boolean; presenterClientId?: string | null };
  presence: { type: 'presence'; participants: CollabParticipant[] };
  cursor: CursorEvent;
  'stroke-live': StrokeLiveEvent;
  laser: LaserEvent;
  op: { type: 'op'; clientId: string; op: RemoteOperation };
  'op-ack': { type: 'op-ack'; opId: string; cursor: number };
  'send-ready': { type: 'send-ready' };
  viewport: RemoteViewportEvent;
  viewport_request: { type: 'viewport_request'; clientId: string; targetClientId?: string };
  spotlight: SpotlightEvent;
  follow_state: { type: 'follow_state'; clientId: string; followingClientId: string | null };
  presentation_state: { type: 'presentation_state'; active: boolean; presenterClientId: string | null; presenterName?: string;
    presenterColor?: string; presenterAvatarUrl?: string; viewport?: RemoteViewportEvent };
  'room-config': ShareConfig & { type: 'room-config' };
  'room-closed': { type: 'room-closed'; reason: 'revoked' | 'rotated' };
  error: { type: 'error'; code: string; opId?: string; detail: string };
  status: { type: 'status'; status: CollabConnectionStatus; reason?: string };
}

type LiveInput<T> = Omit<T, keyof LiveIdentity | 'type'>;
export type RoomOptions = OwnerAuth & { nickname: string; clientId?: string; color?: string; avatarUrl?: string } & (
  { mode: 'owner'; shareId: string } | { mode: 'guest'; token: string; sessionToken?: string; cursor?: number }
);

const heartbeatMs = 25_000;
const frameLimit = 65_536;
export const MAX_ROOM_PENDING_ACKS = 32;
export const MAX_ROOM_BUFFERED_BYTES = 256 * 1024;
const sendRetryMs = 75;
const frameEncoder = new TextEncoder();
const maxPointsPerFrame = 512;
const clientEvents = new Set([
  'welcome', 'presence', 'cursor', 'stroke-live', 'laser', 'op', 'op-ack', 'viewport',
  'viewport_request', 'spotlight', 'follow_state', 'presentation_state',
  'room-config', 'room-closed', 'error',
]);
const terminalCodes: Record<number, string> = { 4401: 'unauthorized', 4402: 'payment-required', 4403: 'forbidden',
  4404: 'unavailable', 4410: 'revoked', 4426: 'upgrade-required' };

export type RoomOperationSendResult = 'sent' | 'blocked' | 'too-large';
export type AdaptiveLiveKind = 'cursor' | 'stroke-live' | 'laser';

export function adaptiveLiveIntervalMs(participantCount: number, kind: AdaptiveLiveKind): number {
  if (participantCount <= 4) return 33;
  if (participantCount <= 8) return kind === 'cursor' ? 66 : 50;
  if (participantCount <= 16) return kind === 'cursor' ? 100 : 66;
  return kind === 'cursor' ? 150 : 80;
}

export class CollabRoomClient {
  private socket?: WebSocket;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private sendRetryTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private waitingForPong = false;
  private reconnectAttempts = 0;
  private stopped = true;
  private joined = false;
  private compactStrokes = false;
  private readonly listeners = new Map<keyof CollabEvents, Set<(event: never) => void>>();
  private readonly sentOps = new Set<string>();
  private readonly inFlightOps = new Set<string>();
  private readonly cursorClock = { last: -Infinity, timer: undefined as ReturnType<typeof setTimeout> | undefined };
  private readonly viewportClock = { last: -Infinity, timer: undefined as ReturnType<typeof setTimeout> | undefined };
  private readonly laserClock = { last: -Infinity, timer: undefined as ReturnType<typeof setTimeout> | undefined };
  private latestViewport?: LiveInput<RemoteViewportEvent>;
  private pendingLaser?: LiveInput<LaserEvent>;
  private participantCount = 1;
  private following = false;
  private readonly strokeMoves = new Map<string, LiveInput<StrokeLiveEvent>>();
  private strokeTimer?: ReturnType<typeof setTimeout>;
  private identity: Omit<LiveIdentity, 'ts'>;
  private bootstrapCursor: number;

  constructor(private readonly options: RoomOptions) {
    this.identity = { clientId: options.clientId ?? '', nickname: options.nickname, color: options.color ?? '' };
    this.bootstrapCursor = options.mode === 'guest' ? options.cursor ?? 0 : 0;
  }

  setCursor(cursor: number): void {
    if (this.options.mode === 'guest' && Number.isSafeInteger(cursor) && cursor >= 0) this.bootstrapCursor = cursor;
  }

  on<K extends keyof CollabEvents>(type: K, listener: (event: CollabEvents[K]) => void): () => void {
    let listeners = this.listeners.get(type);
    if (!listeners) this.listeners.set(type, listeners = new Set());
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  private emit(event: CollabEvents[keyof CollabEvents]) {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event as never);
  }

  private status(status: CollabConnectionStatus, reason?: string) {
    this.emit({ type: 'status', status, reason });
  }

  connect(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.reconnectAttempts = 0;
    this.open();
  }

  disconnect(): void {
    this.stop();
    this.status('disconnected');
  }

  close(reason: string): void {
    this.stop();
    this.status('closed', reason);
  }

  private stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    const socket = this.socket;
    this.socket = undefined;
    this.resetSocketState();
    socket?.close(1000);
  }

  private resetSocketState() {
    this.joined = false;
    this.following = false;
    this.participantCount = 1;
    this.latestViewport = undefined;
    this.pendingLaser = undefined;
    clearInterval(this.heartbeat);
    clearTimeout(this.sendRetryTimer);
    this.sendRetryTimer = undefined;
    this.waitingForPong = false;
    this.inFlightOps.clear();
    for (const clock of [this.cursorClock, this.viewportClock, this.laserClock]) {
      clearTimeout(clock.timer);
      clock.timer = undefined;
      clock.last = -Infinity;
    }
    clearTimeout(this.strokeTimer);
    this.strokeTimer = undefined;
    this.strokeMoves.clear();
  }

  private open(): void {
    const { options } = this;
    this.status('connecting');
    let socket: WebSocket;
    try {
      const path = options.mode === 'owner' ? ownerPath(options.shareId) : sharePath(options.token);
      const url = new URL(`${normalizeSyncUrl(options.serverUrl)}${path}/ws`);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('nickname', this.identity.nickname);
      url.searchParams.set('strokeCodec', 'd1');
      if (this.identity.clientId) url.searchParams.set('clientId', this.identity.clientId);
      if (this.identity.color) url.searchParams.set('color', this.identity.color);
      const avatarUrl = sanitizeAvatarUrl(options.avatarUrl);
      if (avatarUrl) url.searchParams.set('avatarUrl', avatarUrl);
      if (options.mode === 'guest') {
        url.searchParams.set('cursor', String(this.bootstrapCursor));
        if (options.sessionToken) url.searchParams.set('session', options.sessionToken);
      }
      if (options.mode === 'owner' && options.authToken?.trim()) url.searchParams.set('token', options.authToken.trim());
      this.socket = socket = new WebSocket(url);
    } catch {
      this.stopped = true;
      this.status('closed', 'unavailable');
      return;
    }
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.heartbeat = setInterval(() => {
        if (this.waitingForPong) socket.close(4000);
        else this.waitingForPong = this.send({ type: 'ping' });
      }, heartbeatMs);
    };
    socket.onmessage = ({ data }) => { if (this.socket === socket) this.receive(data); };
    socket.onclose = ({ code, reason }) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.resetSocketState();
      if (terminalCodes[code]) {
        this.stopped = true;
        const closeDetail = typeof reason === 'string' ? reason.trim() : '';
        this.status('closed', code === 4410 && (closeDetail === 'rotated' || closeDetail === 'revoked') ? closeDetail
          : closeDetail ? `${terminalCodes[code]}: ${closeDetail}` : terminalCodes[code]);
      } else if (!this.stopped) {
        this.status('connecting');
        const delay = Math.min(30_000, 500 * 2 ** Math.min(this.reconnectAttempts++, 6));
        this.reconnectTimer = setTimeout(() => this.open(), code === 4429 ? Math.max(delay, 5000) : delay);
      }
    };
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string' || data.length > frameLimit) return;
    let event: CollabEvents[keyof CollabEvents] | { type: 'pong' };
    try { event = JSON.parse(data); } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'pong') { this.waitingForPong = false; return; }
    if (!clientEvents.has(event.type)) return;
    if (event.type === 'welcome') {
      this.identity = { clientId: event.clientId, nickname: event.nickname, color: event.color };
      this.compactStrokes = event.strokeCodec === 'd1';
      this.participantCount = Math.max(1, event.participants?.length ?? 1);
      this.reconnectAttempts = 0;
      this.joined = true;
    }
    if (event.type === 'presence') {
      this.participantCount = Math.max(1, event.participants?.length ?? 1);
    }
    if (event.type === 'op') {
      if (!event.op || this.sentOps.has(event.op.opId) || event.clientId === this.identity.clientId) return;
      const decoded = decodeRoomOperation(event.op);
      if (!decoded) return;
      event.op = decoded;
    }
    if (event.type === 'op-ack') this.inFlightOps.delete(event.opId);
    if (event.type === 'error' && event.opId) this.inFlightOps.delete(event.opId);
    this.emit(event);
    if (event.type === 'welcome' && this.joined) this.status('connected');
    if (event.type === 'room-closed' && !this.stopped) {
      this.close(event.reason);
    }
  }

  private send(message: object): boolean {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    const json = JSON.stringify(message);
    if (json.length > frameLimit) return false;
    const bytes = frameEncoder.encode(json).byteLength;
    if (bytes > frameLimit || (socket.bufferedAmount ?? 0) + bytes > MAX_ROOM_BUFFERED_BYTES) return false;
    try {
      socket.send(json);
      return true;
    } catch {
      return false;
    }
  }

  private sendLive(type: string, payload: object): boolean {
    return this.joined && this.send({ type, ...payload, ...this.identity, ts: Date.now() });
  }

  private throttle(clock: typeof this.cursorClock, waitMs: number, send: () => void): void {
    if (!this.joined) return;
    clearTimeout(clock.timer);
    const sendLatest = () => {
      clock.timer = undefined;
      clock.last = performance.now();
      send();
    };
    const delay = waitMs - (performance.now() - clock.last);
    if (delay <= 0) sendLatest();
    else clock.timer = setTimeout(sendLatest, delay);
  }

  sendCursor(event: LiveInput<CursorEvent>): void {
    this.throttle(this.cursorClock, adaptiveLiveIntervalMs(this.participantCount, 'cursor'), () => this.sendLive('cursor', event));
  }

  rememberViewport(event: LiveInput<RemoteViewportEvent>): void {
    this.latestViewport = event;
  }

  sendViewport(event: LiveInput<RemoteViewportEvent>): void {
    if (!this.joined || this.following) return;
    this.rememberViewport(event);
    this.throttle(this.viewportClock, 150, () => this.sendLive('viewport', event));
  }

  requestViewport(targetClientId?: string): void {
    if (this.joined) this.send({ type: 'viewport_request', targetClientId });
  }

  refreshViewport(): void {
    if (!this.following && this.latestViewport) {
      clearTimeout(this.viewportClock.timer);
      this.sendLive('viewport', this.latestViewport);
    }
  }

  sendFollowState(followingClientId: string | null): void {
    this.following = Boolean(followingClientId);
    if (this.following) clearTimeout(this.viewportClock.timer);
    if (this.joined) this.send({ type: 'follow_state', followingClientId });
  }

  sendSpotlight(): void {
    this.refreshViewport();
    if (this.joined) this.send({ type: 'spotlight' });
  }

  sendPresentationState(active: boolean): void {
    if (this.joined) this.send({ type: 'presentation_state', active });
  }

  private flushStroke(strokeId: string): void {
    const move = this.strokeMoves.get(strokeId);
    this.strokeMoves.delete(strokeId);
    if (!move) return;
    for (let offset = 0; offset < move.points.length; offset += maxPointsPerFrame) {
      this.sendLive('stroke-live', { ...move, points: move.points.slice(offset, offset + maxPointsPerFrame) });
    }
  }

  sendStrokeLive(event: LiveInput<StrokeLiveEvent>): void {
    if (!this.joined) return;
    if (event.phase === 'move') {
      const queued = this.strokeMoves.get(event.strokeId);
      this.strokeMoves.set(event.strokeId, { ...event, points: [...(queued?.points ?? []), ...event.points] });
      this.strokeTimer ??= setTimeout(() => {
        this.strokeTimer = undefined;
        for (const id of this.strokeMoves.keys()) this.flushStroke(id);
      }, adaptiveLiveIntervalMs(this.participantCount, 'stroke-live'));
      return;
    }
    if (event.phase === 'end') this.flushStroke(event.strokeId);
    else this.strokeMoves.delete(event.strokeId);
    this.sendLive('stroke-live', { ...event, points: event.points.slice(0, maxPointsPerFrame) });
  }

  sendLaser(event: LiveInput<LaserEvent>): void {
    if (!this.joined) return;
    const queued = this.pendingLaser;
    const points = queued && queued.targetId === event.targetId
      ? [...queued.points, ...event.points].slice(-maxPointsPerFrame)
      : event.points.slice(-maxPointsPerFrame);
    this.pendingLaser = { ...event, points };
    this.throttle(this.laserClock, adaptiveLiveIntervalMs(this.participantCount, 'laser'), () => {
      const pending = this.pendingLaser;
      this.pendingLaser = undefined;
      if (pending) this.sendLive('laser', pending);
    });
  }

  private retrySending(): void {
    // WebSocket has no buffer-drained event.
    this.sendRetryTimer ??= setTimeout(() => {
      this.sendRetryTimer = undefined;
      if (this.canSendOp()) this.emit({ type: 'send-ready' });
    }, sendRetryMs);
  }

  canSendOp(): boolean {
    if (!this.joined || this.socket?.readyState !== WebSocket.OPEN || this.inFlightOps.size >= MAX_ROOM_PENDING_ACKS) return false;
    // Leave room for a full frame before preparing or encoding the next operation.
    if ((this.socket.bufferedAmount ?? 0) <= MAX_ROOM_BUFFERED_BYTES - frameLimit) return true;
    this.retrySending();
    return false;
  }

  sendOp(op: SyncOperation): RoomOperationSendResult {
    const socket = this.socket;
    if (!socket || this.inFlightOps.has(op.opId) || !this.canSendOp()) return 'blocked';
    const json = serializeRoomOperation(op, this.compactStrokes);
    if (!json || json.length > frameLimit || frameEncoder.encode(json).byteLength > frameLimit) return 'too-large';
    try {
      socket.send(json);
    } catch {
      this.retrySending();
      return 'blocked';
    }
    this.sentOps.add(op.opId);
    this.inFlightOps.add(op.opId);
    if (this.sentOps.size > 4096) this.sentOps.delete(this.sentOps.values().next().value!);
    return 'sent';
  }
}
