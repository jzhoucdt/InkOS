// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb, InkOSDB, openGuestInkDb } from '../../db/inkDb';
import type { CanvasImage } from '../../types/ink';
import { useCollabStore } from '../../store/collabStore';
import { useInkStore } from '../../store/useInkStore';
import {
  clearEntityImageUrlCache, dehydrateEntityImage, entityImageRetryDelaysMs, extractInlineImageToBlob,
  getEntityImageSha256, maxCachedBytes, maxCachedUrls, maxConcurrentImageBlobLoads,
  useEntityImageState, useEntityImageUrl,
} from '../clipBlobStorage';
import { entityImageBlobHashes } from '../workspaceBlobReferences';

const serverUrl = 'https://sync.example.test';
const bytes = new Uint8Array([1, 2, 3]);
const image: CanvasImage = {
  id: 'image', targetId: 'board:guest', x: 0, y: 0, width: 40, height: 30, createdAt: 1,
  imageDataUrl: 'data:image/png;base64,AQID',
};

function ImageProbe({ value }: { value: CanvasImage }) {
  const src = useEntityImageUrl(value);
  return <img alt="probe" src={src || undefined} />;
}

function ImageStateProbe({ value }: { value: CanvasImage }) {
  const imageState = useEntityImageState(value);
  return <div>
    <output data-testid={`status-${value.id}`}>{imageState.status}</output>
    {imageState.status === 'error' && <button onClick={imageState.retry}>retry</button>}
  </div>;
}

describe('clip and canvas image blob storage', () => {
  let roomDb: ReturnType<typeof openGuestInkDb> | undefined;
  let db: InkOSDB | undefined;

  beforeEach(async () => {
    db = new InkOSDB('ClipBlobStorageTest');
    await db.open();
    roomDb = openGuestInkDb();
    await roomDb.db.open();
    roomDb.activate();
    const TestURL = class extends URL {};
    Object.defineProperties(TestURL, {
      createObjectURL: { value: vi.fn(() => 'blob:cached-image') },
      revokeObjectURL: { value: vi.fn() },
    });
    vi.stubGlobal('URL', TestURL);
    useInkStore.setState({ workspaceSettings: { ...useInkStore.getState().workspaceSettings,
      syncEnabled: true, serverUrl, authToken: 'owner-token', accountId: 'owner' } });
  });

  afterEach(async () => {
    cleanup();
    clearEntityImageUrlCache();
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    if (roomDb) await roomDb.dispose();
    await db?.delete();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('extracts raw image bytes, writes a content-addressed blob, and removes Base64 from wire-safe entities', async () => {
    const metadata = await extractInlineImageToBlob(image.imageDataUrl);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const expected = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    expect(metadata).toEqual({ imageSha256: expected, imageMime: 'image/png', imageBytes: 3 });
    expect(await roomDb!.db.blobs.get(expected)).toMatchObject({ sha256: expected, blob: new Blob([bytes], { type: 'image/png' }) });

    const wire = await dehydrateEntityImage(image);
    expect(wire).toMatchObject({ ...metadata, imageDataUrl: '' });
    expect(JSON.stringify(wire)).not.toContain('base64');
    expect(getEntityImageSha256(wire)).toBe(expected);
    expect(entityImageBlobHashes([wire, { imageBlobHash: 'a'.repeat(64) }])).toEqual([expected, 'a'.repeat(64)]);
  });

  it('renders an image from the local blob cache without a network request', async () => {
    const metadata = await extractInlineImageToBlob(image.imageDataUrl);
    vi.stubGlobal('fetch', vi.fn());
    render(<ImageProbe value={{ ...image, ...metadata, imageDataUrl: '' }} />);
    await waitFor(() => expect(screen.getByAltText('probe').getAttribute('src')).toBe('blob:cached-image'));
    expect(fetch).not.toHaveBeenCalled();
    const revoke = vi.mocked(URL.revokeObjectURL);
    cleanup();
    clearEntityImageUrlCache();
    expect(revoke).toHaveBeenCalledWith('blob:cached-image');
  });

  it('loads a missing guest image through the share blob endpoint and caches it locally', async () => {
    const metadata = await extractInlineImageToBlob(image.imageDataUrl);
    await roomDb!.db.blobs.delete(metadata.imageSha256);
    useCollabStore.setState({ mode: 'guest', workspaceId: 'shared-workspace', serverUrl,
      shareToken: 'guest-token', shareSessionToken: 'guest-session', targetDocumentIds: {} });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/blobs/') && url.includes('/url?')) return new Response(null, { status: 404 });
      if (url.endsWith(`/api/blobs/${metadata.imageSha256}`)) return new Response(null, { status: 403 });
      if (url.endsWith(`/api/share/guest-token/blobs/${metadata.imageSha256}`)) {
        return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ImageProbe value={{ ...image, ...metadata, imageDataUrl: '' }} />);
    await waitFor(() => expect(screen.getByAltText('probe').getAttribute('src')).toBe('blob:cached-image'));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith(`/api/share/guest-token/blobs/${metadata.imageSha256}`))).toBe(true);
    await waitFor(async () => expect(await inkDb.blobs.get(metadata.imageSha256)).toBeDefined());
  });

  it('keeps the legacy inline data URL rendering path', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<ImageProbe value={image} />);
    expect(screen.getByAltText('probe').getAttribute('src')).toBe(image.imageDataUrl);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the expanded cache and retry budgets', () => {
    expect(maxCachedUrls).toBe(160);
    expect(maxCachedBytes).toBe(128 * 1024 * 1024);
    expect(maxConcurrentImageBlobLoads).toBe(6);
    expect(entityImageRetryDelaysMs).toEqual([600, 1500, 3000]);
  });

  it('limits image blob fetches to six concurrently and drains queued work', async () => {
    const entities = Array.from({ length: 8 }, (_, index): CanvasImage => ({
      ...image, id: `queued-${index}`, imageDataUrl: '', imageBlobHash: String(index + 1).padStart(64, 'a'),
    }));
    await Promise.all(entities.map((entity) => inkDb.blobs.delete(entity.imageBlobHash!)));
    const pending: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn((input: string | URL | Request) => {
      if (String(input).includes('/url?')) return Promise.resolve(new Response('{}', { status: 404 }));
      return new Promise<Response>((resolve) => pending.push(resolve));
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<>{entities.map((entity) => <ImageStateProbe key={entity.id} value={entity} />)}</>);

    const imageFetchCount = () => fetchMock.mock.calls.filter(([input]) => !String(input).includes('/url?')).length;
    await waitFor(() => expect(imageFetchCount()).toBe(6));
    expect(pending).toHaveLength(6);
    pending.splice(0).forEach((resolve) => resolve(new Response(bytes, { headers: { 'Content-Type': 'image/png' } })));
    await waitFor(() => expect(imageFetchCount()).toBe(8));
    pending.splice(0).forEach((resolve) => resolve(new Response(bytes, { headers: { 'Content-Type': 'image/png' } })));
    await waitFor(() => entities.forEach((entity) => expect(screen.getByTestId(`status-${entity.id}`).textContent).toBe('ready')));
  });

  it('retries transient failures with the configured backoff and allows a manual retry', async () => {
    const hash = 'f'.repeat(64);
    await inkDb.blobs.delete(hash);
    let failedDownloads = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes('/url?')) return new Response('{}', { status: 503 });
      if (failedDownloads++ < 4) return new Response('{}', { status: 503 });
      return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const retryEntity = { ...image, imageDataUrl: '', imageBlobHash: hash };
    render(<ImageStateProbe value={retryEntity} />);

    await waitFor(() => expect(screen.getByTestId('status-image').textContent).toBe('error'), { timeout: 7000 });
    expect(fetchMock).toHaveBeenCalledTimes(8);
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    expect(screen.getByTestId('status-image').textContent).toBe('loading');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(10));
    await waitFor(() => expect(screen.getByTestId('status-image').textContent).toBe('ready'));
  }, 8000);
});
