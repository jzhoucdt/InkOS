import { create } from 'zustand';
import {
  type CollabConnectionStatus, type CollabParticipant, type CollabRoomClient, type CursorEvent, type LaserEvent,
  type RemoteViewportEvent, type ShareBootstrap, type SharePermission, type ShareSummary,
  type CollabPoint, type SpotlightEvent, type StrokeLiveEvent,
} from '../sync/collabClient';
import type { ShareAuthHeaders } from '../sync/syncClient';
import type { CanvasTargetId } from '../types/ink';

export type { RemoteViewportEvent } from '../sync/collabClient';
export type RemoteCursorState = CursorEvent & { receivedAt: number };
export type RemoteLiveStroke = Omit<StrokeLiveEvent, 'points'> & {
  receivedAt: number;
  pendingCommit: boolean;
  blocks: readonly (readonly CollabPoint[])[];
  tail: readonly CollabPoint[];
};
export type RemoteLaserTrail = LaserEvent & { receivedAt: number };

type TargetSnapshots<T> = Readonly<Record<string, Readonly<Record<string, T>>>>;

// Only snapshots of changed targets reach React. Incoming events update these room-local maps.
class PreviewBuckets<T extends { targetId: CanvasTargetId }> {
  private readonly items = new Map<string, T>();
  private readonly targets = new Map<CanvasTargetId, Map<string, T>>();
  private readonly changed = new Set<CanvasTargetId>();

  get(key: string): T | undefined { return this.items.get(key); }

  set(key: string, item: T): void {
    const previous = this.items.get(key);
    if (previous && previous.targetId !== item.targetId) this.delete(key);
    let bucket = this.targets.get(item.targetId);
    if (!bucket) {
      bucket = new Map();
      this.targets.set(item.targetId, bucket);
    }
    this.items.set(key, item);
    bucket.set(key, item);
    this.changed.add(item.targetId);
  }

  delete(key: string): void {
    const item = this.items.get(key);
    if (!item) return;
    const bucket = this.targets.get(item.targetId)!;
    this.items.delete(key);
    bucket.delete(key);
    if (!bucket.size) this.targets.delete(item.targetId);
    this.changed.add(item.targetId);
  }

  retain(keep: (item: T, key: string) => boolean): void {
    for (const [key, item] of this.items) if (!keep(item, key)) this.delete(key);
  }

  publish<Snapshot>(previous: TargetSnapshots<Snapshot>, snapshot: (item: T) => Snapshot): TargetSnapshots<Snapshot> {
    if (!this.changed.size) return previous;
    const next = { ...previous };
    for (const target of this.changed) {
      const bucket = this.targets.get(target);
      if (bucket) next[target] = Object.fromEntries(Array.from(bucket, ([key, item]) => [key, snapshot(item)]));
      else delete next[target];
    }
    this.changed.clear();
    return next;
  }

  get hasChanges(): boolean { return this.changed.size > 0; }
}

const STROKE_BLOCK_POINTS = 128;
const PENDING_COMMIT_TIMEOUT_MS = 5000;
interface StrokeDraft {
  targetId: CanvasTargetId;
  details: Omit<RemoteLiveStroke, 'blocks' | 'tail'>;
  blocks: (readonly CollabPoint[])[];
  tail: CollabPoint[];
  snapshot?: RemoteLiveStroke;
  snapshotDetails?: StrokeDraft['details'];
}

function appendStrokePoints(stroke: StrokeDraft, points: readonly CollabPoint[]): void {
  for (const point of points) {
    if (stroke.tail.length === STROKE_BLOCK_POINTS) {
      stroke.blocks.push(stroke.tail);
      // Share the seam point so the round caps form a continuous round join.
      stroke.tail = [stroke.tail[STROKE_BLOCK_POINTS - 1]];
    }
    stroke.tail.push(point);
  }
}

function snapshotStroke(stroke: StrokeDraft): RemoteLiveStroke {
  const previous = stroke.snapshot;
  if (previous && stroke.snapshotDetails === stroke.details) return previous;
  const blocks = previous?.blocks.length === stroke.blocks.length ? previous.blocks : stroke.blocks.slice();
  const tail = previous && blocks === previous.blocks && previous.tail.length === stroke.tail.length
    ? previous.tail : stroke.tail.slice();
  stroke.snapshotDetails = stroke.details;
  return stroke.snapshot = { ...stroke.details, blocks, tail };
}

export interface BlobSource {
  channel: 'local' | 'range' | 'direct';
  sha256: string;
  name: string;
  updatedAt: number;
}

type RoomIdentity = { mode: 'owner'; share: ShareSummary } | {
  mode: 'guest'; share: ShareBootstrap['share']; token: string; sessionToken?: string; participants: CollabParticipant[];
};

interface RoomState {
  mode: 'idle' | 'owner' | 'guest';
  serverUrl: string;
  shareId: string | null;
  shareToken: string | null;
  shareSessionToken: string | null;
  workspaceId: string | null;
  permission: SharePermission;
  allowMathOcr: boolean;
  expiresAt: number | null;
  hasPassword: boolean;
  connectionStatus: CollabConnectionStatus;
  closedReason: string | null;
  selfClientId: string | null;
  selfNickname: string;
  selfColor: string;
  participants: CollabParticipant[];
  lastBlobSource: BlobSource | null;
  remoteCursorsByTarget: TargetSnapshots<RemoteCursorState>;
  remoteLiveStrokesByTarget: TargetSnapshots<RemoteLiveStroke>;
  committedStrokeIdsByTarget: Record<string, ReadonlySet<string>>;
  targetDocumentIds: Record<string, string>;
  remoteLasersByTarget: TargetSnapshots<RemoteLaserTrail>;
  followingClientId: string | null;
  followPaused: boolean;
  followers: string[];
  spotlight: SpotlightEvent | null;
  followedViewport: RemoteViewportEvent | null;
  mathServiceNotice: { message: string; retryAt: number } | null;
  operationNotice: string | null;
  hydration: { phase: 'idle' | 'loading' | 'hydrating' | 'synced'; percent: number; loadedBytes: number;
    totalBytes: number; loadedTargets: number; totalTargets: number };
  hydrationPriorityTargetId: string | null;
}

interface CollabStore extends RoomState {
  activeShareByWorkspace: Record<string, ShareSummary | null>;
  setActiveShare(workspaceId: string, share: ShareSummary | null): void;
  setFollowingClientId(clientId: string | null): void;
  pauseFollow(): void;
  resumeFollow(): void;
  setLastBlobSource(source: Omit<BlobSource, 'updatedAt'> | null): void;
  setCommittedStrokes(targetId: string, documentId: string, strokeIds: ReadonlySet<string>): void;
  clearCommittedStrokes(targetId: string): void;
  setHydration(progress: RoomState['hydration']): void;
  setHydrationPriorityTarget(targetId: string | null): void;
}

function emptyRoom(): RoomState {
  return {
    mode: 'idle', serverUrl: '', shareId: null, shareToken: null, shareSessionToken: null, workspaceId: null,
    permission: 'view', allowMathOcr: false, expiresAt: null, hasPassword: false,
    connectionStatus: 'disconnected', closedReason: null, selfClientId: null, selfNickname: '', selfColor: '', participants: [],
    remoteCursorsByTarget: {}, remoteLiveStrokesByTarget: {}, remoteLasersByTarget: {},
    committedStrokeIdsByTarget: {}, targetDocumentIds: {}, followingClientId: null, followedViewport: null,
    followPaused: false, followers: [], spotlight: null,
    mathServiceNotice: null, operationNotice: null, lastBlobSource: null,
    hydration: { phase: 'idle', percent: 0, loadedBytes: 0, totalBytes: 0, loadedTargets: 0, totalTargets: 0 },
    hydrationPriorityTargetId: null,
  };
}

export const useCollabStore = create<CollabStore>()((set, get) => ({
  ...emptyRoom(), activeShareByWorkspace: {},
  setActiveShare: (workspaceId, share) => set((state) => ({
    activeShareByWorkspace: { ...state.activeShareByWorkspace, [workspaceId]: share },
    ...(share && state.mode === 'owner' && state.shareId === share.id ? {
      hasPassword: share.hasPassword, permission: share.permission, allowMathOcr: share.allowMathOcr, expiresAt: share.expiresAt,
    } : {}),
  })),
  setFollowingClientId: (clientId) => {
    const { followingClientId, selfClientId, followPaused, followers, spotlight } = get();
    if ((clientId && clientId === selfClientId) || (followingClientId === clientId && !followPaused)) return;
    currentClient?.sendFollowState(clientId);
    set({ followingClientId: clientId, followPaused: false,
      followedViewport: clientId ? lastViewports.get(clientId) ?? null : null,
      followers: followers.filter((id) => id !== clientId),
      spotlight: spotlight?.clientId === clientId ? null : spotlight });
    if (clientId) currentClient?.requestViewport(clientId);
  },
  pauseFollow: () => {
    if (!get().followingClientId || get().followPaused) return;
    currentClient?.sendFollowState(null);
    set({ followPaused: true, followedViewport: null });
  },
  resumeFollow: () => {
    const { followingClientId, setFollowingClientId } = get();
    if (followingClientId) setFollowingClientId(followingClientId);
  },
  setLastBlobSource: (source) => set({ lastBlobSource: source ? { ...source, updatedAt: Date.now() } : null }),
  setCommittedStrokes: (targetId, documentId, strokeIds) => set((state) => ({
    committedStrokeIdsByTarget: { ...state.committedStrokeIdsByTarget, [targetId]: strokeIds },
    targetDocumentIds: { ...state.targetDocumentIds, [targetId]: documentId },
  })),
  setHydration: (hydration) => set({ hydration }),
  setHydrationPriorityTarget: (hydrationPriorityTargetId) => set({ hydrationPriorityTargetId }),
  clearCommittedStrokes: (targetId) => set((state) => {
    if (!(targetId in state.committedStrokeIdsByTarget) && !(targetId in state.targetDocumentIds)) return state;
    const committedStrokeIdsByTarget = { ...state.committedStrokeIdsByTarget };
    const targetDocumentIds = { ...state.targetDocumentIds };
    delete committedStrokeIdsByTarget[targetId];
    delete targetDocumentIds[targetId];
    return { committedStrokeIdsByTarget, targetDocumentIds };
  }),
}));

let currentClient: CollabRoomClient | undefined;
let detachCurrent: (() => void) | undefined;
const lastViewports = new Map<string, RemoteViewportEvent>();

export function getCollabRoomClient(): CollabRoomClient | undefined { return currentClient; }

export function canEditWorkspaceContent(): boolean {
  const { mode, permission, connectionStatus } = useCollabStore.getState();
  return mode !== 'guest' || (permission === 'edit' && connectionStatus !== 'closed');
}

export function getGuestShareAuthHeaders(): ShareAuthHeaders | null {
  const { mode, shareToken, shareSessionToken } = useCollabStore.getState();
  return mode === 'guest' && shareToken ? {
    'X-InkOS-Share-Token': shareToken,
    ...(shareSessionToken ? { 'X-InkOS-Share-Session': shareSessionToken } : {}),
  } : null;
}

export function bindCollabRoom(client: CollabRoomClient, serverUrl: string, room: RoomIdentity): () => void {
  detachCurrent?.();
  currentClient = client;
  const { share } = room;
  const state = useCollabStore;
  state.setState({ ...emptyRoom(), mode: room.mode, serverUrl, shareId: share.id, workspaceId: share.workspaceId,
    permission: share.permission, allowMathOcr: share.allowMathOcr, expiresAt: share.expiresAt, hasPassword: share.hasPassword,
    participants: room.mode === 'owner' ? room.share.participants : room.participants,
    ...(room.mode === 'guest' ? { shareToken: room.token, shareSessionToken: room.sessionToken ?? null } : {}),
  });

  const cursors = new PreviewBuckets<RemoteCursorState>();
  const lastExplicitCursorTs = new Map<string, number>();
  let pendingFollowClears = 0;
  const strokes = new PreviewBuckets<StrokeDraft>();
  const lasers = new PreviewBuckets<RemoteLaserTrail>();
  let cancelFrame: (() => void) | undefined;
  function scheduleFrame() {
    if (cancelFrame || !(cursors.hasChanges || strokes.hasChanges || lasers.hasChanges)) return;
    const publish = () => {
      cancelFrame = undefined;
      state.setState((current) => ({
        remoteCursorsByTarget: cursors.publish(current.remoteCursorsByTarget, (cursor) => cursor),
        remoteLiveStrokesByTarget: strokes.publish(current.remoteLiveStrokesByTarget, snapshotStroke),
        remoteLasersByTarget: lasers.publish(current.remoteLasersByTarget, (laser) => laser),
      }));
    };
    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(publish);
      cancelFrame = () => cancelAnimationFrame(frame);
    } else {
      const timer = setTimeout(publish, 16);
      cancelFrame = () => clearTimeout(timer);
    }
  }
  function setRoomPresence(participants: CollabParticipant[]) {
    const connected = new Set(participants.map(({ clientId }) => clientId));
    const keep = ({ clientId }: { clientId: string }) => connected.has(clientId);
    cursors.retain(keep);
    strokes.retain(({ details }) => keep(details));
    lasers.retain(keep);
    scheduleFrame();
    for (const clientId of lastViewports.keys()) if (!connected.has(clientId)) lastViewports.delete(clientId);
    for (const clientId of lastExplicitCursorTs.keys()) if (!connected.has(clientId)) lastExplicitCursorTs.delete(clientId);
    const current = state.getState();
    const following = current.followingClientId && connected.has(current.followingClientId);
    if (!following && current.followingClientId && !current.followPaused) client.sendFollowState(null);
    state.setState({ participants,
      followers: current.followers.filter((id) => connected.has(id)),
      spotlight: current.spotlight && keep(current.spotlight) ? current.spotlight : null,
      ...(following ? {} : { followingClientId: null, followPaused: false, followedViewport: null }) });
    const activeShare = current.activeShareByWorkspace[share.workspaceId];
    if (room.mode === 'owner' && activeShare?.id === share.id) {
      current.setActiveShare(share.workspaceId, { ...activeShare, participants, activeCount: participants.length,
        permission: current.permission, allowMathOcr: current.allowMathOcr, expiresAt: current.expiresAt });
    }
  }

  const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const strokeExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function clearStrokeExpiry(key: string) {
    clearTimeout(strokeExpiryTimers.get(key));
    strokeExpiryTimers.delete(key);
  }
  function removePreviews(matches: (stroke: StrokeDraft) => boolean) {
    let removed = false;
    strokes.retain((stroke, key) => {
      if (!matches(stroke)) return true;
      clearStrokeExpiry(key);
      removed = true;
      return false;
    });
    if (removed) state.setState((current) => ({
      remoteLiveStrokesByTarget: strokes.publish(current.remoteLiveStrokesByTarget, snapshotStroke),
    }));
  }
  const staleCutoff = setInterval(() => {
    const cutoff = Date.now() - 10_000;
    cursors.retain(({ receivedAt }) => receivedAt > cutoff);
    strokes.retain(({ details }) => details.receivedAt > cutoff);
    scheduleFrame();
  }, 1000);
  function receiveViewport(event: RemoteViewportEvent) {
    const current = state.getState();
    if (event.clientId === current.selfClientId) return;
    lastViewports.set(event.clientId, event);
    if (!current.followPaused && current.followingClientId === event.clientId) state.setState({ followedViewport: event });
  }
  const unsubscribes = [
    state.subscribe((next, previous) => {
      if (previous.followingClientId && !previous.followPaused && (!next.followingClientId || next.followPaused)) {
        pendingFollowClears++;
      }
    }),
    // A room op can arrive before the canvas applies it. Hand off only once that target has the ink.
    state.subscribe(({ committedStrokeIdsByTarget }, previous) => {
      if (committedStrokeIdsByTarget === previous.committedStrokeIdsByTarget) return;
      removePreviews(({ targetId, details }) => committedStrokeIdsByTarget[targetId]?.has(details.strokeId) ?? false);
    }),
    client.on('welcome', (event) => {
      lastViewports.clear();
      lastExplicitCursorTs.clear();
      pendingFollowClears = 0;
      state.setState({ selfClientId: event.clientId, selfNickname: event.nickname, selfColor: event.color,
        followers: Object.keys(event.followStates ?? {}).filter((id) => event.followStates?.[id] === event.clientId),
        permission: event.permission, allowMathOcr: event.allowMathOcr, expiresAt: event.expiresAt });
      for (const viewport of Object.values(event.viewports ?? {})) receiveViewport(viewport);
      setRoomPresence(event.participants);
    }),
    client.on('presence', ({ participants }) => setRoomPresence(participants)),
    client.on('status', ({ status, reason }) => {
      const wasConnected = state.getState().connectionStatus === 'connected';
      state.setState({ connectionStatus: status, closedReason: reason ?? null });
      if (status === 'closed' || status === 'disconnected' || (wasConnected && status === 'connecting')) setRoomPresence([]);
    }),
    client.on('room-config', ({ permission, allowMathOcr, expiresAt }) => {
      const current = state.getState();
      state.setState({ permission, allowMathOcr, expiresAt, mathServiceNotice: null });
      const active = current.activeShareByWorkspace[share.workspaceId];
      if (room.mode === 'owner' && active?.id === share.id) {
        current.setActiveShare(share.workspaceId, { ...active, permission, allowMathOcr, expiresAt });
      }
    }),
    client.on('cursor', (event) => {
      if (event.clientId === state.getState().selfClientId) return;
      lastExplicitCursorTs.set(event.clientId, event.ts);
      cursors.set(event.clientId, { ...event, receivedAt: Date.now() });
      scheduleFrame();
    }),
    client.on('stroke-live', ({ points, ...event }) => {
      const { clientId, strokeId, targetId, phase } = event;
      if (clientId === state.getState().selfClientId) return;
      const key = `${clientId}:${strokeId}`;
      const previous = strokes.get(key);
      if (previous?.details.pendingCommit && (phase === 'move' || phase === 'end')) return;
      clearStrokeExpiry(key);
      if (state.getState().committedStrokeIdsByTarget[targetId]?.has(strokeId)) {
        strokes.delete(key);
        scheduleFrame();
        return;
      }
      const ending = phase === 'end' || phase === 'cancel';
      if (ending && !previous) return;
      const now = Date.now();
      const details = { ...event, receivedAt: now, pendingCommit: phase === 'end' };
      const stroke: StrokeDraft = phase !== 'start' && previous?.targetId === targetId
        ? previous : { targetId, details, blocks: [], tail: [] };
      stroke.details = details;
      appendStrokePoints(stroke, points);
      strokes.set(key, stroke);
      const explicitTs = lastExplicitCursorTs.get(clientId);
      if (explicitTs === undefined || event.ts > explicitTs) {
        const lastPoint = points.at(-1);
        const existingCursor = cursors.get(clientId);
        if (lastPoint) {
          cursors.set(clientId, {
            type: 'cursor',
            clientId,
            nickname: event.nickname,
            color: event.color,
            ts: event.ts,
            targetId,
            x: lastPoint.x,
            y: lastPoint.y,
            tool: event.tool,
            active: !ending,
            page: existingCursor?.targetId === targetId ? existingCursor.page : undefined,
            receivedAt: now,
          });
        } else if (ending && existingCursor?.targetId === targetId) {
          cursors.set(clientId, { ...existingCursor, ts: event.ts, active: false, receivedAt: now });
        }
      }
      scheduleFrame();
      if (ending) strokeExpiryTimers.set(key, setTimeout(() => {
        strokeExpiryTimers.delete(key);
        strokes.delete(key);
        scheduleFrame();
      }, details.pendingCommit ? PENDING_COMMIT_TIMEOUT_MS : 100));
    }),
    client.on('laser', (event) => {
      if (event.clientId === state.getState().selfClientId) return;
      const now = Date.now();
      const key = `${event.clientId}:${event.trailId}`;
      lasers.delete(key);
      lasers.set(key, { ...event, receivedAt: now });
      const lastPoint = event.points.at(-1);
      const explicitTs = lastExplicitCursorTs.get(event.clientId);
      if (lastPoint && (explicitTs === undefined || event.ts > explicitTs)) {
        const existingCursor = cursors.get(event.clientId);
        cursors.set(event.clientId, {
          type: 'cursor',
          clientId: event.clientId,
          nickname: event.nickname,
          color: event.color,
          ts: event.ts,
          targetId: event.targetId,
          x: lastPoint.x,
          y: lastPoint.y,
          tool: 'laser',
          active: true,
          page: existingCursor?.targetId === event.targetId ? existingCursor.page : undefined,
          receivedAt: now,
        });
      }
      scheduleFrame();
      clearTimeout(expiryTimers.get(key));
      expiryTimers.set(key, setTimeout(() => {
        expiryTimers.delete(key);
        lasers.delete(key);
        scheduleFrame();
      }, 1800));
    }),
    client.on('op', ({ op }) => {
      // An immediate undo can supersede a put before it reaches the canvas.
      if (op.collection !== 'strokes' || op.action !== 'delete') return;
      const { targetDocumentIds } = state.getState();
      removePreviews(({ targetId, details }) => details.strokeId === op.entityId && targetDocumentIds[targetId] === op.documentId);
    }),
    client.on('viewport', receiveViewport),
    client.on('viewport_request', ({ targetClientId }) => {
      if (!targetClientId || targetClientId === state.getState().selfClientId) client.refreshViewport();
    }),
    client.on('spotlight', (event) => {
      const current = state.getState();
      if (event.clientId === current.selfClientId) return;
      if (event.viewport?.clientId === event.clientId) receiveViewport(event.viewport);
      if (current.followPaused || current.followingClientId !== event.clientId) state.setState({ spotlight: event });
    }),
    client.on('follow_state', ({ clientId, followingClientId }) => {
      const current = state.getState();
      if (clientId === current.selfClientId) {
        // A local pause/exit can be acknowledged after the user has already resumed.
        if (followingClientId) return;
        if (pendingFollowClears) pendingFollowClears--;
        else if (!current.followPaused) current.setFollowingClientId(null);
        return;
      }
      const followers = current.followers.filter((id) => id !== clientId);
      if (followingClientId && followingClientId === current.selfClientId) {
        followers.push(clientId);
        if (current.followingClientId === clientId && !current.followPaused) current.setFollowingClientId(null);
      }
      state.setState({ followers });
    }),
  ];
  const detach = () => {
    if (currentClient !== client) return;
    currentClient = undefined;
    detachCurrent = undefined;
    for (const unsubscribe of unsubscribes) unsubscribe();
    cancelFrame?.();
    clearInterval(staleCutoff);
    for (const timer of expiryTimers.values()) clearTimeout(timer);
    for (const timer of strokeExpiryTimers.values()) clearTimeout(timer);
    lastViewports.clear();
    lastExplicitCursorTs.clear();
    client.disconnect();
    state.setState(emptyRoom());
  };
  detachCurrent = detach;
  return detach;
}
