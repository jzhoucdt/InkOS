import { sha256Bytes } from '../utils/folderDropImport';
import { fetchShareBootstrap, fetchShareSkeleton, SHARE_BOOTSTRAP_TIMEOUT_MS, type ShareBootstrap, type ShareSkeleton } from './collabClient';
import { getAbortReason, withRequestTimeout } from './requestTimeout';
import { normalizeSyncUrl, type RemoteOperation } from './syncClient';
import { setDualShareSessionHeader, setDualShareTokenHeader } from './headers';
import { decodeStrokeFromWire } from './strokeCompactCodec';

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
    const headers = new Headers();
    setDualShareTokenHeader(headers, token);
    if (sessionToken) setDualShareSessionHeader(headers, sessionToken);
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
            !Number.isFinite(operation.timestamp) || (operation.action !== 'put' && operation.action !== 'delete' && operation.action !== 'patch')) {
          throw new Error('分享增量无效');
        }
        cursor = operation.cursor;
        if (operation.collection === 'strokes' && operation.action === 'put' && operation.value && typeof operation.value === 'object') {
          operation.value = decodeStrokeFromWire(operation.value as Record<string, unknown>);
        }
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

export interface ShareTargetChunk {
  targetId: string;
  strokes: Record<string, unknown>[];
  notes: Record<string, unknown>[];
  clips: Record<string, unknown>[];
  images: Record<string, unknown>[];
  docRefs: Record<string, unknown>[];
  pageFrames: Record<string, unknown>[];
}

export interface ShareSkeletonProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface ShareHydrationProgress {
  phase: 'loading' | 'hydrating' | 'synced';
  percent: number;
  loadedBytes: number;
  totalBytes: number;
  loadedTargets: number;
  totalTargets: number;
}

interface ShareSkeletonCallbacks extends ShareBundleCallbacks {
  onSkeleton?(skeleton: ShareSkeleton): void | Promise<void>;
  onStage1Progress?(progress: ShareSkeletonProgress): void;
  onStage2Progress?(progress: ShareHydrationProgress): void;
  onMeta?(meta: unknown): void | Promise<void>;
  onTarget?(target: ShareTargetChunk): void | Promise<void>;
  getPriorityTarget?(): string | undefined;
}

function skeletonBootstrap(skeleton: ShareSkeleton): ShareBootstrap {
  return {
    share: skeleton.share,
    cursor: skeleton.cursor,
    workspace: skeleton.workspace,
    documents: skeleton.documents,
    allowedResourceIds: skeleton.allowedResourceIds,
    participants: skeleton.participants,
    blobHashes: skeleton.blobHashes,
    strokes: [], notes: [], clips: [], images: [], spatialLinks: [], pageFrames: [], docRefs: [],
  };
}

async function readSkeletonChunk(serverUrl: string, token: string, sessionToken: string | undefined,
  hash: string, encoding: string, signal?: AbortSignal): Promise<Uint8Array> {
  return withRequestTimeout(signal, async (requestSignal) => {
    const headers = new Headers();
    setDualShareTokenHeader(headers, token);
    if (sessionToken) setDualShareSessionHeader(headers, sessionToken);
    const url = `${normalizeSyncUrl(serverUrl)}/api/share/${encodeURIComponent(token)}/bundle/chunk/${hash}?encoding=${encoding}`;
    const response = await fetch(url, { headers, signal: requestSignal, credentials: 'omit', redirect: 'error',
      referrerPolicy: 'no-referrer', cache: 'default' });
    if (!response.ok) throw new Error(`Share chunk request failed (${response.status})`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (await sha256Bytes(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) !== hash) {
      throw new Error('Share chunk checksum failed');
    }
    return bytes;
  }, 30_000);
}

function asRows(value: unknown, key: keyof ShareTargetChunk, targetId: string): Record<string, unknown>[] {
  const rows = (value as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is Record<string, unknown> =>
    Boolean(row) && typeof row === 'object' && (row as Record<string, unknown>).targetId === targetId);
}

function parseTargetChunk(bytes: Uint8Array, targetId: string, entityCount: number): ShareTargetChunk {
  const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Record<string, unknown>;
  if (raw.targetId !== targetId) throw new Error('Share target chunk did not match its manifest');
  const target = {
    targetId,
    strokes: asRows(raw, 'strokes', targetId).map((stroke) => decodeStrokeFromWire(stroke) as unknown as Record<string, unknown>),
    notes: asRows(raw, 'notes', targetId), clips: asRows(raw, 'clips', targetId), images: asRows(raw, 'images', targetId),
    docRefs: asRows(raw, 'docRefs', targetId), pageFrames: asRows(raw, 'pageFrames', targetId),
  };
  const parsedCount = target.strokes.length + target.notes.length + target.clips.length + target.images.length +
    target.docRefs.length + target.pageFrames.length;
  if (parsedCount !== entityCount) throw new Error('Share target entity count mismatch');
  return target;
}

function parseOperationChunks(text: string, cursorState: { value: number }, maxCursor: number): RemoteOperation[] {
  return text.split('\n').filter(Boolean).map((line) => {
    const operation = JSON.parse(line) as RemoteOperation;
    if (!Number.isSafeInteger(operation?.cursor) || operation.cursor <= cursorState.value || operation.cursor > maxCursor ||
        typeof operation.opId !== 'string' || typeof operation.documentId !== 'string' ||
        typeof operation.collection !== 'string' || typeof operation.entityId !== 'string' || !Number.isFinite(operation.timestamp) ||
        (operation.action !== 'put' && operation.action !== 'delete' && operation.action !== 'patch')) {
      throw new Error('Invalid share operation chunk');
    }
    cursorState.value = operation.cursor;
    if (operation.collection === 'strokes' && operation.action === 'put' && operation.value && typeof operation.value === 'object') {
      operation.value = decodeStrokeFromWire(operation.value as Record<string, unknown>);
    }
    return operation;
  });
}

export async function fetchShareSkeletonBundle(serverUrl: string, token: string, sessionToken: string | undefined,
  signal: AbortSignal | undefined, callbacks: ShareSkeletonCallbacks): Promise<ShareBundleResult & { skeleton: boolean }> {
  let skeleton: ShareSkeleton;
  try {
    skeleton = await fetchShareSkeleton(serverUrl, token, sessionToken, signal, callbacks.onStage1Progress);
  } catch (error) {
    if (signal?.aborted) throw getAbortReason(signal);
    if (!(error instanceof Error) || !('status' in error) || (error as { status: number }).status !== 404) throw error;
    const result = await fetchShareBundle(serverUrl, token, sessionToken, signal, callbacks);
    return { ...result, skeleton: false };
  }

  const bundle = skeleton.bundle;
  if (!bundle || !skeleton.workspace || skeleton.share?.workspaceId !== skeleton.workspace.id ||
      !Array.isArray(skeleton.documents) || !Array.isArray(skeleton.participants) || !Array.isArray(skeleton.blobHashes) ||
      !Number.isSafeInteger(skeleton.cursor) || skeleton.cursor < 0 || bundle.workspaceId !== skeleton.workspace.id || bundle.shareId !== skeleton.share.id ||
      !Number.isSafeInteger(bundle.cursor) || !Array.isArray(bundle.targets) || !Array.isArray(bundle.metaChunks) ||
      !Array.isArray(bundle.opChunks) || !Number.isSafeInteger(bundle.metaBytes) || !Number.isSafeInteger(bundle.opBytes) ||
      !['identity', 'gzip', 'zstd'].includes(bundle.encoding)) throw new Error('Invalid share skeleton manifest');
  const chunkBytes = bundle.chunkBytes ?? SHARE_BUNDLE_CHUNK_BYTES;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || bundle.cursor < skeleton.cursor ||
      !validSegment(bundle.metaChunks, bundle.metaBytes, chunkBytes) || !validSegment(bundle.opChunks, bundle.opBytes, chunkBytes) ||
      !bundle.targets.every((target) => typeof target.targetId === 'string' && !!target.targetId &&
        Number.isSafeInteger(target.entityCount) && target.entityCount >= 0 &&
        validSegment(target.chunks, target.bytes, chunkBytes))) throw new Error('Invalid share skeleton target manifest');

  await callbacks.onSnapshot(skeletonBootstrap(skeleton));
  await callbacks.onSkeleton?.(skeleton);
  callbacks.onStage2Progress?.({ phase: 'hydrating', percent: 0, loadedBytes: 0,
    totalBytes: bundle.metaBytes + bundle.targets.reduce((total, target) => total + target.bytes, 0) + bundle.opBytes,
    loadedTargets: 0, totalTargets: bundle.targets.length });

  const totalBytes = bundle.metaBytes + bundle.targets.reduce((total, target) => total + target.bytes, 0) + bundle.opBytes;
  let loadedBytes = 0;
  let loadedTargets = 0;
  const report = (phase: ShareHydrationProgress['phase'] = 'hydrating') => callbacks.onStage2Progress?.({
    phase, percent: totalBytes ? Math.min(100, Math.floor(loadedBytes / totalBytes * 100)) : 100,
    loadedBytes, totalBytes, loadedTargets, totalTargets: bundle.targets.length,
  });

  async function readSegment(hashes: string[], expectedBytes: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for (const hash of hashes) {
      if (!sha256Pattern.test(hash)) throw new Error('Invalid share chunk hash');
      const bytes = await readSkeletonChunk(serverUrl, token, sessionToken, hash, bundle.encoding, signal);
      loadedBytes += bytes.byteLength;
      parts.push(bytes);
      report();
    }
    const length = parts.reduce((total, part) => total + part.byteLength, 0);
    if (length !== expectedBytes) throw new Error('Share chunk segment length mismatch');
    const joined = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) { joined.set(part, offset); offset += part.byteLength; }
    return joined;
  }

  const metadata = await readSegment(bundle.metaChunks, bundle.metaBytes);
  if (metadata.byteLength) await callbacks.onMeta?.(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadata)));

  const pendingTargets = [...bundle.targets];
  const prioritized = (initial: boolean) => {
    const preferred = initial ? skeleton.initialTargetId ?? callbacks.getPriorityTarget?.() : callbacks.getPriorityTarget?.();
    const index = pendingTargets.findIndex((target) => target.targetId === preferred);
    return index > 0 ? pendingTargets.splice(index, 1)[0] : pendingTargets.shift();
  };
  const first = prioritized(true);
  if (first) {
    const bytes = await readSegment(first.chunks, first.bytes);
    await callbacks.onTarget?.(parseTargetChunk(bytes, first.targetId, first.entityCount));
    loadedTargets++;
    report();
  }

  while (pendingTargets.length) {
    if (signal?.aborted) throw getAbortReason(signal);
    const preferred = prioritized(false);
    if (preferred) {
      const bytes = await readSegment(preferred.chunks, preferred.bytes);
      await callbacks.onTarget?.(parseTargetChunk(bytes, preferred.targetId, preferred.entityCount));
      loadedTargets++;
      report();
    }
    const batch = pendingTargets.splice(0, Math.min(4, pendingTargets.length));
    const downloaded = await Promise.all(batch.map(async (target) => ({
      target, bytes: await readSegment(target.chunks, target.bytes),
    })));
    const currentPriority = callbacks.getPriorityTarget?.();
    const priorityIndex = downloaded.findIndex(({ target }) => target.targetId === currentPriority);
    if (priorityIndex > 0) downloaded.unshift(downloaded.splice(priorityIndex, 1)[0]);
    for (const { target, bytes } of downloaded) {
      await callbacks.onTarget?.(parseTargetChunk(bytes, target.targetId, target.entityCount));
      loadedTargets++;
      report();
    }
  }

  const cursorState = { value: skeleton.cursor };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pendingOperationText = '';
  for (const hash of bundle.opChunks) {
    const bytes = await readSkeletonChunk(serverUrl, token, sessionToken, hash, bundle.encoding, signal);
    loadedBytes += bytes.byteLength;
    pendingOperationText += decoder.decode(bytes, { stream: true });
    const lines = pendingOperationText.split('\n');
    pendingOperationText = lines.pop() ?? '';
    const operations = parseOperationChunks(lines.join('\n'), cursorState, bundle.cursor);
    if (operations.length) await callbacks.onIncremental(operations);
    report();
  }
  pendingOperationText += decoder.decode();
  if (pendingOperationText) throw new Error('Share operation tail is incomplete');
  if (loadedBytes !== totalBytes) throw new Error('Share skeleton hydration byte count mismatch');
  callbacks.onStage2Progress?.({ phase: 'synced', percent: 100, loadedBytes, totalBytes,
    loadedTargets: bundle.targets.length, totalTargets: bundle.targets.length });
  return { cursor: bundle.cursor, source: 'bundle', skeleton: true };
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
