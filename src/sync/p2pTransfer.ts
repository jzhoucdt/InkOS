import { inkDb } from '../db/inkDb';
import { useTransferStore } from '../store/transferStore';
import { getOrCreateDeviceId } from './sessionHandoff';
import {
  createSyncClient, normalizeSyncUrl, type BlobDownloadProgress, type P2PSignalMessage, type P2PSignalType, type SyncConfig,
} from './syncClient';

export const PRESENCE_INTERVAL_MS = 25_000;
export const POLL_TIMEOUT_SECONDS = 15;
export const P2P_HANDSHAKE_TIMEOUT_MS = 2_500;
export const P2P_CHUNK_SIZE = 64 * 1024;
export const P2P_BUFFERED_LOW_THRESHOLD = 256 * 1024;
export const P2P_MAX_BUFFERED_AMOUNT = 1024 * 1024;

export const defaultIceServers: RTCIceServer[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
export const blobHashPattern = /^[a-f0-9]{64}$/;
export const maxBlobBytes = 500 * 1024 * 1024;
const transferIdleTimeoutMs = 30_000;
export const channelLabel = 'inkos-blob';

export interface P2PTransferDependencies {
  createPeerConnection?: (configuration: RTCConfiguration) => RTCPeerConnection;
  getDeviceId?: () => Promise<string>;
  readLocalBlob?: (sha256: string) => Promise<Blob | undefined>;
  listLocalBlobHashes?: () => Promise<string[]>;
  writeLocalBlob?: (sha256: string, blob: Blob) => Promise<unknown>;
  handshakeTimeoutMs?: number;
  presenceIntervalMs?: number;
  chunkSize?: number;
  maxBufferedAmount?: number;
  bufferedAmountLowThreshold?: number;
}

export interface P2PStartOptions {
  label?: string;
  iceServers?: RTCIceServer[];
}

export interface P2PFetchOptions {
  sha256: string;
  name?: string;
  documentId?: string;
  onProgress?: (progress: BlobDownloadProgress) => void;
  signal?: AbortSignal;
  iceServers?: RTCIceServer[];
}

interface Run {
  key: string;
  client: ReturnType<typeof createSyncClient>;
  controller: AbortController;
  options: P2PStartOptions;
  deviceId?: string;
  ready: Promise<void>;
  heartbeat?: ReturnType<typeof setInterval>;
  presence?: Promise<void>;
  presenceDirty: boolean;
}

interface PeerSession {
  run: Run;
  peer: RTCPeerConnection;
  controller: AbortController;
  transferId: string;
  remoteId: string;
  incomingIce: RTCIceCandidateInit[];
  outgoingIce: RTCIceCandidateInit[];
  descriptionSent: boolean;
  remoteReady: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function description(value: unknown, type: 'offer' | 'answer'): RTCSessionDescriptionInit | undefined {
  const sdp = typeof value === 'string' ? value : asRecord(value)?.sdp;
  return typeof sdp === 'string' ? { type, sdp } : undefined;
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

function waitForDrain(channel: RTCDataChannel, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => finish();
    const interrupted = () => finish(new Error('P2P data channel closed before sending all bytes'));
    const timeout = setTimeout(interrupted, transferIdleTimeoutMs);
    function finish(error?: Error) {
      clearTimeout(timeout);
      channel.removeEventListener('bufferedamountlow', done);
      channel.removeEventListener('close', interrupted);
      signal.removeEventListener('abort', interrupted);
      if (error) reject(error);
      else resolve();
    }
    channel.addEventListener('bufferedamountlow', done, { once: true });
    channel.addEventListener('close', interrupted, { once: true });
    signal.addEventListener('abort', interrupted, { once: true });
    if (signal.aborted || channel.readyState !== 'open') interrupted();
    else if (channel.bufferedAmount <= channel.bufferedAmountLowThreshold) done();
  });
}

export async function sha256Matches(bytes: Uint8Array<ArrayBuffer>, sha256: string): Promise<boolean> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === sha256;
}

export async function streamP2PBlob(
  channel: RTCDataChannel, signal: AbortSignal, transferId: string, sha256: string, blob: Blob,
  chunkSize: number, maxBufferedAmount: number,
): Promise<void> {
  channel.send(JSON.stringify({ type: 'meta', transferId, sha256, totalBytes: blob.size, contentType: blob.type }));
  for (let offset = 0; offset < blob.size; offset += chunkSize) {
    if (channel.bufferedAmount >= maxBufferedAmount) await waitForDrain(channel, signal);
    const chunk = await blob.slice(offset, offset + chunkSize).arrayBuffer();
    signal.throwIfAborted();
    channel.send(chunk);
  }
  if (channel.bufferedAmount >= maxBufferedAmount) await waitForDrain(channel, signal);
  channel.send(JSON.stringify({ type: 'eof', transferId }));
  channel.bufferedAmountLowThreshold = 0;
  await waitForDrain(channel, signal);
}

type ReceivedP2PBlob =
  | { status: 'verified'; bytes: Uint8Array<ArrayBuffer>; contentType: string }
  | { status: 'corrupt' | 'failed' };

interface ReceiveP2PBlobOptions {
  channel: RTCDataChannel;
  controller: AbortController;
  transferId: string;
  sha256: string;
  signal?: AbortSignal;
  handshakeTimeoutMs: number;
  waitForFirstChunk?: boolean;
  onProgress: (loaded: number, total: number) => void;
  onVerifying: () => void;
  writeLocalBlob?: (sha256: string, blob: Blob) => Promise<unknown>;
}

export function receiveP2PBlob(options: ReceiveP2PBlobOptions): Promise<ReceivedP2PBlob> {
  const { channel, controller, transferId, sha256, signal } = options;
  channel.binaryType = 'arraybuffer';
  return new Promise((resolve) => {
    const chunks: ArrayBuffer[] = [];
    let loaded = 0;
    let total: number | undefined;
    let contentType = '';
    let verifying = false;
    const cancel = () => controller.abort();
    let timeout = setTimeout(cancel, options.handshakeTimeoutMs);
    const refreshTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(cancel, transferIdleTimeoutMs);
    };
    const onAbort = () => finish({ status: 'failed' });
    const onClose = () => { if (!verifying) cancel(); };

    function finish(result: ReceivedP2PBlob) {
      clearTimeout(timeout);
      chunks.length = 0;
      signal?.removeEventListener('abort', cancel);
      controller.signal.removeEventListener('abort', onAbort);
      channel.removeEventListener('open', refreshTimeout);
      channel.removeEventListener('error', cancel);
      channel.removeEventListener('close', onClose);
      channel.removeEventListener('message', receive);
      resolve(result);
    }

    async function verify() {
      const bytes = new Uint8Array(loaded);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(new Uint8Array(chunk), offset);
        offset += chunk.byteLength;
      }
      chunks.length = 0;
      const matches = await sha256Matches(bytes, sha256);
      controller.signal.throwIfAborted();
      if (!matches) return finish({ status: 'corrupt' });
      if (options.writeLocalBlob) await options.writeLocalBlob(sha256, new Blob([bytes], { type: contentType }));
      controller.signal.throwIfAborted();
      finish({ status: 'verified', bytes, contentType });
    }

    function receive({ data }: MessageEvent) {
      if (controller.signal.aborted || verifying) return;
      if (!options.waitForFirstChunk) refreshTimeout();
      if (data instanceof ArrayBuffer && total !== undefined && data.byteLength && loaded + data.byteLength <= total) {
        refreshTimeout();
        chunks.push(data);
        loaded += data.byteLength;
        options.onProgress(loaded, total);
        return;
      }
      if (typeof data !== 'string') return cancel();
      let frame: Record<string, unknown> | undefined;
      try { frame = asRecord(JSON.parse(data)); } catch { return cancel(); }
      if (frame?.transferId !== transferId) return cancel();
      if (frame.type === 'meta' && total === undefined && frame.sha256 === sha256 &&
        typeof frame.totalBytes === 'number' && Number.isSafeInteger(frame.totalBytes) &&
        frame.totalBytes >= 0 && frame.totalBytes <= maxBlobBytes) {
        total = frame.totalBytes;
        contentType = typeof frame.contentType === 'string' ? frame.contentType : '';
        options.onProgress(loaded, total);
      } else if (frame.type === 'eof' && total === loaded) {
        refreshTimeout();
        verifying = true;
        options.onVerifying();
        void verify().catch(cancel);
      } else cancel();
    }

    controller.signal.addEventListener('abort', onAbort, { once: true });
    signal?.addEventListener('abort', cancel, { once: true });
    channel.addEventListener('error', cancel, { once: true });
    channel.addEventListener('close', onClose, { once: true });
    channel.addEventListener('message', receive);
    if (!options.waitForFirstChunk) {
      if (channel.readyState === 'open') refreshTimeout();
      else channel.addEventListener('open', refreshTimeout, { once: true });
    }
    if (controller.signal.aborted) onAbort();
    else if (signal?.aborted) cancel();
  });
}

export class P2PTransferManager {
  private readonly deps: Required<P2PTransferDependencies>;
  private readonly sessions = new Map<string, PeerSession>();
  private run?: Run;

  constructor(private readonly dependencies: P2PTransferDependencies = {}) {
    const maxBufferedAmount = Math.max(1, dependencies.maxBufferedAmount ?? P2P_MAX_BUFFERED_AMOUNT);
    this.deps = {
      createPeerConnection: dependencies.createPeerConnection ?? ((config) => new RTCPeerConnection(config)),
      getDeviceId: dependencies.getDeviceId ?? getOrCreateDeviceId,
      readLocalBlob: dependencies.readLocalBlob ?? (async (hash) => (await inkDb.blobs.get(hash))?.blob),
      listLocalBlobHashes: dependencies.listLocalBlobHashes ?? (() => inkDb.blobs.toCollection().primaryKeys()),
      writeLocalBlob: dependencies.writeLocalBlob ?? ((sha256, blob) => inkDb.blobs.put({ sha256, blob })),
      handshakeTimeoutMs: dependencies.handshakeTimeoutMs ?? P2P_HANDSHAKE_TIMEOUT_MS,
      presenceIntervalMs: dependencies.presenceIntervalMs ?? PRESENCE_INTERVAL_MS,
      chunkSize: Math.max(1, dependencies.chunkSize ?? P2P_CHUNK_SIZE),
      maxBufferedAmount,
      bufferedAmountLowThreshold: Math.max(0, Math.min(
        maxBufferedAmount - 1, dependencies.bufferedAmountLowThreshold ?? P2P_BUFFERED_LOW_THRESHOLD,
      )),
    };
  }

  start(config: SyncConfig, options?: P2PStartOptions): Promise<void> {
    if (!this.dependencies.createPeerConnection && typeof globalThis.RTCPeerConnection !== 'function') {
      return Promise.resolve();
    }
    const key = JSON.stringify([normalizeSyncUrl(config.serverUrl), config.accountId?.trim(), config.authToken?.trim()]);
    if (this.run?.key === key) {
      if (options) {
        const previousLabel = this.run.options.label;
        this.run.options = { ...this.run.options, ...options };
        if (previousLabel !== this.run.options.label) this.notifyLocalBlobsChanged();
      }
      return this.run.ready;
    }
    this.stop();
    const run: Run = {
      key, client: createSyncClient(config), controller: new AbortController(),
      options: options ?? {}, ready: Promise.resolve(), presenceDirty: false,
    };
    this.run = run;
    run.ready = this.initialize(run).catch((error: unknown) => {
      if (this.run === run) this.stop();
      throw error;
    });
    return run.ready;
  }

  stop(): void {
    const run = this.run;
    this.run = undefined;
    if (run) {
      run.controller.abort();
      clearInterval(run.heartbeat);
    }
    for (const session of this.sessions.values()) session.controller.abort();
    useTransferStore.getState().setOnlinePeers(0);
  }

  notifyLocalBlobsChanged(): void {
    if (this.run?.deviceId) void this.publishPresence(this.run);
  }

  async fetchBlobFromPeer(config: SyncConfig, options: P2PFetchOptions): Promise<Uint8Array<ArrayBuffer> | null> {
    if (options.signal?.aborted || !blobHashPattern.test(options.sha256)) return null;
    let queueId: string | undefined;
    let session: PeerSession | undefined;
    let received: Uint8Array<ArrayBuffer> | null = null;
    try {
      const ready = this.start(config, options.iceServers ? { iceServers: options.iceServers } : undefined);
      const run = this.run;
      if (!run) return null;
      const discoverySignals = [run.controller.signal, AbortSignal.timeout(this.deps.handshakeTimeoutMs)];
      if (options.signal) discoverySignals.push(options.signal);
      const discoverySignal = AbortSignal.any(discoverySignals);
      await untilAborted(ready, discoverySignal);
      discoverySignal.throwIfAborted();
      const { peers } = await run.client.p2pPeers(run.deviceId!, options.sha256, discoverySignal);
      discoverySignal.throwIfAborted();
      const target = peers.find(({ deviceId }) => deviceId !== run.deviceId);
      if (!target) return null;

      const transferId = crypto.randomUUID();
      queueId = useTransferStore.getState().startTransfer({
        id: transferId, sha256: options.sha256, name: options.name ?? options.sha256,
        documentId: options.documentId, direction: 'download', channel: 'p2p', loadedBytes: 0, totalBytes: 0,
      });
      session = this.createSession(run, transferId, target.deviceId);
      const channel = session.peer.createDataChannel(channelLabel, { ordered: true });
      received = await this.receiveBlob(session, channel, options, queueId);
      if (received) {
        useTransferStore.getState().completeTransfer(queueId);
        this.notifyLocalBlobsChanged();
      }
      return received;
    } catch {
      return null;
    } finally {
      session?.controller.abort();
      if (queueId && !received) useTransferStore.getState().removeTransfer(queueId);
    }
  }

  private async initialize(run: Run): Promise<void> {
    const deviceId = await this.deps.getDeviceId();
    if (run.controller.signal.aborted) return;
    run.deviceId = deviceId;
    run.heartbeat = setInterval(() => { void this.publishPresence(run); }, this.deps.presenceIntervalMs);
    await this.publishPresence(run);
    void this.poll(run, deviceId);
  }

  private publishPresence(run: Run): Promise<void> {
    run.presenceDirty = true;
    run.presence ??= this.flushPresence(run).finally(() => { run.presence = undefined; });
    return run.presence;
  }

  private async flushPresence(run: Run): Promise<void> {
    const signal = run.controller.signal;
    while (run.presenceDirty && !signal.aborted) {
      run.presenceDirty = false;
      try {
        const hashes = await this.deps.listLocalBlobHashes();
        signal.throwIfAborted();
        const { peers } = await run.client.p2pPresence({
          deviceId: run.deviceId!, label: run.options.label?.slice(0, 128), capabilities: ['seeder'],
          availableBlobs: hashes.filter((hash) => blobHashPattern.test(hash)).slice(0, 10_000),
        }, signal);
        if (!signal.aborted) {
          useTransferStore.getState().setOnlinePeers(peers.length, peers.flatMap(({ label }) => label ? [label] : []));
        }
      } catch {
        if (!signal.aborted) useTransferStore.getState().setOnlinePeers(0);
      }
    }
  }

  private async poll(run: Run, deviceId: string): Promise<void> {
    const signal = run.controller.signal;
    while (!signal.aborted) {
      try {
        const started = Date.now();
        const { messages } = await run.client.p2pPoll(deviceId, POLL_TIMEOUT_SECONDS, signal);
        if (signal.aborted) return;
        for (const message of messages) this.dispatch(run, message);
        if (!messages.length && Date.now() - started < 100) await wait(100, signal);
      } catch {
        await wait(1_000, signal);
      }
    }
  }

  private dispatch(run: Run, message: P2PSignalMessage): void {
    const { fromDeviceId, toDeviceId, type } = message;
    if (toDeviceId !== run.deviceId || fromDeviceId === run.deviceId) return;
    const payload = asRecord(message.payload);
    if (!payload) return;
    const { transferId, sha256, sdp } = payload;
    if (type === 'blob-query') {
      if (typeof sha256 === 'string' && blobHashPattern.test(sha256)) {
        void this.deps.readLocalBlob(sha256).then((blob) => {
          if (blob && !run.controller.signal.aborted) {
            return this.signal(run, fromDeviceId, 'blob-have', { sha256 }, run.controller.signal);
          }
        }).catch(() => undefined);
      }
      return;
    }
    // Discovery uses the presence index, so an unsolicited blob-have needs no action.
    if (typeof transferId !== 'string') return;
    const key = this.sessionKey(transferId, fromDeviceId);
    const session = this.sessions.get(key);
    if (type === 'offer' && !session && typeof sha256 === 'string' && blobHashPattern.test(sha256)) {
      const offer = description(sdp, 'offer');
      if (offer) void this.seed(run, transferId, fromDeviceId, sha256, offer).catch(() => undefined);
    } else if (type === 'answer' && session) {
      const answer = description(sdp, 'answer');
      if (answer) void this.setRemoteDescription(session, answer).catch(() => session.controller.abort());
    } else if (type === 'ice' && session && asRecord(payload.candidate)) {
      const candidate = payload.candidate as RTCIceCandidateInit;
      if (!session.remoteReady) session.incomingIce.push(candidate);
      else void session.peer.addIceCandidate(candidate).catch(() => undefined);
    }
  }

  private sessionKey(transferId: string, remoteId: string): string {
    return JSON.stringify([remoteId, transferId]);
  }

  private createSession(run: Run, transferId: string, remoteId: string): PeerSession {
    const peer = this.deps.createPeerConnection({ iceServers: run.options.iceServers ?? defaultIceServers });
    const controller = new AbortController();
    const session: PeerSession = {
      run, peer, controller, transferId, remoteId, incomingIce: [], outgoingIce: [], descriptionSent: false, remoteReady: false,
    };
    const key = this.sessionKey(transferId, remoteId);
    this.sessions.set(key, session);
    controller.signal.addEventListener('abort', () => {
      this.sessions.delete(key);
      peer.onicecandidate = null;
      peer.onconnectionstatechange = null;
      peer.close();
    }, { once: true });
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed') controller.abort();
    };
    peer.onicecandidate = ({ candidate }) => {
      if (!candidate || controller.signal.aborted) return;
      const value = candidate.toJSON();
      if (session.descriptionSent) this.sendIce(session, value);
      else session.outgoingIce.push(value);
    };
    return session;
  }

  private signal(run: Run, remoteId: string, type: P2PSignalType, payload: unknown, signal: AbortSignal) {
    return run.client.p2pSignal({ fromDeviceId: run.deviceId!, toDeviceId: remoteId, type, payload }, signal);
  }

  private sendIce(session: PeerSession, candidate: RTCIceCandidateInit): void {
    const { run, remoteId, transferId, controller } = session;
    void this.signal(run, remoteId, 'ice', { transferId, candidate }, controller.signal).catch(() => undefined);
  }

  private async sendDescription(session: PeerSession, local: RTCSessionDescriptionInit, sha256?: string): Promise<void> {
    const { peer, run, remoteId, transferId, controller } = session;
    await peer.setLocalDescription(local);
    controller.signal.throwIfAborted();
    const type = local.type === 'offer' ? 'offer' : 'answer';
    const { delivered } = await this.signal(run, remoteId, type, {
      transferId, sha256, sdp: peer.localDescription?.sdp ?? local.sdp,
    }, controller.signal);
    if (delivered === 0) throw new Error('P2P peer is unavailable');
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

  private async seed(run: Run, transferId: string, remoteId: string, sha256: string, offer: RTCSessionDescriptionInit) {
    const session = this.createSession(run, transferId, remoteId);
    const { peer, controller } = session;
    const signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(), this.deps.handshakeTimeoutMs);
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    try {
      const blob = await this.deps.readLocalBlob(sha256);
      if (!blob || blob.size > maxBlobBytes || signal.aborted) {
        controller.abort();
        return;
      }
      peer.ondatachannel = ({ channel }) => {
        if (channel.label !== channelLabel) {
          channel.close();
          return;
        }
        peer.ondatachannel = null;
        channel.bufferedAmountLowThreshold = this.deps.bufferedAmountLowThreshold;
        const stream = () => {
          clearTimeout(timeout);
          void this.streamBlob(session, channel, sha256, blob).catch(() => controller.abort());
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

  private async streamBlob(session: PeerSession, channel: RTCDataChannel, sha256: string, blob: Blob): Promise<void> {
    const { transferId, controller, peer } = session;
    const signal = controller.signal;
    const limit = peer.sctp?.maxMessageSize || Infinity;
    const chunkSize = Math.min(this.deps.chunkSize, limit);
    await streamP2PBlob(channel, signal, transferId, sha256, blob, chunkSize, this.deps.maxBufferedAmount);
    const timeout = setTimeout(() => controller.abort(), this.deps.handshakeTimeoutMs);
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    channel.close();
  }

  private async receiveBlob(
    session: PeerSession, channel: RTCDataChannel, options: P2PFetchOptions, queueId: string,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    const { controller, peer, transferId } = session;
    const { sha256, signal } = options;
    const result = receiveP2PBlob({
      channel, controller, transferId, sha256, signal, handshakeTimeoutMs: this.deps.handshakeTimeoutMs,
      onProgress(loaded, total) {
        useTransferStore.getState().updateTransferProgress(queueId, { loadedBytes: loaded, totalBytes: total });
        try { options.onProgress?.({ loaded, total, percent: total === 0 ? 100 : loaded / total * 100 }); } catch { /* Observer only. */ }
      },
      onVerifying() { peer.onconnectionstatechange = null; },
      writeLocalBlob: (hash, blob) => this.deps.writeLocalBlob(hash, blob),
    });
    if (!controller.signal.aborted) {
      void peer.createOffer().then((offer) => this.sendDescription(session, offer, sha256)).catch(() => controller.abort());
    }
    const received = await result;
    return received.status === 'verified' ? received.bytes : null;
  }
}

export const p2pTransferManager = new P2PTransferManager();
