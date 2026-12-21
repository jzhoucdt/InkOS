// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument, updateDocument } from '../../store/library';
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
const hashOf = (dataUrl: string) => sha256Bytes(Uint8Array.from(atob(dataUrl.split(',')[1]), (value) => value.charCodeAt(0)).buffer);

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
    return { drawImage, encode: vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL') };
  }

  it('resamples the capture to 480px and writes one compact blob and one metadata operation for an unchanged cover', async () => {
    const { drawImage, encode } = mockCanvas();
    encode.mockReturnValue(webp);
    const doc = newDocument('board', 'Sketchbook', 'board');
    await inkDb.documents.put(doc);
    useInkStore.setState({ documents: [doc] });

    await Promise.all([updateDocument(doc.id, { coverDataUrl: png }, false), updateDocument(doc.id, { coverDataUrl: png }, false)]);
    const hash = await hashOf(webp);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(expect.anything(), 0, 0, 480, 270);
    expect(encode).toHaveBeenCalledExactlyOnceWith('image/webp', 0.78);
    expect(await inkDb.documents.get(doc.id)).toMatchObject({ coverDataUrl: png, coverBlobSha256: hash });
    expect((await inkDb.blobs.get(hash))?.blob.type).toBe('image/webp');
    expect(await inkDb.blobs.count()).toBe(1);
    expect((await inkDb.syncOps.toArray()).map(({ value }) => value)).toEqual([
      expect.objectContaining({ coverDataUrl: null, coverBlobSha256: hash }),
    ]);
  });

  it('stores PNG bytes if WebP canvas encoding is unavailable', async () => {
    const { encode } = mockCanvas();
    encode.mockImplementationOnce(() => { throw new Error('WebP unsupported'); }).mockReturnValueOnce(png);
    const thumbnail = await encodeCoverThumbnail(png);
    expect(encode).toHaveBeenLastCalledWith('image/png');
    expect(thumbnail).toMatchObject({ sha256: await hashOf(png), blob: { type: 'image/png' } });
    await inkDb.blobs.add(thumbnail!);
    expect(await readLocalCoverThumbnail(thumbnail!.sha256)).toBe(png);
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
