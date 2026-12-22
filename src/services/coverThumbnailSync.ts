import { accountCacheBlocked, accountSessionGeneration } from '../db/accountSessionGuard';
import { inkDb, type InkOSDB, type SourceBlob } from '../db/inkDb';
import { withRequestTimeout } from '../sync/requestTimeout';
import { createSyncClient } from '../sync/syncClient';
import { isCoverBlobHash } from '../sync/workspaceBlobReferences';
import type { InkDocument, WorkspaceSettings } from '../types/ink';
import { coverDataBytes, decodeCoverBitmap } from '../utils/coverBitmap';
import { sha256Bytes } from '../utils/folderDropImport';

export interface CoverThumbnailSyncDeps {
  getWorkspaceSettings: () => WorkspaceSettings | undefined;
  subscribeWorkspaceSettings: (listener: () => void) => () => void;
  updateDocumentCover: (id: string, hash: string, coverDataUrl: string) => void;
}

const coverThumbnailDeps: CoverThumbnailSyncDeps = {
  getWorkspaceSettings: () => undefined,
  subscribeWorkspaceSettings: () => () => undefined,
  updateDocumentCover: () => undefined,
};

export function registerCoverThumbnailSyncDeps(deps: Partial<CoverThumbnailSyncDeps>): void {
  Object.assign(coverThumbnailDeps, deps);
}

const MAX_EDGE = 480;
const MAX_BYTES = 512 * 1024;
const MAX_DOWNLOADS = 3;

function coverMime(bytes: Uint8Array) {
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return 'image/png';
  if (String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
      String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

function thumbnailSize(width: number, height: number) {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

async function encodeCanvasBlob(encode: (options: ImageEncodeOptions) => Promise<Blob | null>) {
  for (const options of [{ type: 'image/webp', quality: 0.78 }, { type: 'image/png' }]) {
    try {
      const blob = await encode(options);
      if (blob?.size) return blob;
    } catch {
      continue;
    }
  }
}

async function resizeOffscreen(bitmap: ImageBitmap) {
  const { width, height } = thumbnailSize(bitmap.width, bitmap.height);
  const canvas = new OffscreenCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bitmap, 0, 0, width, height);
    return await encodeCanvasBlob(canvas.convertToBlob.bind(canvas));
  } finally {
    canvas.width = canvas.height = 0;
  }
}

async function resizeCover(dataUrl: string) {
  const bitmap = await decodeCoverBitmap(dataUrl);
  try {
    if (bitmap && typeof OffscreenCanvas === 'function') {
      const blob = await resizeOffscreen(bitmap).catch(() => undefined);
      if (blob) return blob;
    }
    return await resizeDom(dataUrl, bitmap);
  } finally {
    bitmap?.close();
  }
}

async function resizeDom(dataUrl: string, bitmap?: ImageBitmap) {
  if (typeof document === 'undefined') return dataUrl;
  let image: ImageBitmap | HTMLImageElement | undefined = bitmap;
  if (!image) {
    if (typeof Image !== 'function') return dataUrl;
    image = new Image();
    if (typeof image.decode !== 'function') return dataUrl;
    image.src = dataUrl;
    await image.decode();
  }
  const { width, height } = 'naturalWidth' in image
    ? thumbnailSize(image.naturalWidth, image.naturalHeight)
    : thumbnailSize(image.width, image.height);
  const canvas = document.createElement('canvas');
  if (bitmap && typeof canvas.toBlob !== 'function') return;
  canvas.width = width;
  canvas.height = height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(image, 0, 0, width, height);
    if (typeof canvas.toBlob === 'function') {
      return await encodeCanvasBlob(({ type, quality }) =>
        new Promise((resolve) => canvas.toBlob(resolve, type, quality)));
    }
    try {
      const webp = canvas.toDataURL('image/webp', 0.78);
      if (/^data:image\/(?:webp|png);base64,/.test(webp)) return webp;
    } catch { /* Some canvas implementations only encode PNG. */ }
    return canvas.toDataURL('image/png');
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function encodeCoverThumbnail(dataUrl: string): Promise<SourceBlob | undefined> {
  if (!/^data:image\/(?:png|webp|jpeg);base64,/i.test(dataUrl)) return;
  try {
    const encoded = await resizeCover(dataUrl);
    if (!encoded || (typeof encoded !== 'string' && encoded.size > MAX_BYTES)) return;
    const bytes = typeof encoded === 'string' ? coverDataBytes(encoded) : new Uint8Array(await readBytes(encoded));
    const type = coverMime(bytes);
    if (!type || bytes.length > MAX_BYTES) return;
    const blob = typeof encoded !== 'string' && encoded.type === type ? encoded : new Blob([bytes], { type });
    return { sha256: await sha256Bytes(bytes.buffer), blob };
  } catch { /* A cover can still be retained locally when encoding fails. */ }
}

function readBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

function asCoverDataUrl(bytes: Uint8Array, mime: string): string {
  let text = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return `data:${mime};base64,${btoa(text)}`;
}

export async function readLocalCoverThumbnail(hash: string, db = inkDb): Promise<string | undefined> {
  if (!isCoverBlobHash(hash)) return;
  const row = await db.blobs.get(hash);
  if (!row?.blob || row.blob.size > MAX_BYTES) return;
  const bytes = new Uint8Array(await readBytes(row.blob));
  const mime = coverMime(bytes);
  if (mime) return asCoverDataUrl(bytes, mime);
}

export function coverSyncConnection(settings: WorkspaceSettings) {
  const { syncMode, syncEnabled, serverUrl, authToken, accountId } = settings;
  if (syncEnabled && syncMode !== 'local' && serverUrl.trim() && authToken?.trim()) {
    return { serverUrl: serverUrl.trim(), authToken: authToken.trim(), accountId };
  }
}

const waiting: (() => void)[] = [];
let activeDownloads = 0;
const downloads = new WeakMap<InkOSDB, Map<string, Promise<string | undefined>>>();

export function fetchCoverThumbnail(
  hash: string,
  deps: Partial<Pick<CoverThumbnailSyncDeps, 'getWorkspaceSettings' | 'subscribeWorkspaceSettings'>> = {},
): Promise<string | undefined> {
  const getSettings = deps.getWorkspaceSettings ?? coverThumbnailDeps.getWorkspaceSettings;
  const subscribe = deps.subscribeWorkspaceSettings ?? coverThumbnailDeps.subscribeWorkspaceSettings;
  const currentConnection = () => {
    const settings = getSettings();
    return settings ? coverSyncConnection(settings) : undefined;
  };
  const config = currentConnection();
  if (!config || !isCoverBlobHash(hash)) return Promise.resolve(undefined);
  const db = inkDb;
  const generation = accountSessionGeneration();
  const connectionKey = JSON.stringify(config);
  const key = JSON.stringify([generation, connectionKey, hash]);
  const inFlight = downloads.get(db) ?? new Map<string, Promise<string | undefined>>();
  downloads.set(db, inFlight);
  const previous = inFlight.get(key);
  if (previous) return previous;

  const connected = () => inkDb === db && generation === accountSessionGeneration() && !accountCacheBlocked() &&
    globalThis.navigator?.onLine !== false && connectionKey === JSON.stringify(currentConnection());
  const download = async () => {
    if (activeDownloads < MAX_DOWNLOADS) activeDownloads++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    const controller = new AbortController();
    const unsubscribe = subscribe(() => { if (!connected()) controller.abort(); });
    try {
      if (!connected()) return;
      const cached = await readLocalCoverThumbnail(hash, db);
      if (cached || !connected()) return cached;
      const client = createSyncClient(config, { notifyQuota: false, reportAuthErrors: false });
      const blob = await withRequestTimeout(controller.signal, (signal) => client.downloadBlob(hash, ({ loaded, total }) => {
        if (loaded > MAX_BYTES || (total !== null && total > MAX_BYTES)) {
          controller.abort(new Error('Cover thumbnail exceeds its size limit'));
          signal.throwIfAborted();
        }
      }, { signal, priority: 'low', purpose: 'thumbnail' }));
      if (blob.size > MAX_BYTES || !connected()) return;
      const bytes = new Uint8Array(await readBytes(blob));
      const mime = coverMime(bytes);
      if (!mime || await sha256Bytes(bytes.buffer) !== hash || !connected()) return;
      await db.blobs.put({ sha256: hash, blob: new Blob([bytes], { type: mime }) });
      if (connected()) return asCoverDataUrl(bytes, mime);
    } catch { /* An unavailable preview leaves the bookshelf placeholder in place. */ }
    finally {
      unsubscribe();
      const next = waiting.shift();
      if (next) next();
      else activeDownloads--;
    }
  };
  const pending = download().finally(() => { inFlight.delete(key); });
  inFlight.set(key, pending);
  return pending;
}

export async function cacheCoverDataUrl(
  id: string,
  hash: string,
  coverDataUrl: string,
  deps: Partial<Pick<CoverThumbnailSyncDeps, 'updateDocumentCover'>> = {},
): Promise<void> {
  if (accountCacheBlocked()) return;
  const db = inkDb;
  const generation = accountSessionGeneration();
  const matches = (doc: InkDocument) => doc.id === id && doc.coverBlobSha256 === hash && !doc.coverDataUrl;
  await db.transaction('rw', db.documents, async () => {
    const doc = await db.documents.get(id);
    if (doc && matches(doc)) await db.documents.update(id, { coverDataUrl });
  });
  if (inkDb !== db || generation !== accountSessionGeneration() || accountCacheBlocked()) return;
  (deps.updateDocumentCover ?? coverThumbnailDeps.updateDocumentCover)(id, hash, coverDataUrl);
}
