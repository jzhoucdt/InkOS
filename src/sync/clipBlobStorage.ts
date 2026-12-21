import { useEffect, useState } from 'react';
import { inkDb } from '../db/inkDb';
import type { CanvasImage, PdfClipCard } from '../types/ink';
import { sha256Bytes } from '../utils/folderDropImport';
import { useCollabStore, getGuestShareAuthHeaders } from '../store/collabStore';
import { createSyncClient } from './syncClient';
import { getRoomBlobCache } from './roomBlobCache';

export interface EntityImageMetadata {
  imageSha256: string;
  imageMime: string;
  imageBytes: number;
}

type ImageEntity = Pick<PdfClipCard | CanvasImage, 'imageDataUrl'> & {
  imageSha256?: string;
  imageBlobHash?: string;
  imageMime?: string;
  imageBytes?: number;
  targetId?: string;
};

const inlineImagePattern = /^data:(image\/[\w.+-]+);base64,([\w+/=]*)$/i;
const sha256Pattern = /^[a-f0-9]{64}$/;

export async function extractInlineImageToBlob(dataUrl: string): Promise<EntityImageMetadata> {
  const match = inlineImagePattern.exec(dataUrl);
  if (!match) throw new Error('Expected a base64-encoded data:image URL');
  const imageMime = match[1].toLowerCase();
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  const imageSha256 = await sha256Bytes(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const blob = new Blob([bytes], { type: imageMime });
  await inkDb.blobs.put({ sha256: imageSha256, blob });
  return { imageSha256, imageMime, imageBytes: bytes.byteLength };
}

export function getEntityImageSha256(entity: Pick<ImageEntity, 'imageSha256' | 'imageBlobHash'>): string | undefined {
  return entity.imageSha256 || entity.imageBlobHash;
}

/** Store inline pixels as a content-addressed Blob and return a wire-safe entity copy. */
export async function dehydrateEntityImage<T extends ImageEntity>(entity: T): Promise<T> {
  const imageDataUrl = typeof entity.imageDataUrl === 'string' ? entity.imageDataUrl : '';
  if (!imageDataUrl.startsWith('data:image/')) return entity;
  const metadata = await extractInlineImageToBlob(imageDataUrl);
  return { ...entity, ...metadata, imageDataUrl: '' };
}

interface ObjectUrlEntry {
  url: string;
  bytes: number;
  references: number;
  touchedAt: number;
}

const objectUrls = new Map<string, ObjectUrlEntry>();
export const maxCachedUrls = 160;
export const maxCachedBytes = 128 * 1024 * 1024;
export const maxConcurrentImageBlobLoads = 6;
export const entityImageRetryDelaysMs = [600, 1500, 3000] as const;

let activeImageBlobLoads = 0;
const queuedImageBlobLoads: Array<() => void> = [];
const inFlightImageBlobLoads = new Map<string, Promise<Blob>>();

function runNextImageBlobLoad(): void {
  while (activeImageBlobLoads < maxConcurrentImageBlobLoads && queuedImageBlobLoads.length > 0) {
    const start = queuedImageBlobLoads.shift();
    if (start) start();
  }
}

function queueImageBlobLoad(hash: string, entity: ImageEntity): Promise<Blob> {
  const existing = inFlightImageBlobLoads.get(hash);
  if (existing) return existing;

  const request = new Promise<Blob>((resolve, reject) => {
    queuedImageBlobLoads.push(() => {
      activeImageBlobLoads++;
      void getImageBlobWithRetries(hash, entity).then(resolve, reject).finally(() => {
        activeImageBlobLoads--;
        inFlightImageBlobLoads.delete(hash);
        runNextImageBlobLoad();
      });
    });
    runNextImageBlobLoad();
  });
  inFlightImageBlobLoads.set(hash, request);
  return request;
}

async function getImageBlobWithRetries(hash: string, entity: ImageEntity): Promise<Blob> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getImageBlob(hash, entity);
    } catch (error) {
      const delay = entityImageRetryDelaysMs[attempt];
      if (delay === undefined) throw error;
      await new Promise<void>((resolve) => window.setTimeout(resolve, delay));
    }
  }
}

function cachedUrl(hash: string): string | undefined {
  const entry = objectUrls.get(hash);
  if (!entry) return undefined;
  entry.touchedAt = Date.now();
  return entry.url;
}

function evictObjectUrls(): void {
  const totalBytes = () => [...objectUrls.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  while (objectUrls.size > maxCachedUrls || totalBytes() > maxCachedBytes) {
    const candidate = [...objectUrls.entries()]
      .filter(([, entry]) => entry.references === 0)
      .sort(([, left], [, right]) => left.touchedAt - right.touchedAt)[0];
    if (!candidate) return;
    URL.revokeObjectURL(candidate[1].url);
    objectUrls.delete(candidate[0]);
  }
}

function acquireObjectUrl(hash: string, blob: Blob): { url: string; release: () => void } {
  let entry = objectUrls.get(hash);
  if (!entry) {
    entry = { url: URL.createObjectURL(blob), bytes: blob.size, references: 0, touchedAt: Date.now() };
    objectUrls.set(hash, entry);
  }
  entry.references++;
  entry.touchedAt = Date.now();
  evictObjectUrls();
  let released = false;
  return {
    url: entry.url,
    release() {
      if (released) return;
      released = true;
      entry!.references = Math.max(0, entry!.references - 1);
      entry!.touchedAt = Date.now();
      evictObjectUrls();
    },
  };
}

function leaseCachedUrl(hash: string): { url: string; release: () => void } | undefined {
  const entry = objectUrls.get(hash);
  if (!entry) return undefined;
  entry.references++;
  entry.touchedAt = Date.now();
  let released = false;
  return {
    url: entry.url,
    release() {
      if (released) return;
      released = true;
      entry.references = Math.max(0, entry.references - 1);
      entry.touchedAt = Date.now();
      evictObjectUrls();
    },
  };
}

async function readLocalImage(hash: string): Promise<Blob | undefined> {
  return (await inkDb.blobs.get(hash))?.blob;
}

async function downloadImage(hash: string, entity: ImageEntity): Promise<Blob> {
  const room = useCollabStore.getState();
  if (room.mode === 'guest' && room.shareToken) {
    const roomCache = await getRoomBlobCache(hash, room.targetDocumentIds[entity.targetId ?? ''] ?? room.workspaceId ?? '', room.workspaceId ?? undefined);
    const cached = await roomCache?.read();
    if (cached) return cached;
    const shareHeaders = getGuestShareAuthHeaders();
    if (!shareHeaders || !room.serverUrl) throw new Error('Shared image is unavailable');
    return createSyncClient({ serverUrl: room.serverUrl, shareHeaders }).downloadBlob(hash);
  }

  const { useInkStore } = await import('../store/useInkStore');
  const settings = useInkStore.getState().workspaceSettings;
  if (!settings.syncEnabled || !settings.serverUrl.trim()) throw new Error('Image is not cached locally');
  return createSyncClient({ serverUrl: settings.serverUrl, authToken: settings.authToken, accountId: settings.accountId })
    .downloadBlob(hash);
}

async function readBlobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

async function getImageBlob(hash: string, entity: ImageEntity): Promise<Blob> {
  const local = await readLocalImage(hash);
  if (local) return local;
  const blob = await downloadImage(hash, entity);
  if (entity.imageSha256 && sha256Pattern.test(hash)) {
    const bytes = await readBlobBytes(blob);
    if (await sha256Bytes(bytes) !== hash) throw new Error('Downloaded image failed its SHA-256 check');
  }
  const room = useCollabStore.getState();
  const roomCache = room.mode === 'guest'
    ? await getRoomBlobCache(hash, room.targetDocumentIds[entity.targetId ?? ''] ?? room.workspaceId ?? '', room.workspaceId ?? undefined)
    : undefined;
  if (roomCache) await roomCache.write(blob).catch(() => undefined);
  else await inkDb.blobs.put({ sha256: hash, blob });
  return blob;
}

export interface EntityImageState {
  url: string;
  status: 'ready' | 'loading' | 'error';
  retry: () => void;
}

function getDirectImageUrl(imageDataUrl: string): string {
  return /^(?:data:image\/|blob:|https?:\/\/)/i.test(imageDataUrl) ? imageDataUrl : '';
}

export function useEntityImageState(entity: ImageEntity): EntityImageState {
  const hash = getEntityImageSha256(entity);
  const imageDataUrl = typeof entity.imageDataUrl === 'string' ? entity.imageDataUrl : '';
  const directUrl = getDirectImageUrl(imageDataUrl);
  const immediate = directUrl || (hash ? cachedUrl(hash) ?? '' : '');
  const key = hash ?? directUrl;
  const [resolved, setResolved] = useState<{ key: string | undefined; url: string; status: EntityImageState['status'] }>({
    key, url: immediate, status: immediate ? 'ready' : 'loading',
  });
  const [retryVersion, setRetryVersion] = useState(0);
  const current = resolved.key === key
    ? resolved
    : { key, url: immediate, status: immediate ? 'ready' as const : 'loading' as const };

  useEffect(() => {
    if (directUrl || !hash || !sha256Pattern.test(hash)) {
      setResolved({ key, url: directUrl, status: directUrl ? 'ready' : 'error' });
      return;
    }

    let active = true;
    let lease: ReturnType<typeof acquireObjectUrl> | undefined;
    lease = leaseCachedUrl(hash);
    if (lease) setResolved({ key, url: lease.url, status: 'ready' });
    else {
      setResolved({ key, url: '', status: 'loading' });
      void queueImageBlobLoad(hash, entity).then((blob) => {
        if (!active) return;
        lease = acquireObjectUrl(hash, blob);
        setResolved({ key, url: lease.url, status: 'ready' });
      }).catch(() => {
        if (active) setResolved({ key, url: '', status: 'error' });
      });
    }
    return () => {
      active = false;
      lease?.release();
    };
  }, [entity.targetId, hash, directUrl, key, retryVersion]);

  const retry = () => {
    if (directUrl || !hash || !sha256Pattern.test(hash)) return;
    setResolved({ key, url: '', status: 'loading' });
    setRetryVersion((version) => version + 1);
  };

  return { url: current.url, status: current.status, retry };
}

export function useEntityImageUrl(entity: ImageEntity): string {
  return useEntityImageState(entity).url;
}

export function clearEntityImageUrlCache(): void {
  for (const entry of objectUrls.values()) URL.revokeObjectURL(entry.url);
  objectUrls.clear();
}
