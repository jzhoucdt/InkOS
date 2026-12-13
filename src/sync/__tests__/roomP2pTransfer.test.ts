import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { InkOSDB } from '../../db/inkDb';
import { useCollabStore } from '../../store/collabStore';
import { useTransferStore } from '../../store/transferStore';
import { CollabRoomClient, type CollabEvents, type RoomP2PSignalPayload } from '../collabClient';
import { P2P_CHUNK_SIZE, P2P_HANDSHAKE_TIMEOUT_MS } from '../p2pTransfer';
import { openPdfSourceWithWaterfall, type PdfBlobSource } from '../pdfBlobSource';
import { bindRoomP2PTransfer, confirmRoomBlobHashes, fetchBlobFromRoom, getRoomBlobCache } from '../roomP2pTransfer';

const workspaceId = 'shared-workspace';
const documentId = 'shared-document';
const serverUrl = 'https://sync.example.test';
const shareToken = 'share-link';
const unrelatedHash = 'b'.repeat(64);
const bytes = new Uint8Array(P2P_CHUNK_SIZE + 17).fill(22);
const blob = new Blob([bytes], { type: 'application/pdf' });
const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');

interface Outgoing {
  type: string;
  blobHash?: string;
  requestId?: string;
  transferId?: string;
  toPeerId?: string;
  blobHashes?: string[];
}

class RoomSocket {
  static OPEN = 1;
  static current: RoomSocket;
  readyState = RoomSocket.OPEN;
  onmessage?: (event: { data: string }) => void;
  readonly sent: Outgoing[] = [];
  peerIds: string[] | undefined = [];
  onOffer?: (message: Outgoing) => void;

  constructor() { RoomSocket.current = this; }

  send(json: string) {
    const message = JSON.parse(json) as Outgoing;
    this.sent.push(message);
    if (message.type === 'p2p_want' && this.peerIds) {
      this.receive({ type: 'p2p_peers', blobHash: message.blobHash!, requestId: message.requestId, peerIds: this.peerIds });
    }
    if (message.type === 'p2p_offer') this.onOffer?.(message);
  }

  receive(message: CollabEvents[keyof CollabEvents]) { this.onmessage?.({ data: JSON.stringify(message) }); }
  close() { this.readyState = 3; }
}

class DataChannel extends EventTarget {
  readonly label = 'inkos-blob';
  binaryType = 'arraybuffer';
  readyState: RTCDataChannelState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly sent: Array<string | ArrayBuffer> = [];

  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  receive(data: string | ArrayBuffer) { this.dispatchEvent(new MessageEvent('message', { data })); }
  send(data: string | ArrayBuffer) { this.sent.push(data); }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

class PeerConnection {
  static instances: PeerConnection[] = [];
  readonly channel = new DataChannel();
  readonly createDataChannel = vi.fn(() => this.channel);
  readonly createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'test-offer' }));
  readonly createAnswer = vi.fn(async () => ({ type: 'answer', sdp: 'test-answer' }));
  readonly setLocalDescription = vi.fn(async (local: RTCSessionDescriptionInit) => { this.localDescription = local; });
  readonly setRemoteDescription = vi.fn(async () => undefined);
  readonly addIceCandidate = vi.fn(async () => undefined);
  readonly close = vi.fn(() => this.channel.close());
  ondatachannel?: (event: { channel: DataChannel }) => void;
  localDescription?: RTCSessionDescriptionInit;

  constructor(readonly configuration: RTCConfiguration) { PeerConnection.instances.push(this); }
}

const dispose: Array<() => void> = [];
const databases: InkOSDB[] = [];

async function fixture({
  cached = false, role = 'guest', connecting = false, localHashes = [sha256],
}: { cached?: boolean; role?: 'guest' | 'owner'; connecting?: boolean; localHashes?: string[] } = {}) {
  vi.stubGlobal('WebSocket', RoomSocket);
  vi.stubGlobal('RTCPeerConnection', PeerConnection);
  const db = new InkOSDB(`RoomP2PTest-${crypto.randomUUID()}`);
  databases.push(db);
  await db.open();
  if (cached) await db.blobs.bulkPut([{ sha256, blob }, { sha256: unrelatedHash, blob }]);
  const scope = role === 'guest' ? { mode: 'guest', token: shareToken } as const : { mode: 'owner', shareId: 'share' } as const;
  const client = new CollabRoomClient({ ...scope, serverUrl, nickname: 'Test' });
  const listAllowedBlobHashes = vi.fn(async () => localHashes);
  dispose.push(() => client.disconnect(), bindRoomP2PTransfer(client, { db, workspaceId, listAllowedBlobHashes }));
  useCollabStore.setState({ selfClientId: 'self', workspaceId, mode: role, serverUrl, shareToken });
  client.connect();
  const socket = RoomSocket.current;
  const welcome = () => socket.receive({
    type: 'welcome', clientId: 'self', role, nickname: 'Test', color: '#111111', workspaceId, shareId: 'share',
    participants: [], allowMathOcr: false, expiresAt: null, permission: 'view', blobHashes: [sha256],
  });
  if (!connecting) welcome();
  await vi.waitFor(() => expect(listAllowedBlobHashes).toHaveBeenCalled());
  return { db, socket, welcome };
}

function sendBytes(channel: DataChannel, transferId: string, body: Uint8Array<ArrayBuffer> = bytes) {
  channel.open();
  channel.receive(JSON.stringify({ type: 'meta', transferId, sha256, totalBytes: body.length, contentType: blob.type }));
  for (let offset = 0; offset < body.length; offset += P2P_CHUNK_SIZE) {
    channel.receive(body.slice(offset, offset + P2P_CHUNK_SIZE).buffer);
  }
  channel.receive(JSON.stringify({ type: 'eof', transferId }));
}

const fetchRoom = () => fetchBlobFromRoom({ sha256, name: 'Paper.pdf', documentId, workspaceId });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function rangeFallback() {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/url?')) return new Response(null, { status: 404 });
    expect(url).toBe(`${serverUrl}/api/blobs/${sha256}`);
    const requestHeaders = new Headers(init?.headers);
    expect(requestHeaders.get('X-InkOS-Share-Token')).toBe(shareToken);
    const headers = { 'Content-Length': String(bytes.length), 'Content-Type': blob.type, 'Accept-Ranges': 'bytes' };
    if (init?.method === 'HEAD') return new Response(null, { headers });
    if (requestHeaders.has('Range')) {
      expect(requestHeaders.get('Range')).toBe('bytes=0-' + (bytes.length - 1));
      return new Response(bytes, { status: 206, headers: { 'Content-Range': 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length } });
    }
    return new Response(bytes, { headers });
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, open: () => openPdfSourceWithWaterfall({ serverUrl }, {
    docId: documentId, workspaceId, sha256, name: 'Paper.pdf', shareHeaders: { 'X-InkOS-Share-Token': shareToken },
  }) };
}

async function expectRange(source: PdfBlobSource) {
  expect(source.mode).toBe('range');
  if (source.mode !== 'range') throw new Error('Expected PDF byte range fallback');
  const range = deferred<unknown>();
  source.rangeTransport.transportReady(range.resolve);
  source.rangeTransport.requestDataRange(0, 17);
  expect(await range.promise).toEqual({ type: 'range', begin: 0, chunk: bytes.slice(0, 17) });
}

afterEach(async () => {
  dispose.splice(0).reverse().forEach((stop) => stop());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  PeerConnection.instances = [];
  useTransferStore.getState().resetTransferStore();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  await Promise.all(databases.splice(0).map((db) => db.delete()));
});

it.each(['guest', 'owner'] as const)('advertises only shared blobs in a %s cache and responds to a fresh want', async (role) => {
  const { socket } = await fixture({ cached: true, role });
  await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'p2p_have', blobHashes: [sha256] }));
  socket.sent.length = 0;
  socket.receive({ type: 'p2p_want', fromPeerId: 'other', blobHash: sha256 });
  await vi.waitFor(() => expect(socket.sent).toEqual([{ type: 'p2p_have', blobHashes: [sha256] }]));
});

it('keeps pending local hashes out of advertisements until a room operation confirms them', async () => {
  const { socket } = await fixture({ cached: true, role: 'owner', localHashes: [sha256, unrelatedHash] });
  await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'p2p_have', blobHashes: [sha256] }));
  confirmRoomBlobHashes(workspaceId, [unrelatedHash]);
  expect(socket.sent.at(-1)).toEqual({ type: 'p2p_have', blobHashes: [sha256, unrelatedHash].sort() });
});

it('waits for an initial welcome before discovering room seeds', async () => {
  const { socket, welcome } = await fixture({ connecting: true });
  socket.peerIds = ['seed'];
  socket.onOffer = ({ transferId }) => sendBytes(PeerConnection.instances[0].channel, transferId!);
  const fetch = fetchRoom();
  expect(socket.sent).toEqual([]);
  welcome();
  expect(await fetch).toEqual(bytes);
});

it.each(['guest', 'owner'] as const)('publishes a verified transfer cached by a %s as a secondary seed', async (role) => {
  const { db, socket } = await fixture({ role });
  socket.peerIds = ['seed'];
  socket.onOffer = ({ transferId }) => sendBytes(PeerConnection.instances[0].channel, transferId!);

  expect(await fetchRoom()).toEqual(bytes);
  expect(socket.sent).toContainEqual({ type: 'p2p_have', blobHashes: [sha256] });
  expect(await (await db.blobs.get(sha256))?.blob.arrayBuffer()).toEqual(bytes.buffer);
  expect(useCollabStore.getState().lastBlobSource).toMatchObject({ channel: 'room-p2p', sha256, name: 'Paper.pdf' });
  expect(Object.values(useTransferStore.getState().items)).toEqual([
    expect.objectContaining({ status: 'done', channel: 'room-p2p', workspaceId, documentId, loadedBytes: bytes.length }),
  ]);
});

it('discards corrupt bytes and switches to HTTP 206 before caching or advertising them', async () => {
  const { db, socket } = await fixture();
  socket.peerIds = ['seed', 'other'];
  socket.onOffer = ({ transferId }) => sendBytes(PeerConnection.instances[0].channel, transferId!, new Uint8Array(bytes.length));
  const http = rangeFallback();
  const source = await http.open();
  await expectRange(source);
  expect(await db.blobs.get(sha256)).toBeUndefined();
  expect(socket.sent).not.toContainEqual({ type: 'p2p_have', blobHashes: [sha256] });
  expect(socket.sent.filter(({ type }) => type === 'p2p_offer')).toHaveLength(1);
  expect(Object.values(useTransferStore.getState().items)).toEqual([]);
  if (source.mode === 'range') await source.fallbackDownload();
  expect(socket.sent).toContainEqual({ type: 'p2p_have', blobHashes: [sha256] });
});

it('uses HTTP 206 as soon as the room answers with no seeds', async () => {
  const { socket } = await fixture();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const source = await rangeFallback().open();
  await expectRange(source);
  expect(socket.sent).toContainEqual(expect.objectContaining({ type: 'p2p_want', blobHash: sha256 }));
  expect(PeerConnection.instances).toHaveLength(0);
  vi.useRealTimers();
});

it('gives an unanswered peer lookup only 250 milliseconds', async () => {
  const { socket } = await fixture();
  socket.peerIds = undefined;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fetch = fetchRoom();
  await vi.waitFor(() => expect(socket.sent).toContainEqual(expect.objectContaining({ type: 'p2p_want' })));
  await vi.advanceTimersByTimeAsync(250);
  expect(await fetch).toBeNull();
  expect(PeerConnection.instances).toHaveLength(0);
});

it('switches to HTTP 206 after 2.5 seconds when the channel opens but the first chunk never arrives', async () => {
  const { socket } = await fixture();
  const http = rangeFallback();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  socket.peerIds = ['seed'];
  const offered = deferred<void>();
  socket.onOffer = ({ transferId }) => {
    const { channel } = PeerConnection.instances[0];
    channel.open();
    channel.receive(JSON.stringify({ type: 'meta', transferId, sha256, totalBytes: bytes.length }));
    offered.resolve();
  };
  const pending = http.open();
  await offered.promise;
  const [peer] = PeerConnection.instances;
  await vi.advanceTimersByTimeAsync(P2P_HANDSHAKE_TIMEOUT_MS - 1);
  expect(peer.close).not.toHaveBeenCalled();
  expect(http.fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const source = await pending;
  await expectRange(source);
  expect(peer.close).toHaveBeenCalledOnce();
  vi.useRealTimers();
});

it('tries a second seed within the remaining handshake budget when the first disconnects', async () => {
  const { socket } = await fixture();
  socket.peerIds = ['offline-seed', 'ready-seed'];
  socket.onOffer = ({ transferId, toPeerId }) => {
    if (toPeerId === 'offline-seed') {
      socket.receive({ type: 'presence', participants: [
        { clientId: 'ready-seed', nickname: 'Seed', color: '#111111', role: 'owner', availableBlobs: [sha256] },
      ] });
    } else {
      sendBytes(PeerConnection.instances.at(-1)!.channel, transferId!);
    }
  };

  expect(await fetchRoom()).toEqual(bytes);
  expect(socket.sent.filter(({ type }) => type === 'p2p_offer').map(({ toPeerId }) => toPeerId)).toEqual(socket.peerIds);
  expect(PeerConnection.instances).toHaveLength(2);
});

it('answers an offer by streaming Wave 4 frames over an ordered channel', async () => {
  const { socket } = await fixture({ cached: true });
  const signal: RoomP2PSignalPayload = { toPeerId: 'self', transferId: 'offer-id', blobHash: sha256 };
  socket.receive({ ...signal, type: 'p2p_offer', fromPeerId: 'guest', sdp: 'test-offer' });
  socket.receive({ ...signal, type: 'p2p_ice', fromPeerId: 'guest', candidate: { candidate: 'test-candidate' } });
  await vi.waitFor(() => expect(socket.sent).toContainEqual({ ...signal, toPeerId: 'guest', type: 'p2p_answer', sdp: 'test-answer' }));
  const [peer] = PeerConnection.instances;
  peer.ondatachannel?.({ channel: peer.channel });
  peer.channel.open();
  await vi.waitFor(() => expect(peer.close).toHaveBeenCalledOnce());
  expect(peer.addIceCandidate).toHaveBeenCalledWith({ candidate: 'test-candidate' });
  const [meta, first, second, eof] = peer.channel.sent;
  expect(JSON.parse(String(meta))).toEqual({ type: 'meta', transferId: 'offer-id', sha256, totalBytes: bytes.length, contentType: blob.type });
  expect(first).toEqual(bytes.slice(0, P2P_CHUNK_SIZE).buffer);
  expect(second).toEqual(bytes.slice(P2P_CHUNK_SIZE).buffer);
  expect(JSON.parse(String(eof))).toEqual({ type: 'eof', transferId: 'offer-id' });
});

it('advertises HTTP cache writes and stops using the cache after leaving the room', async () => {
  const { socket } = await fixture();
  expect(getRoomBlobCache(sha256, documentId, 'other-workspace')).toBeUndefined();
  const cache = getRoomBlobCache(sha256, documentId, workspaceId)!;
  expect(await cache.read()).toBeUndefined();
  await cache.write(blob);
  expect(socket.sent).toContainEqual({ type: 'p2p_have', blobHashes: [sha256] });
  expect(await (await cache.read())?.arrayBuffer()).toEqual(bytes.buffer);
  dispose.pop()?.();
  expect(cache.signal.aborted).toBe(true);
  expect(await cache.read()).toBeUndefined();
});
