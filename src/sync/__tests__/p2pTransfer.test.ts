import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { useTransferStore } from '../../store/transferStore';
import {
  P2P_CHUNK_SIZE, P2P_HANDSHAKE_TIMEOUT_MS, P2PTransferManager, POLL_TIMEOUT_SECONDS,
} from '../p2pTransfer';
import type { BlobDownloadProgress, P2PPresenceRequest, P2PSignalMessage, P2PSignalRequest } from '../syncClient';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-token' };

function signalingServer() {
  const presence = new Map<string, P2PPresenceRequest>();
  const inboxes = new Map<string, P2PSignalMessage[]>();
  const polls = new Map<string, (messages: P2PSignalMessage[]) => void>();
  const signals: P2PSignalMessage[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const deviceId = url.searchParams.get('deviceId');
    const hasBlob = url.searchParams.get('hasBlob');
    const peers = (self: string | null) => [...presence.values()]
      .filter((peer) => peer.deviceId !== self && (!hasBlob || peer.availableBlobs.includes(hasBlob)))
      .map(({ deviceId, label, capabilities, availableBlobs }) => ({
        deviceId, label, capabilities, blobCount: availableBlobs.length, lastSeenAt: Date.now(),
      }));
    switch (url.pathname) {
      case '/api/p2p/presence': {
        const payload = JSON.parse(String(init?.body)) as P2PPresenceRequest;
        presence.set(payload.deviceId, payload);
        return Response.json({ deviceId: payload.deviceId, peers: peers(payload.deviceId), ttlSeconds: 45 });
      }
      case '/api/p2p/peers':
        return Response.json({ peers: peers(deviceId) });
      case '/api/p2p/signal': {
        const body = JSON.parse(String(init?.body)) as P2PSignalRequest;
        const toDeviceId = body.toDeviceId!;
        const message = { ...body, toDeviceId, messageId: String(signals.length + 1) };
        signals.push(message);
        if (!presence.has(toDeviceId)) return Response.json({ delivered: 0, recipients: [], messageId: message.messageId });
        const poll = polls.get(toDeviceId);
        if (poll) poll([message]);
        else inboxes.set(toDeviceId, [...(inboxes.get(toDeviceId) ?? []), message]);
        return Response.json({ delivered: 1, recipients: [toDeviceId], messageId: message.messageId });
      }
      case '/api/p2p/signal/poll': {
        if (url.searchParams.get('timeout') !== String(POLL_TIMEOUT_SECONDS) || polls.has(deviceId!)) {
          throw new Error('Unexpected polling configuration');
        }
        const queued = inboxes.get(deviceId!);
        if (queued?.length) {
          inboxes.delete(deviceId!);
          return Response.json({ messages: queued });
        }
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const clear = () => {
            polls.delete(deviceId!);
            signal?.removeEventListener('abort', abort);
          };
          const abort = () => {
            clear();
            reject(signal?.reason);
          };
          polls.set(deviceId!, (messages) => {
            clear();
            resolve(Response.json({ messages }));
          });
          signal?.addEventListener('abort', abort, { once: true });
          if (signal?.aborted) abort();
        });
      }
      default:
        throw new Error(`Unexpected route: ${url.pathname}`);
    }
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, polls, presence, signals };
}

class MockChannel extends EventTarget {
  readonly label = 'inkos-blob';
  binaryType = 'arraybuffer';
  readyState: RTCDataChannelState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly sent: Array<string | ArrayBuffer> = [];
  private readonly pending: Array<string | ArrayBuffer> = [];
  remote?: MockChannel;

  constructor(public autoDrain: boolean) { super(); }

  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  send(data: string | ArrayBuffer) {
    if (this.readyState !== 'open') throw new Error('Channel is closed');
    this.sent.push(data);
    this.bufferedAmount += typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength;
    this.pending.push(data);
    if (this.autoDrain) queueMicrotask(() => this.drain());
  }

  drain() {
    const previous = this.bufferedAmount;
    this.bufferedAmount = 0;
    for (const data of this.pending.splice(0)) this.remote?.dispatchEvent(new MessageEvent('message', { data }));
    if (previous > this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'));
  }

  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
    this.remote?.close();
  }
}

function peerPair({ connect = true, autoDrain = true } = {}) {
  const leecherChannel = new MockChannel(true);
  const seederChannel = new MockChannel(autoDrain);
  leecherChannel.remote = seederChannel;
  seederChannel.remote = leecherChannel;
  const mockPeer = (side: 'seeder' | 'leecher') => ({
    connectionState: 'new',
    localDescription: undefined as RTCSessionDescriptionInit | undefined,
    ondatachannel: undefined as ((event: { channel: MockChannel }) => void) | undefined,
    onicecandidate: undefined as ((event: { candidate: { toJSON: () => RTCIceCandidateInit } }) => void) | undefined,
    createDataChannel: vi.fn(() => leecherChannel),
    createOffer: async () => ({ type: 'offer', sdp: 'mock-offer' }),
    createAnswer: async () => ({ type: 'answer', sdp: 'mock-answer' }),
    setRemoteDescription: vi.fn(async (description: RTCSessionDescriptionInit) => {
      if (description.type === 'answer' && connect) {
        seederPeer.ondatachannel?.({ channel: seederChannel });
        leecherChannel.open();
        seederChannel.open();
      }
    }),
    addIceCandidate: vi.fn(async () => undefined),
    setLocalDescription: vi.fn(async function (this: { localDescription?: RTCSessionDescriptionInit }, description) {
      this.localDescription = description;
      const peer = side === 'seeder' ? seederPeer : leecherPeer;
      peer.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: `mock-${side}` }) } });
    }),
    close: vi.fn(() => (side === 'seeder' ? seederChannel : leecherChannel).close()),
  });
  const seederPeer: ReturnType<typeof mockPeer> = mockPeer('seeder');
  const leecherPeer: ReturnType<typeof mockPeer> = mockPeer('leecher');
  return { seederPeer, leecherPeer, seederChannel };
}

async function fixture(options?: Parameters<typeof peerPair>[0]) {
  const bytes = new Uint8Array(P2P_CHUNK_SIZE * 3 + 7).fill(13);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const api = signalingServer();
  const rtc = peerPair(options);
  const createSeederConnection = vi.fn(() => rtc.seederPeer as unknown as RTCPeerConnection);
  const createLeecherConnection = vi.fn(() => rtc.leecherPeer as unknown as RTCPeerConnection);
  const writeLocalBlob = vi.fn((sha256: string, blob: Blob) => inkDb.blobs.put({ sha256, blob }));
  const seeder = new P2PTransferManager({
    getDeviceId: async () => 'seeder', createPeerConnection: createSeederConnection,
    readLocalBlob: async (hash) => hash === sha256 ? blob : undefined, listLocalBlobHashes: async () => [sha256],
    maxBufferedAmount: P2P_CHUNK_SIZE, bufferedAmountLowThreshold: P2P_CHUNK_SIZE / 2,
  });
  const leecher = new P2PTransferManager({
    getDeviceId: async () => 'leecher', createPeerConnection: createLeecherConnection, writeLocalBlob,
  });
  managers.push(seeder, leecher);
  await seeder.start(config, { label: 'Seeder' });
  return { bytes, sha256, api, rtc, seeder, leecher, writeLocalBlob, createLeecherConnection };
}

const managers: P2PTransferManager[] = [];

beforeEach(async () => { await inkDb.open(); });

afterEach(async () => {
  managers.splice(0).forEach((manager) => manager.stop());
  useTransferStore.getState().resetTransferStore();
  vi.unstubAllGlobals();
  await inkDb.delete();
});

describe('P2PTransferManager', () => {
  it('streams verified bytes with 64 KiB chunks and resumes on bufferedamountlow', async () => {
    const { bytes, sha256, api, rtc, leecher, createLeecherConnection } = await fixture({ autoDrain: false });
    const onProgress = vi.fn<(progress: BlobDownloadProgress) => void>();
    const iceServers = [{ urls: 'stun:stun.example.test:3478' }];
    const result = leecher.fetchBlobFromPeer(config, { sha256, name: 'Paper', documentId: 'doc', onProgress, iceServers });

    await vi.waitFor(() => expect(rtc.seederChannel.sent).toHaveLength(2));
    expect(rtc.seederChannel.bufferedAmount).toBeGreaterThanOrEqual(P2P_CHUNK_SIZE);
    expect(onProgress).not.toHaveBeenCalled();
    expect(useTransferStore.getState()).toMatchObject({ onlinePeers: 1, onlinePeerLabels: ['Seeder'] });
    await leecher.start(config);
    expect(api.polls.size).toBe(2);

    rtc.seederChannel.autoDrain = true;
    rtc.seederChannel.drain();
    expect(await result).toEqual(bytes);
    expect(rtc.seederChannel.sent.filter((frame) => frame instanceof ArrayBuffer).map((frame) => frame.byteLength))
      .toEqual([P2P_CHUNK_SIZE, P2P_CHUNK_SIZE, P2P_CHUNK_SIZE, 7]);
    expect(onProgress.mock.calls.map(([{ loaded }]) => loaded)).toEqual([0, P2P_CHUNK_SIZE, 2 * P2P_CHUNK_SIZE, 3 * P2P_CHUNK_SIZE, bytes.length]);
    expect(createLeecherConnection).toHaveBeenCalledWith({ iceServers });
    expect(rtc.leecherPeer.createDataChannel).toHaveBeenCalledWith('inkos-blob', { ordered: true });
    expect(rtc.leecherPeer.addIceCandidate).toHaveBeenCalledWith({ candidate: 'mock-seeder' });
    expect(rtc.seederPeer.addIceCandidate).toHaveBeenCalledWith({ candidate: 'mock-leecher' });
    expect(api.signals.map(({ type }) => type)).toEqual(expect.arrayContaining(['offer', 'answer', 'ice']));
    const cached = await inkDb.blobs.get(sha256);
    expect(cached?.blob.type).toBe('application/pdf');
    expect(await cached?.blob.arrayBuffer()).toEqual(bytes.buffer);
    expect(Object.values(useTransferStore.getState().items)).toEqual([expect.objectContaining({
      channel: 'p2p', status: 'done', direction: 'download', name: 'Paper', documentId: 'doc',
      loadedBytes: bytes.length, totalBytes: bytes.length,
    })]);
    await vi.waitFor(() => expect(api.presence.get('leecher')?.availableBlobs).toContain(sha256));
    expect(rtc.leecherPeer.close).toHaveBeenCalledOnce();
    expect(rtc.seederPeer.close).toHaveBeenCalledOnce();
  });

  it('discards corrupt bytes without writing to IndexedDB or leaving a failed transfer', async () => {
    const { sha256, rtc, leecher, writeLocalBlob } = await fixture();
    const send = rtc.seederChannel.send.bind(rtc.seederChannel);
    vi.spyOn(rtc.seederChannel, 'send').mockImplementation((frame) => {
      if (frame instanceof ArrayBuffer) new Uint8Array(frame)[0] = 9;
      send(frame);
    });

    expect(await leecher.fetchBlobFromPeer(config, { sha256 })).toBeNull();
    expect(writeLocalBlob).not.toHaveBeenCalled();
    expect(await inkDb.blobs.get(sha256)).toBeUndefined();
    expect(useTransferStore.getState().items).toEqual({});
    expect(rtc.leecherPeer.close).toHaveBeenCalledOnce();
  });

  it('closes both failed handshakes and removes the attempt at 2.5 seconds', async () => {
    const { sha256, api, rtc, leecher, writeLocalBlob } = await fixture({ connect: false });
    await leecher.start(config);
    const startedAt = performance.now();
    const result = leecher.fetchBlobFromPeer(config, { sha256 });
    await vi.waitFor(() => expect(api.signals.some(({ type }) => type === 'answer')).toBe(true));
    expect(Object.values(useTransferStore.getState().items)).toEqual([expect.objectContaining({ status: 'active', channel: 'p2p' })]);

    expect(await result).toBeNull();
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(P2P_HANDSHAKE_TIMEOUT_MS - 5);
    expect(useTransferStore.getState().items).toEqual({});
    expect(writeLocalBlob).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(rtc.seederPeer.close).toHaveBeenCalledOnce());
    expect(rtc.leecherPeer.close).toHaveBeenCalledOnce();
    leecher.stop();
    expect(api.polls.has('leecher')).toBe(false);
    expect(useTransferStore.getState().onlinePeers).toBe(0);
  });

  it('returns immediately when discovery yields no peer for the hash', async () => {
    const { leecher, createLeecherConnection } = await fixture();
    expect(await leecher.fetchBlobFromPeer(config, { sha256: 'a'.repeat(64) })).toBeNull();
    expect(createLeecherConnection).not.toHaveBeenCalled();
    expect(useTransferStore.getState().items).toEqual({});
  });
});
