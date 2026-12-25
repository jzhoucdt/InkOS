// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument, refreshLibrary, updateDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { keepaliveBody } from '../../sync/appExit';
import { putCoalescedSyncOps, readLatestPendingSyncOps } from '../../sync/pendingSyncOps';
import { createSyncOperation } from '../../sync/syncClient';
import { prepareOwnerRoomOperation } from '../../sync/workspaceSync';
import { retainLocalCover } from '../../sync/workspaceBlobReferences';
import { sha256Bytes } from '../../utils/folderDropImport';
import { cacheCoverDataUrl, encodeCoverThumbnail, readLocalCoverThumbnail } from '../coverThumbnailSync';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/SsAAAAASUVORK5CYII=';
const webp = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v3AgAA=';
const bytesOf = (dataUrl: string) => Uint8Array.from(atob(dataUrl.split(',')[1]), (value) => value.charCodeAt(0));
const hashOf = (dataUrl: string) => sha256Bytes(bytesOf(dataUrl).buffer);
const blobOf = (dataUrl: string) => new Blob([bytesOf(dataUrl)], { type: dataUrl.slice(5, dataUrl.indexOf(';')) });

describe('cover thumbnail encoding and storage', () => {
  beforeEach(async () => {
    // IndexedDB's test adapter uses Node's structuredClone for blobs.
    const nodeBuffer = 'node:buffer';
    vi.stubGlobal('Blob', (await import(nodeBuffer)).Blob);
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await inkDb.delete();
  });

  function mockCanvas() {
    vi.stubGlobal('Image', class {
      naturalWidth = 960;
      naturalHeight = 540;
      async decode() { /* A decoded test image has the dimensions above. */ }
    });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => callback(null));
    return { drawImage, toBlob, encode: vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL') };
  }

  function mockBitmap() {
    const bitmap = { width: 600, height: 1200, close: vi.fn() };
    const decode = vi.fn().mockResolvedValue(bitmap);
    vi.stubGlobal('createImageBitmap', decode);
    return { bitmap, decode };
  }

  function mockOffscreen() {
    const drawImage = vi.fn();
    const convertToBlob = vi.fn();
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(public width: number, public height: number) {}
      getContext() { return { drawImage }; }
      convertToBlob = convertToBlob;
    });
    return { ...mockBitmap(), drawImage, convertToBlob };
  }

  it('uses bitmap decoding and offscreen WebP encoding without a DOM image or data URL round trip', async () => {
    const { bitmap, decode, drawImage, convertToBlob } = mockOffscreen();
    vi.stubGlobal('Image', undefined);
    const output = blobOf(webp);
    convertToBlob.mockResolvedValue(output);
    const thumbnail = await encodeCoverThumbnail(png);
    expect(decode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'image/png' }));
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, 240, 480);
    expect(convertToBlob).toHaveBeenCalledExactlyOnceWith({ type: 'image/webp', quality: 0.78 });
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(thumbnail?.blob).toBe(output);
    expect(thumbnail?.sha256).toBe(await hashOf(webp));
  });

  it('retries offscreen encoding as PNG without enlarging a small cover', async () => {
    const { bitmap, drawImage, convertToBlob } = mockOffscreen();
    bitmap.width = 80;
    bitmap.height = 40;
    convertToBlob.mockRejectedValueOnce(new Error('WebP unsupported')).mockResolvedValueOnce(blobOf(png));
    const thumbnail = await encodeCoverThumbnail(webp);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, 80, 40);
    expect(convertToBlob).toHaveBeenLastCalledWith({ type: 'image/png' });
    expect(thumbnail?.sha256).toBe(await hashOf(png));
  });

  it('draws the bitmap on a DOM canvas when OffscreenCanvas is absent and data URL fetch is blocked', async () => {
    const { bitmap, decode } = mockBitmap();
    const { drawImage, toBlob, encode } = mockCanvas();
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Blocked by CSP')));
    toBlob.mockImplementation((callback) => callback(blobOf(webp)));
    const thumbnail = await encodeCoverThumbnail(png);
    const input: Blob = decode.mock.calls[0][0];
    expect(input.type).toBe('image/png');
    expect(new Uint8Array(await input.arrayBuffer())).toEqual(bytesOf(png));
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, 240, 480);
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(encode).not.toHaveBeenCalled();
    expect(thumbnail?.sha256).toBe(await hashOf(webp));
  });

  it('reuses the bitmap after offscreen failure and retries a null DOM WebP result as PNG', async () => {
    const { bitmap, convertToBlob } = mockOffscreen();
    convertToBlob.mockRejectedValue(new Error('Offscreen encoding unavailable'));
    const { drawImage, toBlob, encode } = mockCanvas();
    toBlob.mockImplementation((callback, type) => callback(type === 'image/png' ? blobOf(png) : null));
    const thumbnail = await encodeCoverThumbnail(webp);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, 240, 480);
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(toBlob.mock.calls.map(([, type]) => type)).toEqual(['image/webp', 'image/png']);
    expect(encode).not.toHaveBeenCalled();
    expect(thumbnail?.sha256).toBe(await hashOf(png));
  });

  it('returns no thumbnail without synchronous encoding when both toBlob attempts fail', async () => {
    const { bitmap } = mockBitmap();
    vi.stubGlobal('OffscreenCanvas', undefined);
    const { toBlob, encode } = mockCanvas();
    toBlob.mockImplementationOnce(() => { throw new Error('WebP unsupported'); });
    encode.mockReturnValue(png);
    await expect(encodeCoverThumbnail(png)).resolves.toBeUndefined();
    expect(toBlob.mock.calls.map(([, type]) => type)).toEqual(['image/webp', 'image/png']);
    expect(encode).not.toHaveBeenCalled();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('persists a local cover through reload without encoding, queueing sync, or changing its timestamp', async () => {
    const { drawImage, toBlob } = mockCanvas();
    const doc = { ...newDocument('board', 'Sketchbook', 'board'), coverDataUrl: webp, coverBlobSha256: await hashOf(webp) };
    await inkDb.documents.put(doc);
    useInkStore.setState({ documents: [doc] });

    await Promise.all([updateDocument(doc.id, { coverDataUrl: png }, false), updateDocument(doc.id, { coverDataUrl: png }, false)]);

    const saved = { ...doc, coverDataUrl: png };
    expect(await inkDb.documents.get(doc.id)).toEqual(saved);
    expect(useInkStore.getState().documents[0]).toEqual(saved);
    useInkStore.setState({ documents: [] });
    await refreshLibrary();
    expect(useInkStore.getState().documents[0]).toMatchObject(saved);
    expect(drawImage).not.toHaveBeenCalled();
    expect(toBlob).not.toHaveBeenCalled();
    expect(await inkDb.blobs.count()).toBe(0);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('resamples a local capture to 480px and queues one compact thumbnail on explicit sync', async () => {
    const { drawImage, toBlob, encode } = mockCanvas();
    toBlob.mockImplementation((callback) => callback(blobOf(webp)));
    const doc = { ...newDocument('board', 'Sketchbook', 'board'), coverBlobSha256: await hashOf(png) };
    await inkDb.documents.put(doc);
    useInkStore.setState({ documents: [doc] });

    await updateDocument(doc.id, { coverDataUrl: png }, false);
    await updateDocument(doc.id, { coverDataUrl: png }, true);
    const hash = await hashOf(webp);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(expect.anything(), 0, 0, 480, 270);
    expect(toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/webp', 0.78);
    expect(encode).not.toHaveBeenCalled();
    const saved = await inkDb.documents.get(doc.id);
    expect(saved).toMatchObject({ coverDataUrl: png, coverBlobSha256: hash });
    expect(saved!.updatedAt).toBeGreaterThan(doc.updatedAt);
    expect((await inkDb.blobs.get(hash))?.blob.type).toBe('image/webp');
    expect(await inkDb.blobs.count()).toBe(1);
    const queued = await inkDb.syncOps.toArray();
    expect(queued.map(({ value }) => value)).toEqual([
      expect.objectContaining({ coverDataUrl: null, coverBlobSha256: hash }),
    ]);

    await updateDocument(doc.id, { coverDataUrl: png }, true);
    expect(await inkDb.documents.get(doc.id)).toEqual(saved);
    expect(await inkDb.syncOps.toArray()).toEqual(queued);
  });

  it('falls back to legacy PNG data URLs if toBlob and WebP encoding are unavailable', async () => {
    const { encode } = mockCanvas();
    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'toBlob', { value: undefined });
    vi.spyOn(document, 'createElement').mockReturnValueOnce(canvas);
    encode.mockImplementationOnce(() => { throw new Error('WebP unsupported'); }).mockReturnValueOnce(png);
    const thumbnail = await encodeCoverThumbnail(png);
    expect(encode).toHaveBeenLastCalledWith('image/png');
    expect(thumbnail).toMatchObject({ sha256: await hashOf(png), blob: { type: 'image/png' } });
    await inkDb.blobs.add(thumbnail!);
    expect(await readLocalCoverThumbnail(thumbnail!.sha256)).toBe(png);
  });

  it('validates encoded bytes and the size limit rather than trusting the blob type', async () => {
    const { toBlob } = mockCanvas();
    toBlob.mockImplementationOnce((callback) => callback(new Blob(['invalid'], { type: 'image/png' })))
      .mockImplementationOnce((callback) => callback(new Blob([bytesOf(png), new Uint8Array(512 * 1024)])));
    await expect(encodeCoverThumbnail(png)).resolves.toBeUndefined();
    await expect(encodeCoverThumbnail(png)).resolves.toBeUndefined();
  });

  it('retains valid source bytes when decoding APIs are unavailable', async () => {
    vi.stubGlobal('Image', undefined);
    const thumbnail = await encodeCoverThumbnail(png);
    expect(thumbnail?.sha256).toBe(await hashOf(png));
    await expect(encodeCoverThumbnail('data:image/jpeg;base64,/9j/')).resolves.toBeUndefined();
  });

  it('keeps cover metadata across pending, exit and room operations even without local thumbnail bytes', async () => {
    const doc = { ...newDocument('board', 'Remote cover', 'remote'), coverDataUrl: webp, coverBlobSha256: await hashOf(webp) };
    const operation = createSyncOperation('documents', doc.id, doc.id, doc);
    const wire = { coverDataUrl: null, coverBlobSha256: doc.coverBlobSha256 };
    await putCoalescedSyncOps([operation]);
    expect((await readLatestPendingSyncOps())[0].value).toMatchObject(wire);
    const keepalive = JSON.parse(keepaliveBody([operation])!).operations[0];
    expect(keepalive.value).toMatchObject(wire);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const room = await prepareOwnerRoomOperation({ serverUrl: 'https://sync.example.test', authToken: 'session' }, operation);
    expect(room.value).toMatchObject(wire);
    expect(keepalive).toEqual(JSON.parse(JSON.stringify(room)));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retains a matching cover across legacy metadata and rejects a stale hydration after a cover changes', async () => {
    const hash = await hashOf(webp);
    const doc = { ...newDocument('board', 'Sketchbook', 'board'), coverDataUrl: webp, coverBlobSha256: hash };
    expect(retainLocalCover({ coverDataUrl: null }, doc)).toEqual({ coverDataUrl: webp, coverBlobSha256: hash });
    expect(retainLocalCover({ coverBlobSha256: null }, doc)).toEqual({ coverDataUrl: null, coverBlobSha256: null });
    const current = { ...doc, ...retainLocalCover({ coverBlobSha256: await hashOf(png) }, doc) };
    await inkDb.documents.put(current);
    useInkStore.setState({ documents: [current] });
    await cacheCoverDataUrl(doc.id, hash, webp);
    expect(await inkDb.documents.get(doc.id)).toEqual(current);
    expect(useInkStore.getState().documents[0]).toEqual(current);
    expect(await inkDb.syncOps.count()).toBe(0);
  });
});
