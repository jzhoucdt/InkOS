import { liveQuery } from 'dexie';
import type { InkOSDB } from '../db/inkDb';
import { useCollabStore, type BlobSource } from '../store/collabStore';
import { useTransferStore } from '../store/transferStore';
import type { CollabConnectionStatus, CollabEvents, CollabRoomClient, RoomP2PSignalType } from './collabClient';
import {
  blobHashPattern, channelLabel, defaultIceServers, description, maxBlobBytes, P2P_BUFFERED_LOW_THRESHOLD,
  P2P_CHUNK_SIZE, P2P_HANDSHAKE_TIMEOUT_MS, P2P_MAX_BUFFERED_AMOUNT, receiveP2PBlob, streamP2PBlob,
  type P2PFetchOptions,
} from './p2pTransfer';

const discoveryTimeoutMs = 250;
const maxAdvertisedBlobs = 256;

interface RoomP2POptions {
  db: InkOSDB;
  workspaceId: string;
  listAllowedBlobHashes: () => Promise<Iterable<string>>;
  iceServers?: RTCIceServer[];
}

type RoomFetchOptions = P2PFetchOptions & { workspaceId?: string };
type SignalEvent = CollabEvents[RoomP2PSignalType];

interface PeerSession {
  peer: RTCPeerConnection;
  controller: AbortController;
  toPeerId: string;
  transferId: string;
  blobHash: string;
  incomingIce: RTCIceCandidateInit[];
  outgoingIce: RTCIceCandidateInit[];
  descriptionSent: boolean;
  remoteReady: boolean;
}

class RoomP2PTransfer {
  readonly lifetime = new AbortController();
  private connection?: AbortController;
  private status: CollabConnectionStatus = 'disconnected';
  private readonly sessions = new Map<string, PeerSession>();
  private readonly cleanup: (() => void)[];
  private allowed = new Set<string>();
  private serverHashes?: Set<string>;
  private cached = new Set<string>();
  private advertised?: string[];
  private requestedHash?: string;

  constructor(private readonly client: CollabRoomClient, private readonly options: RoomP2POptions) {
    const { db, listAllowedBlobHashes } = options;
    const inventory = liveQuery(async () => {
      const allowed = new Set<string>();
      for (const hash of await listAllowedBlobHashes()) if (blobHashPattern.test(hash)) allowed.add(hash);
      const localKeys = allowed.size ? await db.blobs.where(':id').anyOf([...allowed]).primaryKeys() : [];
      return { allowed, localKeys };
    }).subscribe({
      next: ({ allowed, localKeys }) => {
        this.allowed = allowed;
        this.cached = new Set(localKeys);
        this.advertise();
      },
      error: () => undefined,
    });
    this.cleanup = [
      () => inventory.unsubscribe(),
      client.on('welcome', ({ blobHashes }) => {
        this.serverHashes = blobHashes ? new Set(blobHashes) : undefined;
      }),
      client.on('status', ({ status }) => {
        this.status = status;
        if (status === 'connected') {
          this.connection ??= new AbortController();
          this.advertise();
        } else {
          this.connection?.abort();
          this.connection = undefined;
          this.advertised = undefined;
          for (const session of this.sessions.values()) session.controller.abort();
        }
      }),
      client.on('presence', ({ participants }) => {
        const connected = new Set(participants.map(({ clientId }) => clientId));
        for (const session of this.sessions.values()) {
          if (!connected.has(session.toPeerId)) session.controller.abort();
        }
      }),
      client.on('p2p_want', ({ blobHash }) => { void this.respondToWant(blobHash).catch(() => undefined); }),
      client.on('p2p_offer', (event) => this.receiveSignal(event)),
      client.on('p2p_answer', (event) => this.receiveSignal(event)),
      client.on('p2p_ice', (event) => this.receiveSignal(event)),
    ];
  }

  stop(): void {
    this.lifetime.abort();
    this.connection?.abort();
    this.connection = undefined;
    for (const session of this.sessions.values()) session.controller.abort();
    for (const unsubscribe of this.cleanup) unsubscribe();
  }

  matches(sha256: string, documentId?: string, workspaceId?: string): boolean {
    return blobHashPattern.test(sha256) &&
      (workspaceId ? this.options.workspaceId === workspaceId :
        this.options.workspaceId === documentId || this.allowed.has(sha256));
  }

  confirm(workspaceId: string, hashes: Iterable<string>): void {
    if (this.options.workspaceId !== workspaceId || !this.serverHashes) return;
    for (const hash of hashes) this.serverHashes.add(hash);
    this.advertise();
  }

  cache(sha256: string) {
    return {
      db: this.options.db,
      signal: this.lifetime.signal,
      read: async () => {
        if (!await this.isAllowed(sha256) || this.lifetime.signal.aborted) return undefined;
        const source = await this.options.db.blobs.get(sha256);
        return this.lifetime.signal.aborted ? undefined : source?.blob;
      },
      write: (blob: Blob) => this.cacheBlob(sha256, blob),
      markSource: (channel: BlobSource['channel'], name: string) => {
        if (!this.lifetime.signal.aborted) useCollabStore.getState().setLastBlobSource({ channel, name, sha256 });
      },
    };
  }

  private async isAllowed(sha256: string): Promise<boolean> {
    if (this.lifetime.signal.aborted) return false;
    return this.serverHashes?.has(sha256) || this.allowed.has(sha256) ||
      new Set(await this.options.listAllowedBlobHashes()).has(sha256);
  }

  private async cacheBlob(sha256: string, blob: Blob): Promise<void> {
    if (!await this.isAllowed(sha256) || this.lifetime.signal.aborted) return;
    await this.options.db.blobs.put({ sha256, blob });
    if (this.lifetime.signal.aborted || blob.size > maxBlobBytes) return;
    this.cached.add(sha256);
    this.serverHashes?.add(sha256);
    this.requestedHash = sha256;
    this.advertise();
  }

  private advertise(force = false): void {
    if (!this.connection || this.connection.signal.aborted) return;
    const hashes = [...this.cached].filter((hash) => !this.serverHashes || this.serverHashes.has(hash)).sort();
    const priority = this.requestedHash ? hashes.indexOf(this.requestedHash) : -1;
    if (priority >= 0 && this.requestedHash) {
      hashes.splice(priority, 1);
      hashes.unshift(this.requestedHash);
    }
    hashes.splice(maxAdvertisedBlobs);
    if (!force && this.advertised?.length === hashes.length && hashes.every((hash, index) => hash === this.advertised?.[index])) return;
    if (this.client.sendP2PHave(hashes)) this.advertised = hashes;
  }

  private async respondToWant(blobHash: string): Promise<void> {
    const connection = this.connection;
    if (!connection || !blobHashPattern.test(blobHash)) return;
    // The server validates each incoming want against the current room scope.
    const cached = await this.options.db.blobs.get(blobHash);
    if (!cached || cached.blob.size > maxBlobBytes || connection.signal.aborted) return;
    this.cached.add(blobHash);
    this.serverHashes?.add(blobHash);
    this.requestedHash = blobHash;
    this.advertise(true);
  }

  private waitForConnection(signal: AbortSignal, timeoutMs: number): Promise<AbortController | undefined> {
    if (this.connection || this.status !== 'connecting' || signal.aborted) return Promise.resolve(this.connection);
    return new Promise((resolve) => {
      const abort = () => finish();
      const timeout = setTimeout(abort, timeoutMs);
      const unsubscribe = this.client.on('status', ({ status }) => {
        if (status !== 'connecting') finish(this.connection);
      });
      function finish(connection?: AbortController) {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        unsubscribe();
        resolve(connection);
      }
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  private discover(sha256: string, signal: AbortSignal, timeoutMs: number): Promise<string[]> {
    const { participants, selfClientId } = useCollabStore.getState();
    const known = participants.filter((peer) => peer.clientId !== selfClientId && peer.availableBlobs?.includes(sha256))
      .map(({ clientId }) => clientId);
    const requestId = crypto.randomUUID();
    if (signal.aborted) return Promise.resolve([]);
    return new Promise((resolve) => {
      const abort = () => finish([]);
      const timeout = setTimeout(() => finish(known), timeoutMs);
      const unsubscribe = this.client.on('p2p_peers', (event) => {
        if (event.requestId === requestId && event.blobHash === sha256 && Array.isArray(event.peerIds)) {
          this.serverHashes?.add(sha256);
          finish([...new Set(event.peerIds)].filter((id) => typeof id === 'string' && id !== selfClientId));
        }
      });
      function finish(peerIds: string[]) {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        unsubscribe();
        resolve(peerIds);
      }
      signal.addEventListener('abort', abort, { once: true });
      if (!this.client.sendP2PWant(sha256, requestId)) abort();
    });
  }

  async fetch(options: RoomFetchOptions): Promise<Uint8Array<ArrayBuffer> | null> {
    if (options.signal?.aborted || typeof RTCPeerConnection !== 'function' || !globalThis.crypto?.subtle) return null;
    const { sha256, documentId, name = sha256 } = options;
    try {
      const initialSignal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
      const discoveryDeadline = performance.now() + discoveryTimeoutMs;
      const connection = await this.waitForConnection(initialSignal, discoveryTimeoutMs);
      if (!connection || initialSignal.aborted) return null;
      const signal = AbortSignal.any([initialSignal, connection.signal]);
      if (!await this.isAllowed(sha256)) return null;
      const peers = await this.discover(sha256, signal, Math.max(0, discoveryDeadline - performance.now()));
      const deadline = performance.now() + P2P_HANDSHAKE_TIMEOUT_MS;
      for (const toPeerId of peers) {
        const remaining = deadline - performance.now();
        if (signal.aborted || remaining <= 0) break;
        const transferId = crypto.randomUUID();
        const queueId = useTransferStore.getState().startTransfer({
          id: transferId, sha256, name, documentId, workspaceId: this.options.workspaceId, direction: 'download',
          channel: 'room-p2p', loadedBytes: 0, totalBytes: 0,
        });
        let session: PeerSession | undefined;
        let completed = false;
        try {
          session = this.createSession(toPeerId, transferId, sha256, options.iceServers);
          const { peer, controller } = session;
          const channel = peer.createDataChannel(channelLabel, { ordered: true });
          const result = receiveP2PBlob({
            channel, controller, transferId, sha256, signal, handshakeTimeoutMs: remaining, waitForFirstChunk: true,
            onProgress(loaded, total) {
              useTransferStore.getState().updateTransferProgress(queueId, { loadedBytes: loaded, totalBytes: total });
              try { options.onProgress?.({ loaded, total, percent: total === 0 ? 100 : loaded / total * 100 }); } catch { /* Observer only. */ }
            },
            onVerifying() { peer.onconnectionstatechange = null; },
          });
          const sending = session;
          void peer.createOffer().then((offer) => this.sendDescription(sending, offer)).catch(() => controller.abort());
          const received = await result;
          if (received.status === 'corrupt') return null;
          if (received.status !== 'verified' || signal.aborted) continue;
          const { bytes, contentType } = received;
          await this.cacheBlob(sha256, new Blob([bytes], { type: contentType })).catch(() => undefined);
          if (signal.aborted) return null;
          this.cache(sha256).markSource('room-p2p', name);
          useTransferStore.getState().completeTransfer(queueId);
          completed = true;
          return bytes;
        } catch {
          // A failed connection leaves the remaining seed peers available.
        } finally {
          session?.controller.abort();
          if (!completed) useTransferStore.getState().removeTransfer(queueId);
        }
      }
    } catch {
      // Discovery and cached metadata are optional before falling back to HTTP.
    }
    return null;
  }

  private createSession(toPeerId: string, transferId: string, blobHash: string, iceServers?: RTCIceServer[]): PeerSession {
    const peer = new RTCPeerConnection({ iceServers: iceServers ?? this.options.iceServers ?? defaultIceServers });
    const controller = new AbortController();
    const session: PeerSession = {
      peer, controller, toPeerId, transferId, blobHash, incomingIce: [], outgoingIce: [],
      descriptionSent: false, remoteReady: false,
    };
    const key = JSON.stringify([toPeerId, transferId]);
    this.sessions.set(key, session);
    controller.signal.addEventListener('abort', () => {
      this.sessions.delete(key);
      peer.onicecandidate = null;
      peer.onconnectionstatechange = null;
      peer.ondatachannel = null;
      peer.close();
    }, { once: true });
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed') controller.abort();
    };
    peer.onicecandidate = ({ candidate }) => {
      if (!candidate || controller.signal.aborted) return;
      if (session.descriptionSent) this.sendIce(session, candidate.toJSON());
      else session.outgoingIce.push(candidate.toJSON());
    };
    return session;
  }

  private sendIce({ toPeerId, transferId, blobHash }: PeerSession, candidate: RTCIceCandidateInit): void {
    this.client.sendP2PSignal('p2p_ice', { toPeerId, transferId, blobHash, candidate });
  }

  private async sendDescription(session: PeerSession, local: RTCSessionDescriptionInit): Promise<void> {
    const { peer, controller, toPeerId, transferId, blobHash } = session;
    await peer.setLocalDescription(local);
    controller.signal.throwIfAborted();
    const type = local.type === 'offer' ? 'p2p_offer' : 'p2p_answer';
    if (!this.client.sendP2PSignal(type, { toPeerId, transferId, blobHash, sdp: peer.localDescription?.sdp ?? local.sdp })) {
      throw new Error('Room signaling is unavailable');
    }
    session.descriptionSent = true;
    for (const candidate of session.outgoingIce.splice(0)) this.sendIce(session, candidate);
  }

  private async setRemoteDescription(session: PeerSession, remote: RTCSessionDescriptionInit): Promise<void> {
    await session.peer.setRemoteDescription(remote);
    session.remoteReady = true;
    for (const candidate of session.incomingIce.splice(0)) {
      await session.peer.addIceCandidate(candidate).catch(() => undefined);
    }
  }

  private receiveSignal({ type, fromPeerId, transferId, blobHash, sdp, candidate }: SignalEvent): void {
    if (!this.connection || typeof RTCPeerConnection !== 'function' || !blobHashPattern.test(blobHash)) return;
    const session = this.sessions.get(JSON.stringify([fromPeerId, transferId]));
    if (type === 'p2p_offer' && !session) {
      const offer = description(sdp, 'offer');
      if (offer) void this.seed(fromPeerId, transferId, blobHash, offer).catch(() => undefined);
      return;
    }
    if (!session || session.blobHash !== blobHash) return;
    if (type === 'p2p_answer') {
      const answer = description(sdp, 'answer');
      if (answer) void this.setRemoteDescription(session, answer).catch(() => session.controller.abort());
    } else if (type === 'p2p_ice' && candidate) {
      if (session.remoteReady) void session.peer.addIceCandidate(candidate).catch(() => undefined);
      else session.incomingIce.push(candidate);
    }
  }

  private async seed(toPeerId: string, transferId: string, blobHash: string, offer: RTCSessionDescriptionInit): Promise<void> {
    const session = this.createSession(toPeerId, transferId, blobHash);
    const { peer, controller } = session;
    const signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(), P2P_HANDSHAKE_TIMEOUT_MS);
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    try {
      const source = await this.options.db.blobs.get(blobHash);
      if (!source || source.blob.size > maxBlobBytes || signal.aborted) return controller.abort();
      peer.ondatachannel = ({ channel }) => {
        if (channel.label !== channelLabel) return channel.close();
        peer.ondatachannel = null;
        channel.bufferedAmountLowThreshold = P2P_BUFFERED_LOW_THRESHOLD;
        const stream = () => {
          clearTimeout(timeout);
          const chunkSize = Math.min(P2P_CHUNK_SIZE, peer.sctp?.maxMessageSize || Infinity);
          void streamP2PBlob(channel, signal, transferId, blobHash, source.blob, chunkSize, P2P_MAX_BUFFERED_AMOUNT)
            .then(() => {
              signal.throwIfAborted();
              const closeTimeout = setTimeout(() => controller.abort(), P2P_HANDSHAKE_TIMEOUT_MS);
              signal.addEventListener('abort', () => clearTimeout(closeTimeout), { once: true });
              channel.close();
            }).catch(() => controller.abort());
        };
        channel.addEventListener('close', () => controller.abort(), { once: true });
        channel.addEventListener('error', () => controller.abort(), { once: true });
        if (channel.readyState === 'open') stream();
        else channel.addEventListener('open', stream, { once: true });
      };
      await this.setRemoteDescription(session, offer);
      await this.sendDescription(session, await peer.createAnswer());
    } catch {
      controller.abort();
    }
  }
}

let activeRoom: RoomP2PTransfer | undefined;

export function bindRoomP2PTransfer(client: CollabRoomClient, options: RoomP2POptions): () => void {
  activeRoom?.stop();
  const room = new RoomP2PTransfer(client, options);
  activeRoom = room;
  return () => {
    if (activeRoom !== room) return;
    activeRoom = undefined;
    room.stop();
  };
}

export function getRoomBlobCache(sha256: string, documentId: string, workspaceId?: string) {
  return activeRoom?.matches(sha256, documentId, workspaceId) ? activeRoom.cache(sha256) : undefined;
}

export function confirmRoomBlobHashes(workspaceId: string, hashes: Iterable<string>): void {
  activeRoom?.confirm(workspaceId, hashes);
}

export function fetchBlobFromRoom(options: RoomFetchOptions): Promise<Uint8Array<ArrayBuffer> | null> {
  const { sha256, documentId, workspaceId } = options;
  return activeRoom?.matches(sha256, documentId, workspaceId) ? activeRoom.fetch(options) : Promise.resolve(null);
}
