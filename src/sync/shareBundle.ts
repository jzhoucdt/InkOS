import { sha256Bytes } from '../utils/folderDropImport';
import { fetchShareBootstrap, SHARE_BOOTSTRAP_TIMEOUT_MS, type ShareBootstrap } from './collabClient';
import { getAbortReason, withRequestTimeout } from './requestTimeout';
import { normalizeSyncUrl, type RemoteOperation } from './syncClient';

const SHARE_BUNDLE_CHUNK_BYTES = 64 * 1024;
export const SHARE_BUNDLE_CACHE_BYTES = 2 * 1024 * 1024;
const SNAPSHOT_CHUNK_CONCURRENCY = 6;
const cachePrefix = 'inkos:share-bundle:';
const sha256Pattern = /^[0-9a-f]{64}$/;

interface ShareBundleManifest {
  shareId: string;
  workspaceId: string;
  cursor: number;
  snapshotChunks: string[];
  opChunks: string[];
  snapshotBytes: number;
  opBytes: number;
  encoding: 'identity' | 'gzip';
  chunkBytes?: number;
  createdAt: number;
}

interface ShareBundleCallbacks {
  onSnapshot(snapshot: ShareBootstrap): void | Promise<void>;
  onIncremental(ops: RemoteOperation[]): void | Promise<void>;
}

export interface ShareBundleResult {
  cursor: number;
  source: 'bundle' | 'bootstrap';
}

export interface ShareBundleMetrics {
  t0: number;
  snapshotReadyMs?: number;
  firstInkMs?: number;
}

let latestMetrics: ShareBundleMetrics | undefined;

export function readShareBundleMetrics(): ShareBundleMetrics | undefined {
  return latestMetrics && { ...latestMetrics };
}

export function resetShareBundleMetrics(): void {
  latestMetrics = undefined;
}

function validSegment(hashes: string[], bytes: number, chunkBytes: number): boolean {
  return Number.isSafeInteger(bytes) && bytes >= 0 && Array.isArray(hashes) &&
    hashes.length === Math.ceil(bytes / chunkBytes) &&
    hashes.every((hash) => typeof hash === 'string' && sha256Pattern.test(hash));
}

function parseSnapshot(text: string, manifest: ShareBundleManifest): ShareBootstrap {
  const snapshot = JSON.parse(text) as ShareBootstrap;
  if (snapshot?.share?.id !== manifest.shareId || snapshot.workspace?.id !== manifest.workspaceId ||
      !Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < 0 || snapshot.cursor > manifest.cursor ||
      !Array.isArray(snapshot.documents) || !Array.isArray(snapshot.strokes) || !Array.isArray(snapshot.notes) ||
      !Array.isArray(snapshot.clips) || !Array.isArray(snapshot.images) || !Array.isArray(snapshot.spatialLinks) ||
      !Array.isArray(snapshot.blobHashes) || !Array.isArray(snapshot.participants)) {
    throw new Error('分享快照无效');
  }
  return snapshot;
}

function readCachedSnapshot(key: string, manifest: ShareBundleManifest): ShareBootstrap | undefined {
  try {
    const text = globalThis.sessionStorage?.getItem(key);
    return text ? parseSnapshot(text, manifest) : undefined;
  } catch {
    return undefined;
  }
}

function cacheSnapshot(key: string, text: string): void {
  // Bound this cache's combined UTF-16 storage, even when other features leave quota available.
  let bytes = 2 * (key.length + text.length);
  if (bytes > SHARE_BUNDLE_CACHE_BYTES) return;
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return;
    for (let index = 0; index < storage.length; index++) {
      const storedKey = storage.key(index);
      if (!storedKey?.startsWith(cachePrefix) || storedKey === key) continue;
      bytes += 2 * (storedKey.length + (storage.getItem(storedKey)?.length ?? 0));
      if (bytes > SHARE_BUNDLE_CACHE_BYTES) return;
    }
    storage.setItem(key, text);
  } catch {
    // A full or unavailable session store does not affect the current share.
  }
}

type BundlePart = { snapshot: ShareBootstrap } | { operations: RemoteOperation[] };

async function* readBundleParts(serverUrl: string, token: string, sessionToken: string | undefined,
  signal: AbortSignal | undefined): AsyncGenerator<BundlePart, ShareBundleResult> {
  try {
    const base = `${normalizeSyncUrl(serverUrl)}/api/share/${encodeURIComponent(token)}/bundle`;
    const headers = new Headers({ 'X-InkOS-Share-Token': token });
    if (sessionToken) headers.set('X-InkOS-Share-Session', sessionToken);
    const request = <T>(path: string, cache: RequestCache, read: (response: Response) => Promise<T>, encoding: string, timeoutMs: number) =>
      withRequestTimeout(signal, async (requestSignal) => {
        const response = await fetch(`${base}${path}?encoding=${encoding}`, {
          headers, signal: requestSignal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache,
        });
        if (!response.ok) throw new Error(`分享分片请求失败（${response.status}）`);
        return read(response);
      }, timeoutMs);

    const manifest = await request('', 'no-store', (response) => response.json() as Promise<ShareBundleManifest>, 'gzip', SHARE_BOOTSTRAP_TIMEOUT_MS);
    const chunkBytes = manifest.chunkBytes ?? SHARE_BUNDLE_CHUNK_BYTES;
    if ((manifest?.encoding !== 'identity' && manifest?.encoding !== 'gzip') ||
        !Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || typeof manifest.shareId !== 'string' ||
        typeof manifest.workspaceId !== 'string' || !Number.isSafeInteger(manifest.cursor) || manifest.cursor < 0 ||
        !validSegment(manifest.snapshotChunks, manifest.snapshotBytes, chunkBytes) || !manifest.snapshotBytes ||
        !validSegment(manifest.opChunks, manifest.opBytes, chunkBytes)) {
      throw new Error('分享清单无效');
    }

    async function* readChunks(hashes: string[], totalBytes: number, concurrency = 1): AsyncGenerator<string> {
      async function readChunk(hash: string, index: number) {
        const bytes = await request(`/chunk/${hash}`, 'default', (response) => response.arrayBuffer(), manifest.encoding, 30_000);
        if (bytes.byteLength !== Math.min(totalBytes - index * chunkBytes, chunkBytes) ||
            await sha256Bytes(bytes) !== hash) throw new Error('分享分片校验失败');
        return bytes;
      }

      const decoder = new TextDecoder('utf-8', { fatal: true });
      for (let start = 0; start < hashes.length; start += concurrency) {
        const batch = await Promise.all(hashes.slice(start, start + concurrency)
          .map((hash, offset) => readChunk(hash, start + offset)));
        if (signal?.aborted) throw getAbortReason(signal);
        for (const bytes of batch) yield decoder.decode(bytes, { stream: true });
      }
      decoder.decode();
    }

    const snapshotHash = manifest.snapshotChunks.length === 1 ? manifest.snapshotChunks[0]
      : await sha256Bytes(new TextEncoder().encode(manifest.snapshotChunks.join('')).buffer);
    // The manifest request authorizes every cache hit, including password-protected shares.
    const cacheKey = `${cachePrefix}${token}:${snapshotHash}`;
    let snapshot = readCachedSnapshot(cacheKey, manifest);
    let snapshotText = '';
    if (!snapshot) {
      const parts: string[] = [];
      for await (const part of readChunks(manifest.snapshotChunks, manifest.snapshotBytes, SNAPSHOT_CHUNK_CONCURRENCY)) {
        parts.push(part);
      }
      snapshotText = parts.join('');
      snapshot = parseSnapshot(snapshotText, manifest);
    }
    const snapshotCursor = snapshot.cursor;
    if (signal?.aborted) throw getAbortReason(signal);
    yield { snapshot };
    if (snapshotText && !signal?.aborted) cacheSnapshot(cacheKey, snapshotText);

    let cursor = snapshotCursor;
    let pending = '';
    for await (const part of readChunks(manifest.opChunks, manifest.opBytes)) {
      const lines = (pending + part).split('\n');
      pending = lines.pop() ?? '';
      if (!lines.length) continue;
      const operations = lines.map((line) => {
        const operation = JSON.parse(line) as RemoteOperation;
        if (!Number.isSafeInteger(operation?.cursor) || operation.cursor <= cursor || operation.cursor > manifest.cursor ||
            typeof operation.opId !== 'string' || typeof operation.documentId !== 'string' ||
            typeof operation.collection !== 'string' || typeof operation.entityId !== 'string' ||
            !Number.isFinite(operation.timestamp) || (operation.action !== 'put' && operation.action !== 'delete')) {
          throw new Error('分享增量无效');
        }
        cursor = operation.cursor;
        return operation;
      });
      yield { operations };
    }
    if (pending) throw new Error('分享增量不完整');
    return { cursor: manifest.cursor, source: 'bundle' };
  } catch {
    if (signal?.aborted) throw getAbortReason(signal);
    const snapshot = await fetchShareBootstrap(serverUrl, token, sessionToken, signal);
    if (signal?.aborted) throw getAbortReason(signal);
    const cursor = snapshot.cursor;
    yield { snapshot };
    return { cursor, source: 'bootstrap' };
  }
}

export async function fetchShareBundle(serverUrl: string, token: string, sessionToken: string | undefined,
  signal: AbortSignal | undefined, callbacks: ShareBundleCallbacks): Promise<ShareBundleResult> {
  const metrics: ShareBundleMetrics = { t0: performance.now() };
  latestMetrics = metrics;
  // Keep application callbacks outside the network fallback so local write errors propagate.
  const parts = readBundleParts(serverUrl, token, sessionToken, signal);
  for (let next = await parts.next(); ; next = await parts.next()) {
    if (signal?.aborted) throw getAbortReason(signal);
    if (next.done) return next.value;
    const part = next.value;
    if ('snapshot' in part) {
      metrics.snapshotReadyMs ??= performance.now() - metrics.t0;
      await callbacks.onSnapshot(part.snapshot);
    } else {
      if (metrics.firstInkMs === undefined && part.operations.some(({ action, collection }) =>
        collection === 'strokes' && action === 'put')) metrics.firstInkMs = performance.now() - metrics.t0;
      await callbacks.onIncremental(part.operations);
    }
  }
}
