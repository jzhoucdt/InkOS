// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { finishAccountLogin, getAccountGuardState, restoreAccountSessionGuard } from '../../db/accountSessionGuard';
import { useCollabStore } from '../../store/collabStore';
import { newDocument, updateDocument, updateReadingState } from '../../store/library';
import { getIncrementalStrokeChanges, useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import type { CanvasPageFrame, MarkdownNote, SpatialLink, Stroke } from '../../types/ink';
import { mountGuestCollabRoom, mountOwnerCollabRoom, prepareGuestCollabRoom } from '../collabBridge';
import { MAX_ROOM_BUFFERED_BYTES, MAX_ROOM_PENDING_ACKS, type CollabEvents, type ShareBootstrap, type ShareSummary } from '../collabClient';
import { cacheShareToken, readShareToken } from '../collabShareLink';
import * as workspaceSync from '../workspaceSync';
import { useCloudAccessNotice } from '../cloudAccessNotice';
import { createSyncOperation, type SyncOperation } from '../syncClient';

class RoomSocket {
  static OPEN = 1;
  static socket: RoomSocket;
  readyState = 0;
  bufferedBytes = 0;
  get bufferedAmount() { return this.bufferedBytes; }
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  sent: Array<{ type: string; op?: SyncOperation }> = [];
  closeListeners = new Set<(event: { code: number }) => void>();

  constructor(readonly url: URL) { RoomSocket.socket = this; }
  send(message: string) { this.sent.push(JSON.parse(message)); }
  addEventListener(type: string, handler: (event: { code: number }) => void) {
    if (type === 'close') this.closeListeners.add(handler);
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
    for (const listener of this.closeListeners) listener({ code });
    this.closeListeners.clear();
  }
  receive(message: CollabEvents[keyof CollabEvents]) { this.onmessage?.({ data: JSON.stringify(message) }); }
  open() { this.readyState = RoomSocket.OPEN; this.onopen?.(); }
}

const personalDb = inkDb;
const workspaceId = 'shared-doc';
const targetId = `board:${workspaceId}` as const;
const personal = newDocument('board', 'Personal', workspaceId);
const shared = newDocument('board', 'Shared', workspaceId);
const unrelated = newDocument('board', 'Unrelated', 'different-doc');
const serverUrl = 'https://guest.example.test';
const token = 'shared-link-token';

const share = {
  id: 'share-test', workspaceId, permission: 'edit', allowMathOcr: false,
  hasPassword: false, expiresAt: null, activeCount: 1,
} satisfies ShareBootstrap['share'];
const welcome: CollabEvents['welcome'] = {
  ...share, type: 'welcome', clientId: 'self', nickname: 'Guest', color: '#5e6790', role: 'guest', shareId: share.id, participants: [],
};

function note(id: string, content: string, target: MarkdownNote['targetId'] = targetId): MarkdownNote {
  const now = Date.now();
  return { id, targetId: target, content, layerId: 'main', x: 0, y: 0, width: 200, height: 100,
    collapsed: false, createdAt: now, updatedAt: now };
}

function stroke(id: string, x: number, timestamp: number): Stroke {
  return {
    id, targetId, layerId: 'main', brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: .4 },
    points: [{ x, y: 10, pressure: .5, tiltX: 0, tiltY: 0, timestamp }],
    bbox: { minX: x, minY: 10, maxX: x, maxY: 10 }, cluster_id: null, dirty: false, createdAt: timestamp, updatedAt: timestamp,
  };
}

const personalNote = note('collision', 'Personal note');
const sharedNote = note('collision', 'Shared note');
const personalOp = createSyncOperation('notes', workspaceId, personalNote.id, personalNote);
const bootstrap: ShareBootstrap = {
  share, cursor: 12, workspace: shared, documents: [shared, unrelated], notes: [sharedNote],
  strokes: [], clips: [], images: [], spatialLinks: [], blobHashes: [], participants: [],
  versions: { notes: {
    collision: { timestamp: 1_000, opId: 'bootstrap-note', documentId: workspaceId },
    'deleted-note': { timestamp: 1_000, opId: 'bootstrap-delete', documentId: workspaceId },
    'pending-stale': { timestamp: 1_000, opId: 'bootstrap-pending', documentId: workspaceId },
  } },
};

let dispose: (() => void) | undefined;
afterEach(async () => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  await vi.waitFor(() => expect(inkDb).toBe(personalDb));
  await personalDb.delete();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useCollabStore.setState({ activeShareByWorkspace: {} });
  cacheShareToken(share.id, null);
  vi.unstubAllGlobals();
});

it('isolates a guest room from signed-in data and exchanges only its scoped edits', async () => {
  await personalDb.open();
  await personalDb.documents.bulkPut([personal, unrelated]);
  await personalDb.notes.put(personalNote);
  await personalDb.syncOps.put(personalOp);
  const initial = useInkStore.getInitialState();
  useInkStore.setState({ ...initial, documents: [personal, unrelated],
    openTabIds: [personal.id], activeTabId: personal.id, hydrated: true, libraryReady: true,
    workspaceSettings: { ...initial.workspaceSettings, syncEnabled: true, serverUrl: 'https://owner.example.test', authToken: 'personal-token' },
  }, true);
  await useInkStore.getState().hydrateWorkspace(workspaceId);

  vi.stubGlobal('WebSocket', RoomSocket);
  const reloadedNote = note('reloaded-note', 'Latest shared note');
  const coverBlobSha256 = 'c'.repeat(64);
  const roomBootstrap = { ...bootstrap, workspace: { ...shared, coverBlobSha256 } };
  const fetchBootstrap = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe(`${serverUrl}/api/share/${token}/bootstrap`);
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    return Response.json({ ...roomBootstrap, notes: [reloadedNote] });
  });
  vi.stubGlobal('fetch', fetchBootstrap);
  dispose = await mountGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap: roomBootstrap });
  const guestDb = inkDb;
  expect(guestDb).not.toBe(personalDb);
  expect(await guestDb.syncVersions.get('guest:notes:collision')).toMatchObject({ timestamp: 1_000, opId: 'bootstrap-note' });
  expect(await guestDb.syncVersions.get('guest:notes:deleted-note')).toMatchObject({ timestamp: 1_000, opId: 'bootstrap-delete' });
  expect(useInkStore.getState().documents.map(({ title }) => title)).toEqual(['Shared']);
  expect(await guestDb.documents.get(shared.id)).toMatchObject({ coverBlobSha256, coverDataUrl: null });
  expect(useInkStore.getState().notesByTarget[targetId]).toEqual([sharedNote]);
  expect(useInkStore.getState().hydratedWorkspaceIds).toEqual([workspaceId]);
  await useInkStore.getState().evictWorkspaceFromMemory(workspaceId);
  expect(useInkStore.getState().hydratedWorkspaceIds).toEqual([workspaceId]);
  expect(useInkStore.getState().workspaceSettings).toMatchObject({ syncEnabled: false, authToken: '' });
  const socket = RoomSocket.socket;
  expect(socket.url.pathname).toBe(`/api/share/${token}/ws`);
  expect(socket.url.searchParams.get('cursor')).toBe(String(bootstrap.cursor));
  expect(socket.url.searchParams.has('token')).toBe(false);
  const stalePendingNote = note('pending-stale', 'Pending older than bootstrap');
  await guestDb.syncOps.put(createSyncOperation('notes', workspaceId, stalePendingNote.id, stalePendingNote, 999));
  socket.open();
  socket.receive(welcome);
  await vi.waitFor(() => expect(useInkStore.getState().notesByTarget[targetId]).toEqual([reloadedNote]));
  expect(await guestDb.notes.get(stalePendingNote.id)).toBeUndefined();
  expect((await guestDb.syncOps.toArray()).some(({ entityId }) => entityId === stalePendingNote.id)).toBe(false);
  const staleExisting = note('collision', 'Old version');
  const staleDeleted = note('deleted-note', 'Resurrected deleted note');
  const barrierNote = note('version-barrier', 'Bridge queue completed');
  socket.receive({ type: 'op', clientId: 'peer', op: { ...createSyncOperation('notes', workspaceId, staleExisting.id, staleExisting, 999), cursor: 13 } });
  socket.receive({ type: 'op', clientId: 'peer', op: { ...createSyncOperation('notes', workspaceId, staleDeleted.id, staleDeleted, 999), cursor: 14 } });
  socket.receive({ type: 'op', clientId: 'peer', op: { ...createSyncOperation('notes', workspaceId, barrierNote.id, barrierNote, 2_000), cursor: 15 } });
  await vi.waitFor(async () => expect(await guestDb.syncVersions.get('guest:notes:version-barrier')).toMatchObject({ timestamp: 2_000 }));
  expect(await guestDb.syncVersions.get('guest:notes:collision')).toMatchObject({ timestamp: 1_000, opId: 'bootstrap-note' });
  expect(await guestDb.notes.get(staleExisting.id)).toBeUndefined();
  expect(await guestDb.notes.get(staleDeleted.id)).toBeUndefined();

  const local = note('guest-note', 'Guest edit');
  useInkStore.getState().addNote(local);
  await useInkStore.getState().flushPersistence();
  await vi.waitFor(() => expect(socket.sent.some(({ type, op }) => type === 'op' && op?.entityId === local.id)).toBe(true));
  const sentOps = socket.sent.flatMap(({ op }) => op ? [op] : []);
  expect(sentOps.map(({ entityId }) => entityId)).toEqual([local.id]);
  socket.receive({ type: 'op-ack', opId: sentOps[0].opId, cursor: 13 });
  await vi.waitFor(async () => expect(await guestDb.syncOps.count()).toBe(0));

  const outside = note('outside', 'Outside edit', `board:${unrelated.id}`);
  const valid = note('teammate-note', 'Teammate edit');
  socket.receive({ type: 'op', clientId: 'teammate', op: { ...createSyncOperation('notes', unrelated.id, outside.id, outside), cursor: 14 } });
  socket.receive({ type: 'op', clientId: 'teammate', op: { ...createSyncOperation('notes', workspaceId, valid.id, valid), cursor: 15 } });
  await vi.waitFor(() => expect(useInkStore.getState().notesByTarget[targetId]).toContainEqual(valid));
  expect(await guestDb.notes.get(outside.id)).toBeUndefined();
  expect(await guestDb.notes.get(valid.id)).toEqual(valid);
  updateReadingState(shared.id, { zoom: 2 });
  await updateDocument(shared.id, { coverDataUrl: 'data:image/png;base64,AA==' }, false);
  await updateDocument(shared.id, { title: 'Renamed' });
  await vi.waitFor(() => expect(socket.sent.find(({ op }) => op?.collection === 'documents')?.op?.value).toMatchObject({
    title: 'Renamed', readingState: { zoom: shared.readingState.zoom }, coverBlobSha256, coverDataUrl: null,
  }));
  expect(useInkStore.getState().documents[0].readingState.zoom).toBe(2);
  socket.receive({ type: 'room-config', permission: 'view', allowMathOcr: false, expiresAt: null });
  expect(useInkStore.getState().addNote(note('late-edit', 'Denied'))).toBe(false);
  expect(await personalDb.notes.toArray()).toEqual([personalNote]);
  expect(await personalDb.syncOps.toArray()).toEqual([personalOp]);

  dispose();
  await vi.waitFor(() => expect(inkDb).toBe(personalDb));
  expect(useCollabStore.getState().mode).toBe('idle');
  expect(useInkStore.getState().documents.map(({ title }) => title)).toEqual(['Personal', 'Unrelated']);
  expect(useInkStore.getState().hydratedWorkspaceIds).toEqual([workspaceId]);
  expect(useInkStore.getState().notesByTarget[targetId]).toEqual([personalNote]);
  expect(useInkStore.getState().workspaceSettings.authToken).toBe('personal-token');
  expect(socket.readyState).toBe(3);
});

it('retries a guest operation after the WebSocket send fails', async () => {
  await personalDb.open();
  vi.stubGlobal('WebSocket', RoomSocket);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(bootstrap)));
  dispose = await mountGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap });
  const socket = RoomSocket.socket;
  socket.open();
  socket.receive(welcome);
  await vi.waitFor(() => expect(useCollabStore.getState().connectionStatus).toBe('connected'));
  const send = vi.spyOn(socket, 'send').mockImplementationOnce(() => { throw new Error('temporary socket send failure'); });
  const local = note('retry-note', 'Retry me');
  useInkStore.getState().addNote(local);
  await useInkStore.getState().flushPersistence();
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  const guestDb = inkDb;
  await vi.waitFor(() => expect(socket.sent.some(({ type, op }) => type === 'op' && op?.entityId === local.id)).toBe(true));
  expect(socket.sent.filter(({ op }) => op?.entityId === local.id)).toHaveLength(1);
  expect(await guestDb.syncOps.count()).toBe(1);
});

it.each([15, 16])('compares the bundle cursor with the room watermark %i before replaying live edits', async (roomCursor) => {
  await personalDb.open();
  vi.stubGlobal('WebSocket', RoomSocket);
  const tail = note('bundle-tail', 'Arrived in the operation stream');
  const refreshed = note('refreshed', 'Arrived after the bundle manifest');
  const repair = vi.fn(async () => Response.json({ ...bootstrap, cursor: roomCursor, notes: [tail, refreshed] }));
  vi.stubGlobal('fetch', repair);
  const room = await prepareGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap });
  dispose = room.leave;
  await room.applyIncremental([{ ...createSyncOperation('notes', workspaceId, tail.id, tail, 2_000), cursor: 13 }]);
  await vi.waitFor(() => expect(useInkStore.getState().notesByTarget[targetId]).toContainEqual(tail));

  room.connect(15, 'bundle');
  const socket = RoomSocket.socket;
  expect(socket.url.searchParams.get('cursor')).toBe('15');
  socket.open();
  socket.receive({ ...welcome, cursor: roomCursor });
  const duplicate = note('bundle-duplicate', 'Old cursor should be skipped');
  const live = note('bundle-live', 'Live edit after the HTTP stream');
  socket.receive({ type: 'op', clientId: 'peer', op: { ...createSyncOperation('notes', workspaceId, duplicate.id, duplicate), cursor: 15 } });
  socket.receive({ type: 'op', clientId: 'peer', op: { ...createSyncOperation('notes', workspaceId, live.id, live), cursor: 17 } });

  await vi.waitFor(() => expect(useInkStore.getState().notesByTarget[targetId]).toContainEqual(live));
  expect(await inkDb.notes.get(duplicate.id)).toBeUndefined();
  expect(await inkDb.notes.get(tail.id)).toEqual(tail);
  expect(repair).not.toHaveBeenCalled();
  expect(await inkDb.notes.get(refreshed.id)).toBeUndefined();
});

it('paints accepted stroke batches and deletes without flushing unrelated edits or scanning the target', async () => {
  await personalDb.open();
  const original = stroke('original', 12, 300);
  const room = await prepareGuestCollabRoom({ serverUrl, token, nickname: 'Guest',
    bootstrap: { ...bootstrap, strokes: [original] } });
  dispose = room.leave;
  const state = useInkStore.getState();
  const before = state.strokesByTarget[targetId];
  const refresh = vi.spyOn(state, 'refreshWindowContent');
  const flush = vi.spyOn(state, 'flushPersistence');
  const scans = vi.spyOn(inkDb.strokes, 'where');
  const early = stroke('early', 20, 200);
  const last = stroke('last', 40, 400);
  const remote = (id: string, value: Stroke | undefined, cursor: number, timestamp = cursor) =>
    ({ ...createSyncOperation('strokes', workspaceId, id, value, timestamp), cursor });
  await room.applyIncremental([remote(last.id, last, 13), remote(early.id, early, 14)]);
  const added = useInkStore.getState().strokesByTarget[targetId];
  expect(added).toEqual([early, original, last]);
  expect(added[1]).toBe(before[0]);
  expect(getIncrementalStrokeChanges(before, added)).toMatchObject({ recorded: true, inserted: [early, last], removed: [] });

  const updated = stroke(last.id, 60, 400);
  await room.applyIncremental([remote(last.id, updated, 15), remote(last.id, last, 16, 12), remote(early.id, undefined, 17)]);
  const after = useInkStore.getState().strokesByTarget[targetId];
  expect(after).toEqual([original, updated]);
  expect(getIncrementalStrokeChanges(added, after)).toMatchObject({ recorded: true, inserted: [updated], removed: [early, last] });
  expect(await inkDb.strokes.bulkGet([early.id, last.id])).toEqual([undefined, updated]);
  expect(await inkDb.syncVersions.get('guest:strokes:early')).toMatchObject({ timestamp: 17, deleted: true });
  expect(await inkDb.syncOps.count()).toBe(0);
  for (const read of [refresh, flush, scans]) expect(read).not.toHaveBeenCalled();
});

it('merges a metadata patch into the existing stroke without replacing its geometry', async () => {
  await personalDb.open();
  const original = stroke('ocr-patched', 24, 300);
  const room = await prepareGuestCollabRoom({ serverUrl, token, nickname: 'Guest',
    bootstrap: { ...bootstrap, strokes: [original] } });
  dispose = room.leave;
  const current = useInkStore.getState().strokesByTarget[targetId][0];
  const operation = { ...createSyncOperation('strokes', workspaceId, original.id, {
    id: original.id, targetId, updatedAt: 350, cluster_id: 'cluster-a', dirty: false,
    transcription: { clusterId: 'cluster-a', text: 'recognized text', source: 'local-ocr', updatedAt: 350,
      bbox: original.bbox },
  }, 350), action: 'patch' as const, cursor: bootstrap.cursor + 1 };

  await room.applyIncremental([operation]);

  const live = useInkStore.getState().strokesByTarget[targetId][0];
  const stored = await inkDb.strokes.get(original.id);
  expect(live.points).toEqual(current.points);
  expect(live.brush).toEqual(current.brush);
  expect(live.cluster_id).toBe('cluster-a');
  expect(live.dirty).toBe(false);
  expect(live.transcription?.text).toBe('recognized text');
  expect(stored?.points).toEqual(current.points);
  expect(stored?.transcription?.text).toBe('recognized text');
  expect(await inkDb.ftsEntries.where('[targetId+source]').equals([targetId, 'handwriting']).toArray())
    .toMatchObject([{ text: 'recognized text', clusterId: 'cluster-a' }]);
});

it('arbitrates a pending local stroke before a stale remote delete and refreshes an unmounted page', async () => {
  await personalDb.open();
  const room = await prepareGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap });
  dispose = room.leave;
  const local = stroke('local', 12, 300);
  expect(useInkStore.getState().addStroke(local)).toBe(true);
  const refresh = vi.spyOn(useInkStore.getState(), 'refreshWindowContent');
  const other = { ...stroke('elsewhere', 13, 400), targetId: `workspace-canvas:${workspaceId}:other` as const };
  await room.applyIncremental([
    { ...createSyncOperation('strokes', workspaceId, local.id, undefined, 1), cursor: 13 },
    { ...createSyncOperation('strokes', workspaceId, other.id, other), cursor: 14 },
  ]);
  await vi.waitFor(() => expect(useInkStore.getState().strokesByTarget[other.targetId]).toEqual([other]));
  expect(refresh).toHaveBeenCalledWith([other.targetId], [], expect.any(Function), { strokesByTarget: new Set([other.targetId]) });
  expect(useInkStore.getState().strokesByTarget[targetId][0].id).toBe(local.id);
  expect(await inkDb.strokes.get(local.id)).toBeDefined();
  expect(await inkDb.syncOps.toArray()).toMatchObject([{ entityId: local.id, action: 'put' }]);
});

it('coalesces committed ink by collection and target, including the source of a move and a delete', async () => {
  await personalDb.open();
  const destination = `workspace-canvas:${workspaceId}:destination` as const;
  const untouched = `workspace-canvas:${workspaceId}:untouched` as const;
  const moving = stroke('moving', 20, 200);
  const deleted = note('deleted', 'Will be removed');
  const otherNote = note('unaffected', 'Keep reference', untouched);
  const initialBootstrap = { ...bootstrap, strokes: [moving], notes: [deleted, otherNote] };
  vi.stubGlobal('WebSocket', RoomSocket);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(initialBootstrap)));
  dispose = await mountGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap: initialBootstrap });
  const db = inkDb;
  const state = useInkStore.getState();
  const refresh = vi.spyOn(state, 'refreshWindowContent');
  const refreshAll = vi.spyOn(state, 'refreshContent');
  const documentScan = vi.spyOn(db.documents, 'toArray');
  const folderScan = vi.spyOn(db.folders, 'toArray');
  const clipReads = vi.spyOn(db.clips, 'where');
  const imageReads = vi.spyOn(db.images, 'where');
  const untouchedNotes = state.notesByTarget[untouched];
  const socket = RoomSocket.socket;
  const moved = { ...moving, targetId: destination, updatedAt: 300 };
  const added = { ...stroke('added', 80, 310), targetId: destination };
  const operations = [
    createSyncOperation('strokes', workspaceId, moving.id, moved, 300),
    createSyncOperation('strokes', workspaceId, added.id, added, 310),
    createSyncOperation('notes', workspaceId, deleted.id, undefined, 320),
  ];
  for (const [index, op] of operations.entries()) socket.receive({ type: 'op', clientId: 'peer', op: { ...op, cursor: 13 + index } });

  await vi.waitFor(() => expect(useInkStore.getState().notesByTarget[targetId]).toEqual([]));
  expect(useInkStore.getState().strokesByTarget[targetId]).toEqual([]);
  expect(useInkStore.getState().strokesByTarget[destination]).toEqual([moved, added]);
  expect(useInkStore.getState().notesByTarget[untouched]).toBe(untouchedNotes);
  expect(refresh).toHaveBeenCalledExactlyOnceWith([targetId, destination], [], expect.any(Function), {
    strokesByTarget: new Set([targetId, destination]), notesByTarget: new Set([targetId]),
  });
  for (const read of [refreshAll, documentScan, folderScan, clipReads, imageReads]) expect(read).not.toHaveBeenCalled();
});

it('uses indexed legacy children and explicit references, and validates both link endpoints', async () => {
  await personalDb.open();
  const child = { ...newDocument('board', 'Legacy child', 'legacy-child'), parentWorkspaceId: workspaceId };
  const reference = newDocument('pdf', 'Referenced document', 'referenced-doc');
  const config = resolveStudyWorkspace(shared, [shared]);
  const root = { ...shared, workspace: { ...config, resources: [...config.resources,
    { id: 'reference', docId: reference.id, kind: 'pdf' as const, label: reference.title, createdAt: 1 },
  ] } };
  await personalDb.documents.bulkPut([root, child, reference, unrelated]);
  const childNote = note('legacy-note', 'Legacy child note', `board:${child.id}`);
  const referenceNote = note('reference-note', 'Referenced note', `pdf-page:${reference.id}:1`);
  const outgoing = createSyncOperation('notes', child.id, childNote.id, childNote);
  await personalDb.syncOps.put(outgoing);
  const scan = vi.spyOn(personalDb.documents, 'toArray');
  const socket = connectOwner();
  await vi.waitFor(() => expect(socket.sent).toContainEqual({ type: 'op', op: outgoing }));

  const anchor = { kind: 'canvas-selection' as const, bbox: { minX: 0, minY: 0, maxX: 50, maxY: 50 } };
  const link: SpatialLink = { id: 'valid-link', workspaceId, kind: 'link', createdAt: 12,
    from: { ...anchor, docId: child.id, targetId: childNote.targetId },
    to: { ...anchor, docId: reference.id, targetId: referenceNote.targetId },
  };
  const forged = { ...link, id: 'forged-link', to: { ...link.to, targetId: `board:${unrelated.id}` as const } };
  const incoming = [createSyncOperation('spatialLinks', workspaceId, forged.id, forged),
    createSyncOperation('spatialLinks', workspaceId, link.id, link),
    createSyncOperation('notes', reference.id, referenceNote.id, referenceNote)];
  for (const [index, op] of incoming.entries()) socket.receive({ type: 'op', clientId: 'peer', op: { ...op, cursor: 13 + index } });
  await vi.waitFor(async () => expect(await personalDb.notes.get(referenceNote.id)).toEqual(referenceNote));
  expect(await personalDb.spatialLinks.get(link.id)).toEqual(link);
  expect(await personalDb.spatialLinks.get(forged.id)).toBeUndefined();
  expect(scan).not.toHaveBeenCalled();
});

it('resumes the persistent queue after an ACK and reconnects in order', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  const operations = Array.from({ length: MAX_ROOM_PENDING_ACKS + 2 }, (_, index) => {
    const value = note(`queued-${index}`, `Queued edit ${index}`);
    return createSyncOperation('notes', workspaceId, value.id, value, index + 1);
  });
  await personalDb.syncOps.bulkPut(operations);
  const socket = connectOwner();
  const sentIds = (room: RoomSocket) => room.sent.flatMap(({ op }) => op ? [op.opId] : []);
  const ids = operations.map(({ opId }) => opId);
  await vi.waitFor(() => expect(sentIds(socket)).toEqual(ids.slice(0, MAX_ROOM_PENDING_ACKS)));
  socket.receive({ type: 'op-ack', opId: ids[0], cursor: 1 });
  await vi.waitFor(() => expect(sentIds(socket)).toEqual(ids.slice(0, MAX_ROOM_PENDING_ACKS + 1)));
  expect(await personalDb.syncOps.count()).toBe(ids.length);

  socket.close(1006);
  await vi.waitFor(() => expect(RoomSocket.socket).not.toBe(socket), { timeout: 2000 });
  const reconnected = RoomSocket.socket;
  reconnected.open();
  reconnected.receive({ ...welcome, role: 'owner' });
  await vi.waitFor(() => expect(sentIds(reconnected)).toEqual(ids.slice(1, MAX_ROOM_PENDING_ACKS + 1)));
  reconnected.receive({ type: 'op-ack', opId: ids[1], cursor: 2 });
  await vi.waitFor(() => expect(sentIds(reconnected)).toEqual(ids.slice(1)));
});

it('sends queued edits after the socket drains without waiting for an ACK or a new edit', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  const value = note('waiting-for-buffer', 'Queued while the socket was full');
  const operation = createSyncOperation('notes', workspaceId, value.id, value);
  await personalDb.syncOps.put(operation);
  const socket = connectOwner(MAX_ROOM_BUFFERED_BYTES);
  const bufferReads = vi.spyOn(socket, 'bufferedAmount', 'get');
  await vi.waitFor(() => expect(bufferReads).toHaveBeenCalled());
  expect(socket.sent.filter(({ type }) => type === 'op')).toEqual([]);
  bufferReads.mockRestore();
  socket.bufferedBytes = 0;
  await vi.waitFor(() => expect(socket.sent).toContainEqual({ type: 'op', op: operation }));
  expect(await personalDb.syncOps.get(operation.opId)).toEqual(operation);
});

it('keeps an oversized owner operation in the cloud queue and sends the next fitting operation', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  const large = note('large-owner', '字'.repeat(25_000));
  const small = note('small-owner', 'Fits the room frame');
  const largeOp = createSyncOperation('notes', workspaceId, large.id, large);
  const smallOp = createSyncOperation('notes', workspaceId, small.id, small);
  await personalDb.syncOps.bulkPut([largeOp, smallOp]);
  const socket = connectOwner();
  await vi.waitFor(() => expect(socket.sent.filter(({ type }) => type === 'op')).toEqual([{ type: 'op', op: smallOp }]));
  expect(await personalDb.syncOps.get(largeOp.opId)).toEqual(largeOp);
});

it('keeps an irreducible guest stroke queued while sending a long stroke and clearing only its ACK', async () => {
  await personalDb.open();
  vi.stubGlobal('WebSocket', RoomSocket);
  const room = await prepareGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap });
  dispose = room.leave;
  room.connect(bootstrap.cursor, 'bootstrap');
  const socket = RoomSocket.socket;
  socket.open();
  socket.receive({ ...welcome, cursor: bootstrap.cursor });
  const large = { ...stroke('large', 20, 1), label: '笔'.repeat(25_000) };
  const long = stroke('long', 30, 2);
  long.points = Array.from({ length: 12_000 }, (_, i) => ({ ...long.points[0], x: i / 10, timestamp: i }));
  const ops = [large, long].map((value) => createSyncOperation('strokes', workspaceId, value.id, value));
  await inkDb.strokes.bulkPut([large, long]);
  await inkDb.syncOps.bulkPut(ops);
  await vi.waitFor(() => expect(socket.sent.flatMap(({ op }) => op ? [op.entityId] : [])).toEqual([long.id]));
  expect(useCollabStore.getState().operationNotice).toContain('待同步');
  socket.receive({ type: 'op-ack', opId: ops[1].opId, cursor: 13 });
  await vi.waitFor(async () => expect(await inkDb.syncOps.toCollection().primaryKeys()).toEqual([ops[0].opId]));
  expect((await inkDb.strokes.get(long.id))?.points).toHaveLength(12_000);
  expect(await inkDb.strokes.get(large.id)).toEqual(large);
});

it('rolls back an oversized guest edit and resumes with the remaining persisted edits', async () => {
  await personalDb.open();
  vi.stubGlobal('WebSocket', RoomSocket);
  const fetchBootstrap = vi.fn(async () => Response.json(bootstrap));
  vi.stubGlobal('fetch', fetchBootstrap);
  dispose = await mountGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap });
  const db = inkDb;
  const large = note('large-guest', '字'.repeat(25_000));
  const small = note('small-guest', 'Fits the room frame');
  const largeOp = createSyncOperation('notes', workspaceId, large.id, large);
  const smallOp = createSyncOperation('notes', workspaceId, small.id, small);
  await db.syncOps.bulkPut([largeOp, smallOp]);
  const socket = RoomSocket.socket;
  socket.open();
  socket.receive(welcome);
  await vi.waitFor(() => expect(socket.sent.filter(({ type }) => type === 'op')).toEqual([{ type: 'op', op: smallOp }]));
  expect(fetchBootstrap).toHaveBeenCalledTimes(2);
  expect(await db.notes.get(large.id)).toBeUndefined();
  expect(await db.syncOps.get(largeOp.opId)).toBeUndefined();
  expect(await db.notes.get(small.id)).toEqual(small);
  expect(useCollabStore.getState().operationNotice).toContain('超出');
});

it('rejects a late lower-version A operation after bootstrapping A@200 and B@210', async () => {
  await personalDb.open();
  const strokeA = stroke('A', 20, 200);
  const strokeB = stroke('B', 80, 210);
  const strokeBootstrap: ShareBootstrap = {
    ...bootstrap, cursor: 250, strokes: [strokeA, strokeB], notes: [],
    versions: { strokes: {
      A: { timestamp: 200, opId: 'A@200', documentId: workspaceId },
      B: { timestamp: 210, opId: 'B@210', documentId: workspaceId },
    } },
  };
  vi.stubGlobal('WebSocket', RoomSocket);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(strokeBootstrap)));
  dispose = await mountGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap: strokeBootstrap });
  const socket = RoomSocket.socket;
  socket.open();
  socket.receive(welcome);
  await vi.waitFor(() => expect(useInkStore.getState().strokesByTarget[targetId]?.map(({ id }) => id).sort()).toEqual(['A', 'B']));

  const staleA = stroke('A', 80, 100);
  socket.receive({ type: 'op', clientId: 'writable-peer', op: {
    ...createSyncOperation('strokes', workspaceId, 'A', staleA, 100), cursor: 300,
  } });
  socket.receive({ type: 'op', clientId: 'writable-peer', op: {
    ...createSyncOperation('documents', workspaceId, workspaceId, { ...shared, title: 'Cursor advanced' }, 310), cursor: 301,
  } });
  await vi.waitFor(async () => expect(await inkDb.documents.get(workspaceId)).toMatchObject({ title: 'Cursor advanced' }));
  expect(await inkDb.syncVersions.get('guest:strokes:A')).toMatchObject({ timestamp: 200, opId: 'A@200' });
  expect((await inkDb.strokes.toArray()).map(({ id, points }) => ({ id, x: points[0]?.x })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
    { id: 'A', x: 20 }, { id: 'B', x: 80 },
  ]);
  expect(useInkStore.getState().strokesByTarget[targetId]?.map(({ id }) => id).sort()).toEqual(['A', 'B']);
});

it('refreshes a shared page frame on newer edits and retains the deletion version', async () => {
  const frame: CanvasPageFrame = {
    id: 'shared-page', targetId, docId: 'source-pdf', page: 2, x: 12, y: 24, w: 160, h: 240, z: 4, createdAt: 2,
  };
  const pageBootstrap: ShareBootstrap = {
    ...bootstrap, pageFrames: [frame],
    versions: { ...bootstrap.versions, pageFrames: { [frame.id]: { timestamp: 200, opId: 'frame-put' } } },
  };
  vi.stubGlobal('WebSocket', RoomSocket);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(pageBootstrap)));
  dispose = await mountGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap: pageBootstrap });
  const socket = RoomSocket.socket;
  socket.open();
  socket.receive(welcome);
  await vi.waitFor(() => expect(useInkStore.getState().pageFramesByTarget[targetId]).toEqual([frame]));

  const updated = { ...frame, x: 120 };
  const put = createSyncOperation('pageFrames', workspaceId, frame.id, updated, 210);
  socket.receive({ type: 'op', clientId: 'peer', op: { ...put, value: { ...updated, imageDataUrl: 'discard-me' }, cursor: 13 } });
  await vi.waitFor(() => expect(useInkStore.getState().pageFramesByTarget[targetId]).toEqual([updated]));
  expect(await inkDb.pageFrames.get(frame.id)).toEqual(updated);

  const remove = createSyncOperation('pageFrames', workspaceId, frame.id, undefined, 220);
  socket.receive({ type: 'op', clientId: 'peer', op: { ...remove, cursor: 14 } });
  await vi.waitFor(() => expect(useInkStore.getState().pageFramesByTarget[targetId] ?? []).toEqual([]));
  expect(await inkDb.pageFrames.get(frame.id)).toBeUndefined();
  expect(await inkDb.syncVersions.get(`guest:pageFrames:${frame.id}`)).toMatchObject({ timestamp: 220, opId: remove.opId });
});

it('connects an owner by share ID, keeps the cloud queue and rejoins after token rotation', async () => {
  await personalDb.open();
  await personalDb.documents.bulkPut([shared, unrelated]);
  const initial = useInkStore.getInitialState();
  useInkStore.setState({ ...initial, documents: [shared, unrelated], openTabIds: [shared.id], activeTabId: shared.id,
    hydrated: true, libraryReady: true }, true);
  await useInkStore.getState().hydrateWorkspace(workspaceId);
  const summary: ShareSummary = { ...share, createdAt: 1, updatedAt: 2, revoked: false, participants: [] };
  useCollabStore.getState().setActiveShare(workspaceId, summary);
  const owner = { serverUrl, authToken: 'owner-token' };
  vi.stubGlobal('WebSocket', RoomSocket);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    expect(url).toBe(`${serverUrl}/api/shares?workspaceId=${workspaceId}`);
    return Response.json({ share: summary, shares: [summary] });
  }));
  cacheShareToken(share.id, 'old-public-token');
  dispose = mountOwnerCollabRoom(owner, summary, 'Owner');
  const socket = RoomSocket.socket;
  expect(socket.url.pathname).toBe(`/api/shares/${share.id}/ws`);
  expect(socket.url.searchParams.get('token')).toBe(owner.authToken);
  socket.open();
  socket.receive({ ...welcome, role: 'owner' });

  const local = note('owner-note', 'Owner edit');
  const outside = note('unshared-note', 'Unshared', `board:${unrelated.id}`);
  useInkStore.getState().addNote(local);
  useInkStore.getState().addNote(outside);
  await useInkStore.getState().flushPersistence();
  await vi.waitFor(() => expect(socket.sent.flatMap(({ op }) => op?.entityId ?? [])).toEqual([local.id]));
  const sent = socket.sent.find(({ op }) => op?.entityId === local.id)?.op;
  socket.receive({ type: 'op-ack', opId: sent!.opId, cursor: 1 });
  const remote = note('remote-note', 'Updated by guest');
  socket.receive({ type: 'op', clientId: 'guest', op: { ...createSyncOperation('notes', workspaceId, remote.id, remote), cursor: 2 } });
  await vi.waitFor(() => expect(useInkStore.getState().notesByTarget[targetId]).toContainEqual(remote));
  expect(await personalDb.notes.get(remote.id)).toEqual(remote);
  expect(await personalDb.syncOps.count()).toBe(2);

  socket.receive({ type: 'room-closed', reason: 'rotated' });
  expect(readShareToken(share.id)).toBeNull();
  await vi.waitFor(() => expect(RoomSocket.socket).not.toBe(socket));
  expect(RoomSocket.socket.url.pathname).toBe(`/api/shares/${share.id}/ws`);
  expect(socket.readyState).toBe(3);
});

function connectOwner(bufferedBytes = 0) {
  const summary: ShareSummary = { ...share, createdAt: 1, updatedAt: 2, revoked: false, participants: [] };
  vi.stubGlobal('WebSocket', RoomSocket);
  dispose = mountOwnerCollabRoom({ serverUrl, authToken: 'owner-token' }, summary, 'Owner');
  const socket = RoomSocket.socket;
  socket.bufferedBytes = bufferedBytes;
  socket.open();
  socket.receive({ ...welcome, role: 'owner' });
  return socket;
}

it.each([4401, 4403, 4402, 4426])('handles signed-in owner room close code %i safely', async (code) => {
  await personalDb.open();
  const accountId = 'room-owner';
  const document = { ...shared, ownerAccountId: accountId };
  await personalDb.documents.put(document);
  await personalDb.notes.put(personalNote);
  const initial = useInkStore.getInitialState();
  useInkStore.setState({ ...initial, documents: [document], activeTabId: document.id, hydrated: true, libraryReady: true,
    workspaceSettings: { ...initial.workspaceSettings, serverUrl, accountId, authToken: 'owner-token' } }, true);
  try {
    const socket = connectOwner();
    await Promise.resolve();
    socket.close(code);
    if (code === 4401) {
      expect(getAccountGuardState()).toBe('revoked');
      expect(useInkStore.getState().activeTabId).toBeNull();
      await restoreAccountSessionGuard();
      expect(await personalDb.documents.count()).toBe(0);
      expect(await personalDb.notes.count()).toBe(0);
    } else {
      expect(getAccountGuardState()).not.toBe('revoked');
      expect(await personalDb.documents.count()).toBe(1);
      expect(await personalDb.notes.count()).toBe(1);
      expect(useCloudAccessNotice.getState().notice?.status).toBe(({ 4402: 4402, 4403: 4403, 4426: 4426 } as const)[code as 4402 | 4403 | 4426]);
      useCloudAccessNotice.getState().dismiss();
    }
  } finally {
    finishAccountLogin();
    localStorage.removeItem('inkos:session-guard:event');
  }
});

it('counts distinct accepted MCP edits across room messages and carries attribution onto strokes', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  useInkStore.setState({ hydrated: true, documents: [shared], activeTabId: workspaceId, hydratedWorkspaceIds: [workspaceId] });
  const socket = connectOwner();
  const send = (id: string, cursor: number, batchId: string, via: 'mcp' | 'gui' = 'mcp', timestamp = cursor) => {
    const op = createSyncOperation('strokes', workspaceId, id, stroke(id, 10, timestamp), timestamp);
    socket.receive({ type: 'op', clientId: 'peer', op: { ...op, cursor, batchId, via, authorUserId: 'artist', baseVersion: 1 } });
  };
  send('human', 1, 'manual', 'gui');
  send('unnamed', 2, '   ');
  send('first', 3, 'batch-a');
  await vi.waitFor(() => expect(useInkStore.getState().recentAiBatch).toEqual({
    batchId: 'batch-a', documentId: workspaceId, count: 1, timestamp: 3,
  }));
  expect(await personalDb.strokes.get('first')).toMatchObject({ authorUserId: 'artist', via: 'mcp', batchId: 'batch-a' });

  send('first', 4, 'batch-a');
  send('second', 5, 'batch-a');
  send('third', 6, 'batch-a');
  send('first', 7, 'stale', 'mcp', 1);
  send('human', 8, 'manual', 'gui');
  send('unnamed', 9, '');
  await vi.waitFor(async () => expect((await personalDb.strokes.get('unnamed'))?.updatedAt).toBe(9));
  expect(useInkStore.getState().recentAiBatch).toMatchObject({ batchId: 'batch-a', count: 3, timestamp: 6 });
  send('fourth', 10, 'batch-b');
  await vi.waitFor(() => expect(useInkStore.getState().recentAiBatch).toMatchObject({ batchId: 'batch-b', count: 1 }));
  send('fifth', 11, 'batch-a');
  await vi.waitFor(() => expect(useInkStore.getState().recentAiBatch).toMatchObject({ batchId: 'batch-a', count: 4 }));
});

it('caps a bloated owner queue before scanning pending rows and records an overflow boundary', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  await personalDb.kv.put({ key: 'workspace-sync:endpoint', value: { cursor: 12 } });
  await personalDb.syncOps.bulkPut(Array.from({ length: 10_001 }, (_, index) => ({
    ...personalOp, opId: `duplicate-${index}`,
  })));
  const clear = vi.spyOn(personalDb.syncOps, 'clear');
  connectOwner();

  await vi.waitFor(async () => expect(await personalDb.syncOps.count()).toBe(1), { timeout: 2000 });
  // v0.2.10：队列不再被整体清空，只保留同实体最新一条，并标记补收边界。
  expect(clear).not.toHaveBeenCalled();
  expect(await personalDb.syncOps.count()).toBe(1);
  const record = await personalDb.kv.get('workspace-sync:endpoint');
  expect(record?.value).toMatchObject({
    cursor: 12, seeded: false, needsReplay: true, overflowCount: 10_000,
  });
});

it('persists and sends consecutive owner strokes in order before either debounce can expire', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  useInkStore.setState({ hydrated: true, documents: [shared], activeTabId: workspaceId, hydratedWorkspaceIds: [workspaceId] });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const socket = connectOwner();
  const started = Date.now();
  const sent = () => socket.sent.flatMap(({ op }) => op ? [op] : []);
  for (const id of ['first', 'second', 'third']) {
    expect(useInkStore.getState().addStroke(stroke(id, 42, Date.now()))).toBe(true);
    await vi.waitFor(() => expect(sent().at(-1)?.entityId).toBe(id), { interval: 1 });
    expect(await personalDb.strokes.get(id)).toBeDefined();
    expect(await personalDb.syncOps.get(sent().at(-1)!.opId)).toMatchObject({ entityId: id, action: 'put' });
  }
  useInkStore.getState().undo(targetId);
  await vi.waitFor(() => expect(sent().at(-1)?.action).toBe('delete'), { interval: 1 });
  expect(Date.now() - started).toBeLessThan(80);
  expect(sent().map(({ entityId }) => entityId)).toEqual(['first', 'second', 'third', 'third']);
  expect(await personalDb.strokes.get('third')).toBeUndefined();
  expect(await personalDb.syncOps.count()).toBe(3);
});

it('retains the 80ms persistence debounce outside a connected room', async () => {
  await personalDb.open();
  useInkStore.setState({ hydrated: true, documents: [shared], activeTabId: workspaceId });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  useInkStore.getState().addStroke(stroke('offline', 12, 100));
  await vi.advanceTimersByTimeAsync(79);
  expect(await personalDb.syncOps.count()).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(async () => expect(await personalDb.syncOps.count()).toBe(1));
});

it('debounces same-count owner queue updates and cancels a queued scan on detach', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  const first = note('debounced-note', 'First edit');
  const latest = { ...first, content: 'Latest edit', updatedAt: first.updatedAt + 1 };
  const firstOp = createSyncOperation('notes', workspaceId, first.id, first, first.updatedAt);
  const latestOp = createSyncOperation('notes', workspaceId, latest.id, latest, latest.updatedAt);
  await personalDb.notes.put(first);
  await personalDb.syncOps.put(firstOp);

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const scheduledPumps = () => timer.mock.calls.filter(([, duration]) => duration === 150).length;
  const readDocuments = vi.spyOn(personalDb.documents, 'get');
  const socket = connectOwner();
  await vi.waitFor(() => expect(scheduledPumps()).toBeGreaterThanOrEqual(2), { interval: 1 });
  await vi.advanceTimersByTimeAsync(100);
  const initialDocumentReads = readDocuments.mock.calls.length;
  const initialPumps = scheduledPumps();
  await personalDb.transaction('rw', [personalDb.notes, personalDb.syncOps], async () => {
    await personalDb.notes.put(latest);
    await personalDb.syncOps.delete(firstOp.opId);
    await personalDb.syncOps.put(latestOp);
  });
  await vi.waitFor(() => expect(scheduledPumps()).toBe(initialPumps + 1), { interval: 1 });
  await vi.advanceTimersByTimeAsync(50);
  expect(readDocuments).toHaveBeenCalledTimes(initialDocumentReads);
  await vi.advanceTimersByTimeAsync(100);
  await vi.waitFor(() => expect(socket.sent.flatMap(({ op }) => op ? [op] : [])).toEqual([latestOp]), { interval: 1 });
  expect(readDocuments).toHaveBeenCalledTimes(initialDocumentReads + 1);

  await personalDb.syncOps.put(firstOp);
  await vi.waitFor(() => expect(scheduledPumps()).toBe(initialPumps + 2), { interval: 1 });
  dispose?.();
  dispose = undefined;
  await vi.advanceTimersByTimeAsync(150);
  expect(readDocuments).toHaveBeenCalledTimes(initialDocumentReads + 1);
});

it('keeps owner document operations pending during sync catch-up and sends them afterward', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  const config = { serverUrl, authToken: 'owner-token' };
  const scope = await workspaceSync.ownerRoomVersionScope(config);
  await personalDb.kv.put({ key: `workspace-sync:${scope}`, value: {
    cursor: 100, metadataBootstrapped: true, metadataReconcileVersion: workspaceSync.METADATA_RECONCILE_VERSION,
    dirtySnapshots: {}, snapshotDates: {},
  } });
  const offlineNote = note('offline-note', 'Queued before sync');
  await personalDb.syncOps.put(createSyncOperation('notes', workspaceId, offlineNote.id, offlineNote));
  let startDelta!: () => void;
  let releasePull!: () => void;
  const deltaStarted = new Promise<void>((resolve) => { startDelta = resolve; });
  const deltaRelease = new Promise<void>((resolve) => { releasePull = resolve; });
  let pushed = false;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    if (pathname === '/api/shares') {
      const summary = { ...share, createdAt: 1, updatedAt: 2, revoked: false, participants: [] };
      return Response.json({ share: summary, shares: [summary] });
    }
    if (pathname === '/api/sync/cursor-window') return Response.json({ headCursor: 100, oldestRetainedCursor: 1 });
    if (pathname === '/api/snapshots') return Response.json({ snapshots: [] });
    expect(pathname).toBe('/api/sync/ops');
    if (init?.method === 'POST') {
      pushed = true;
      return Response.json({ cursors: [101] });
    }
    if (pushed) {
      startDelta();
      await deltaRelease;
    }
    return Response.json({ operations: [], cursor: pushed ? 101 : 100, hasMore: false, sessionState: null });
  }));
  const syncing = workspaceSync.syncWorkspace(config);
  await Promise.race([deltaStarted, syncing]);
  const socket = connectOwner();
  const updated = { ...shared, title: 'Updated title', updatedAt: shared.updatedAt + 1 };
  const pending = createSyncOperation('documents', workspaceId, workspaceId, updated, updated.updatedAt);
  const liveNote = note('live-note', 'Queued during sync');
  const liveOp = createSyncOperation('notes', workspaceId, liveNote.id, liveNote);
  try {
    await personalDb.syncOps.bulkPut([pending, liveOp]);
    await vi.waitFor(() => expect(socket.sent.map(({ op }) => op?.opId)).toContain(liveOp.opId));
    expect(socket.sent.filter(({ op }) => op?.collection === 'documents')).toEqual([]);
    expect(await personalDb.syncOps.get(pending.opId)).toEqual(pending);
  } finally {
    releasePull();
    await syncing;
  }
  await vi.waitFor(() => expect(socket.sent.map(({ op }) => op?.opId)).toContain(pending.opId));
});

it('does not resend remaining owner operations after a batch delete', async () => {
  await personalDb.open();
  await personalDb.documents.put(shared);
  const pending = ['batch-a', 'batch-b', 'batch-c'].map((id) => note(id, id));
  const pendingOps = pending.map((value) => createSyncOperation('notes', workspaceId, value.id, value));
  await personalDb.notes.bulkPut(pending);
  await personalDb.syncOps.bulkPut(pendingOps);
  const socket = connectOwner();

  await vi.waitFor(() => expect(socket.sent.flatMap(({ op }) => op ? [op.opId] : [])).toEqual(pendingOps.map(({ opId }) => opId)));
  await personalDb.syncOps.bulkDelete([pendingOps[0].opId]);
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(socket.sent.flatMap(({ op }) => op ? [op.opId] : [])).toEqual(pendingOps.map(({ opId }) => opId));

  const added = note('batch-new', 'New operation');
  const addedOp = createSyncOperation('notes', workspaceId, added.id, added);
  await personalDb.notes.put(added);
  await personalDb.syncOps.put(addedOp);
  await vi.waitFor(() => expect(socket.sent.flatMap(({ op }) => op ? [op.opId] : [])).toEqual([...pendingOps.map(({ opId }) => opId), addedOp.opId]));
});

it.each(['bundle', 'bootstrap'] as const)('continues a hydrated %s join without another bootstrap and reloads on reconnect', async (source) => {
  await personalDb.open();
  vi.stubGlobal('WebSocket', RoomSocket);
  const fetchBootstrap = vi.fn(async () => Response.json(bootstrap));
  vi.stubGlobal('fetch', fetchBootstrap);
  const room = await prepareGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap });
  dispose = room.leave;
  room.connect(bootstrap.cursor, source);
  const socket = RoomSocket.socket;
  socket.open();
  socket.receive({ ...welcome, cursor: bootstrap.cursor + 2 });
  const barrier = note('join-barrier', 'Incremental join');
  socket.receive({ type: 'op', clientId: 'peer', op: { ...createSyncOperation('notes', workspaceId, barrier.id, barrier), cursor: 15 } });
  await vi.waitFor(async () => expect(await inkDb.notes.get(barrier.id)).toEqual(barrier));
  expect(fetchBootstrap).not.toHaveBeenCalled();
  socket.close(1006);
  await vi.waitFor(() => expect(RoomSocket.socket).not.toBe(socket), { timeout: 5000 });
  RoomSocket.socket.open();
  RoomSocket.socket.receive({ ...welcome, cursor: 20 });
  await vi.waitFor(() => expect(fetchBootstrap).toHaveBeenCalledOnce());
});

it.each([402, 403, 426])('stops guest bootstrap reloads for HTTP %i without reconnect retries', async (status) => {
  await personalDb.open();
  vi.stubGlobal('WebSocket', RoomSocket);
  const fetchBootstrap = vi.fn(async () => Response.json({ detail: { code: 'CLOUD_ACCESS_REQUIRED', detail: 'Access paused' } }, { status }));
  vi.stubGlobal('fetch', fetchBootstrap);
  const room = await prepareGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap });
  dispose = room.leave;
  room.connect(bootstrap.cursor, 'bundle');
  const client = RoomSocket.socket;
  client.open();
  client.receive({ ...welcome, cursor: bootstrap.cursor + 1, catchUpTruncated: true });
  await vi.waitFor(() => expect(fetchBootstrap).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(useCollabStore.getState().connectionStatus).toBe('closed'));
  expect(useCloudAccessNotice.getState().notice?.status).toBe(status);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(fetchBootstrap).toHaveBeenCalledOnce();
  expect(RoomSocket.socket).toBe(client);
  useCloudAccessNotice.getState().dismiss();
});

it('reloads a truncated catch-up and writes bootstrap versions in one batch', async () => {
  await personalDb.open();
  vi.stubGlobal('WebSocket', RoomSocket);
  const fetchBootstrap = vi.fn(async () => Response.json(bootstrap));
  vi.stubGlobal('fetch', fetchBootstrap);
  const room = await prepareGuestCollabRoom({ serverUrl, token, nickname: 'Guest', bootstrap });
  dispose = room.leave;
  const bulkPut = vi.spyOn(inkDb.syncVersions, 'bulkPut');
  const get = vi.spyOn(inkDb.syncVersions, 'get');
  room.connect(bootstrap.cursor, 'bundle');
  RoomSocket.socket.open();
  RoomSocket.socket.receive({ ...welcome, cursor: 14, catchUpTruncated: true });
  await vi.waitFor(() => expect(bulkPut).toHaveBeenCalledOnce());
  expect(fetchBootstrap).toHaveBeenCalledOnce();
  expect(get).not.toHaveBeenCalled();
  expect(bulkPut.mock.calls[0][0]).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'guest:notes:collision', deleted: false, documentId: workspaceId }),
    expect.objectContaining({ key: 'guest:notes:deleted-note', deleted: true, documentId: workspaceId }),
  ]));
});

it('retries owner operations after transient preparation failure when the queue changes', async () => {
  await personalDb.open();
  const legacy = { ...shared };
  Reflect.deleteProperty(legacy, 'trashedAt');
  await personalDb.documents.put(legacy);
  const first = note('retry-prepare', 'First');
  const operation = createSyncOperation('notes', workspaceId, first.id, first);
  await personalDb.notes.put(first);
  await personalDb.syncOps.put(operation);
  const prepare = vi.spyOn(workspaceSync, 'prepareOwnerRoomOperation').mockRejectedValueOnce(new Error('transient'));
  const socket = connectOwner();
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
  expect(socket.sent.flatMap(({ op }) => op ? [op] : [])).toEqual([]);
  // An unrelated queue mutation must wake an unsent operation.
  const outside = createSyncOperation('notes', unrelated.id, 'outside-retry', note('outside-retry', 'Other', `board:${unrelated.id}`));
  await personalDb.syncOps.put(outside);
  await vi.waitFor(() => expect(socket.sent.flatMap(({ op }) => op ? [op] : [])).toEqual([operation]));
});
