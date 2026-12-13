import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import type { ShareBootstrap } from '../collabClient';
import { fetchShareBundle, readShareBundleMetrics, resetShareBundleMetrics } from '../shareBundle';
import type { RemoteOperation } from '../syncClient';

const serverUrl = 'https://sync.example.test';
const bundlePath = '/api/share/snapshot-token/bundle';
const token = 'snapshot-token';
const sessionToken = 'unlocked';
const chunkBytes = 64 * 1024;
const workspace = newDocument('board', '共享工作区', 'shared-board');
const snapshot: ShareBootstrap = {
  share: { id: 'share', workspaceId: workspace.id, permission: 'view', allowMathOcr: false,
    hasPassword: true, expiresAt: null, activeCount: 0 },
  cursor: 10, workspace, documents: [workspace], strokes: [], notes: [], clips: [],
  images: [], spatialLinks: [], blobHashes: [], participants: [],
};
const stroke: RemoteOperation = {
  action: 'put', collection: 'strokes', cursor: 12, documentId: workspace.id,
  entityId: 'ink', opId: 'new-ink', timestamp: 123, value: { points: [{ x: 1, y: 2 }] },
};
const note: RemoteOperation = {
  action: 'put', collection: 'notes', cursor: 14, documentId: workspace.id,
  entityId: 'note', opId: 'new-note', timestamp: 125, value: { content: '笔记'.repeat(12_000) },
};

async function split(text: string, size = chunkBytes) {
  const bytes = new TextEncoder().encode(text);
  const chunks = new Map<string, ArrayBuffer>();
  const hashes: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += size) {
    const part = bytes.slice(offset, offset + size);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', part));
    const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    hashes.push(hash);
    chunks.set(hash, part.buffer);
  }
  return { bytes: bytes.byteLength, hashes, chunks };
}

async function bundle(content: ShareBootstrap, operations: RemoteOperation[], size = chunkBytes, encoding = 'identity') {
  const [snapshots, increments] = await Promise.all([
    split(JSON.stringify(content), size), split(operations.map((operation) => `${JSON.stringify(operation)}\n`).join(''), size),
  ]);
  const manifest = {
    shareId: content.share.id, workspaceId: content.workspace.id, cursor: 20,
    snapshotChunks: snapshots.hashes, opChunks: increments.hashes,
    snapshotBytes: snapshots.bytes, opBytes: increments.bytes, encoding, chunkBytes: size, createdAt: 100,
  };
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    expect(url.searchParams.get('encoding')).toBe(url.pathname === bundlePath ? 'gzip' : manifest.encoding);
    expect(new Headers(init?.headers).get('X-InkOS-Share-Token')).toBe(token);
    expect(new Headers(init?.headers).get('X-InkOS-Share-Session')).toBe(sessionToken);
    if (url.pathname === bundlePath) return Response.json(manifest);
    const hash = url.pathname.split('/').at(-1) ?? '';
    const chunk = snapshots.chunks.get(hash) ?? increments.chunks.get(hash);
    if (!chunk) throw new Error(`Unexpected request ${input}`);
    return new Response(chunk);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, manifest };
}

describe('fetchShareBundle', () => {
  beforeEach(() => {
    const entries = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      get length() { return entries.size; },
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
      key: (index: number) => [...entries.keys()][index] ?? null,
    });
    resetShareBundleMetrics();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetShareBundleMetrics();
  });

  it('decodes ordered identity chunks and applies completed operations after the snapshot', async () => {
    const largeWorkspace = { ...workspace, title: '共享工作区'.repeat(5_000) };
    const content = { ...snapshot, workspace: largeWorkspace, documents: [largeWorkspace] };
    const { fetchMock, manifest } = await bundle(content, [stroke, note]);
    expect(manifest.snapshotChunks).toHaveLength(3);
    expect(manifest.opChunks).toHaveLength(2);

    const onSnapshot = vi.fn(async (value: ShareBootstrap) => {
      expect(value).toEqual(content);
      expect(fetchMock).toHaveBeenCalledTimes(1 + manifest.snapshotChunks.length);
    });
    const onIncremental = vi.fn(async (_operations: RemoteOperation[]) => {
      expect(onSnapshot).toHaveBeenCalledOnce();
    });
    await expect(fetchShareBundle(serverUrl, token, sessionToken, undefined, { onSnapshot, onIncremental }))
      .resolves.toEqual({ cursor: 20, source: 'bundle' });
    expect(onIncremental.mock.calls).toEqual([[[stroke]], [[note]]]);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      bundlePath, ...[...manifest.snapshotChunks, ...manifest.opChunks].map((hash) => `${bundlePath}/chunk/${hash}`),
    ]);

    const metrics = readShareBundleMetrics();
    expect(metrics?.t0).toEqual(expect.any(Number));
    expect(metrics?.snapshotReadyMs).toBeGreaterThanOrEqual(0);
    expect(metrics?.firstInkMs).toBeGreaterThanOrEqual(metrics?.snapshotReadyMs ?? Infinity);
    resetShareBundleMetrics();
    expect(readShareBundleMetrics()).toBeUndefined();
  });

  it('reads gzip chunks with a 1 MiB boundary and gives the manifest 60 seconds', async () => {
    const content = { ...snapshot, workspace: { ...workspace, title: 'a'.repeat(1_100_000) } };
    const { manifest } = await bundle(content, [stroke], 1_048_576, 'gzip');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const callbacks = { onSnapshot: vi.fn(), onIncremental: vi.fn() };
    await expect(fetchShareBundle(serverUrl, token, sessionToken, undefined, callbacks))
      .resolves.toEqual({ cursor: 20, source: 'bundle' });
    expect(manifest.snapshotChunks.length).toBeGreaterThan(1);
    expect(callbacks.onSnapshot).toHaveBeenCalledWith(content);
    expect(callbacks.onIncremental).toHaveBeenCalledWith([stroke]);
    expect(timers.mock.calls[0][1]).toBe(60_000);
    expect(timers.mock.calls.slice(1).every(([, timeout]) => timeout === 30_000)).toBe(true);
  });

  it('authorizes a warm cache hit with the manifest and only downloads increment chunks', async () => {
    const { fetchMock, manifest } = await bundle(snapshot, [stroke]);
    const onSnapshot = vi.fn();
    const callbacks = { onSnapshot, onIncremental: vi.fn() };
    await fetchShareBundle(serverUrl, token, sessionToken, undefined, callbacks);
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.key(0)).toContain(`${token}:${manifest.snapshotChunks[0]}`);
    fetchMock.mockClear();

    await fetchShareBundle(serverUrl, token, sessionToken, undefined, callbacks);
    expect(onSnapshot.mock.calls).toEqual([[snapshot], [snapshot]]);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      bundlePath, `${bundlePath}/chunk/${manifest.opChunks[0]}`,
    ]);
  });

  it('calls the original bootstrap route when the manifest is unavailable', async () => {
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (new URL(input).pathname === bundlePath) return new Response(null, { status: 404 });
      expect(new URL(input).pathname).toBe('/api/share/snapshot-token/bootstrap');
      expect(new Headers(init?.headers).get('X-InkOS-Share-Session')).toBe(sessionToken);
      return Response.json(snapshot);
    });
    vi.stubGlobal('fetch', fetchMock);
    const callbacks = { onSnapshot: vi.fn(), onIncremental: vi.fn() };

    await expect(fetchShareBundle(serverUrl, token, sessionToken, undefined, callbacks))
      .resolves.toEqual({ cursor: 10, source: 'bootstrap' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(callbacks.onSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(callbacks.onIncremental).not.toHaveBeenCalled();
    expect(readShareBundleMetrics()?.firstInkMs).toBeUndefined();
  });

  it('replaces a partial bundle with a fresh bootstrap when an increment is corrupt', async () => {
    const { fetchMock, manifest } = await bundle(snapshot, [stroke, note]);
    const fullSnapshot = { ...snapshot, cursor: 21 };
    const validResponse = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(input).pathname;
      if (path.endsWith('/bootstrap')) return Response.json(fullSnapshot);
      if (path.endsWith(`/chunk/${manifest.opChunks[1]}`)) return new Response(new Uint8Array(manifest.opBytes - chunkBytes));
      return validResponse(input, init);
    });
    const callbacks = { onSnapshot: vi.fn(), onIncremental: vi.fn() };
    await expect(fetchShareBundle(serverUrl, token, sessionToken, undefined, callbacks))
      .resolves.toEqual({ cursor: 21, source: 'bootstrap' });
    expect(callbacks.onSnapshot.mock.calls).toEqual([[snapshot], [fullSnapshot]]);
    expect(callbacks.onIncremental).toHaveBeenCalledExactlyOnceWith([stroke]);
  });

  it('propagates an aborted join without loading another snapshot', async () => {
    const { fetchMock } = await bundle(snapshot, [stroke]);
    const controller = new AbortController();
    const cancellation = new Error('Room changed');
    const callbacks = { onSnapshot: () => controller.abort(cancellation), onIncremental: vi.fn() };

    await expect(fetchShareBundle(serverUrl, token, sessionToken, controller.signal, callbacks)).rejects.toBe(cancellation);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(callbacks.onIncremental).not.toHaveBeenCalled();
  });
});
