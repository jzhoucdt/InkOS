// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { useTransferStore } from '../../store/transferStore';
import { subscribeAuthenticatedSyncError } from '../../sync/syncClient';
import type { InkDocument, WorkspaceSettings } from '../../types/ink';
import { sha256Bytes } from '../../utils/folderDropImport';
import { LibraryView } from '../LibraryView';

const webp = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v3AgAA=';
const bytes = Uint8Array.from(atob(webp), (char) => char.charCodeAt(0));
const preview = `data:image/webp;base64,${webp}`;
const noop = () => undefined;
const observed = new Map<Element, () => void>();

class CoverObserver {
  private target?: Element;

  constructor(private callback: IntersectionObserverCallback) {}

  observe(target: Element) {
    this.target = target;
    observed.set(target, () => this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver));
  }

  disconnect() { if (this.target) observed.delete(this.target); }
}

function remoteCover(hash: string, id = 'remote'): InkDocument {
  return { ...newDocument('pdf', `Cloud book ${id}`, id), syncState: 'cloud-only', sourceSha256: 'f'.repeat(64), coverBlobSha256: hash };
}

function renderShelf() {
  return render(<CanvasInteractionProvider onOpenPdf={noop}>
    <LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop} />
  </CanvasInteractionProvider>);
}

async function installDocuments(documents: InkDocument[], settings: Partial<WorkspaceSettings> = {}) {
  await inkDb.documents.bulkPut(documents);
  useInkStore.setState({ documents, libraryReady: true, workspaceSettings: { ...useInkStore.getInitialState().workspaceSettings,
    serverUrl: 'https://sync.example.test', authToken: 'session', syncEnabled: true, syncMode: 'cloud', ...settings } });
}

describe('bookshelf cover hydration', () => {
  beforeEach(async () => {
    const nodeBuffer = 'node:buffer';
    vi.stubGlobal('Blob', (await import(nodeBuffer)).Blob);
    vi.stubGlobal('IntersectionObserver', CoverObserver);
    observed.clear();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useTransferStore.getState().resetTransferStore();
    await inkDb.open();
  });

  afterEach(async () => {
    cleanup();
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('hydrates a local cover immediately in local mode without queueing a write or making a request', async () => {
    const sha256 = await sha256Bytes(bytes.buffer);
    const doc = remoteCover(sha256);
    await installDocuments([doc], { syncMode: 'local' });
    await inkDb.blobs.put({ sha256, blob: new Blob([bytes], { type: 'image/webp' }) });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { container } = renderShelf();
    await waitFor(() => expect(container.querySelector('.lib-captured-cover')?.getAttribute('src')).toBe(preview));
    expect(observed.size).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(await inkDb.syncOps.count()).toBe(0);
    expect(await inkDb.documents.get(doc.id)).toMatchObject({ coverDataUrl: preview, updatedAt: doc.updatedAt, syncState: 'cloud-only' });
  });

  it.each([{ syncMode: 'local' as const }, { authToken: '' }])('makes zero requests on a cache miss with %j', async (settings) => {
    await installDocuments([remoteCover(await sha256Bytes(bytes.buffer))], settings);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const readLocal = vi.spyOn(inkDb.blobs, 'get');
    const { container } = renderShelf();
    await waitFor(() => expect(readLocal).toHaveBeenCalled());
    await act(async () => { await readLocal.mock.results[0].value; });
    expect(container.querySelector('.lib-notebook-cover')).toBeTruthy();
    expect(observed.size).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('hydrates visible cloud-only cards with at most three downloads and deduplicates shared hashes', async () => {
    const payloads = await Promise.all(Array.from({ length: 4 }, async (_, id) => {
      const body = new Uint8Array([...bytes, id]);
      return [await sha256Bytes(body.buffer), body] as const;
    }));
    const docs = [...payloads.map(([hash], i) => remoteCover(hash, String(i))), remoteCover(payloads[0][0], 'duplicate')];
    await installDocuments(docs, { syncMode: 'self-hosted' });
    const responses: (() => void)[] = [];
    const requested: string[] = [];
    const fetch = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer session');
      if (url.pathname.endsWith('/url')) {
        expect(url.searchParams.get('purpose')).toBe('thumbnail');
        return Response.json({ direct: false });
      }
      const hash = url.pathname.split('/').at(-1)!;
      const body = payloads.find(([key]) => key === hash)?.[1];
      expect(body).toBeDefined(); // The PDF never enters the thumbnail pipeline.
      requested.push(hash);
      return new Promise<Response>((resolve) => responses.push(() => resolve(new Response(body, {
        headers: { 'Content-Type': 'application/octet-stream' },
      }))));
    });
    vi.stubGlobal('fetch', fetch);

    const { container } = renderShelf();
    await waitFor(() => expect(observed.size).toBe(docs.length));
    expect(fetch).not.toHaveBeenCalled();
    act(() => [...observed.values()].forEach((intersect) => intersect()));
    await waitFor(() => expect(responses).toHaveLength(3));
    expect(requested).toHaveLength(3);
    await act(async () => { responses[0](); });
    await waitFor(() => expect(responses).toHaveLength(4));
    await act(async () => { responses.slice(1).forEach((respond) => respond()); });
    await waitFor(() => expect(container.querySelectorAll('.lib-captured-cover')).toHaveLength(docs.length));
    expect(new Set(requested).size).toBe(4);
    expect(await inkDb.blobs.count()).toBe(4);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it.each([404, 401, 'network'])('falls back quietly after a %s error without an observer', async (failure) => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const doc = remoteCover(await sha256Bytes(bytes.buffer));
    await installDocuments([doc]);
    const syncError = vi.fn();
    const unsubscribe = subscribeAuthenticatedSyncError(syncError);
    const fetch = vi.fn(async (_input: string) => {
      if (typeof failure === 'string') throw new TypeError('network unavailable');
      return new Response(null, { status: failure });
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const { container } = renderShelf();
      const blobPath = `/api/blobs/${doc.coverBlobSha256}`;
      const coverRequests = () => fetch.mock.calls.map(([input]) => new URL(input).pathname)
        .filter((path) => path !== '/api/id/me');
      await waitFor(() => expect(coverRequests()).toEqual(failure === 401 ? [`${blobPath}/url`] : [`${blobPath}/url`, blobPath]));
      expect(container.querySelector('.lib-notebook-cover')).toBeTruthy();
      expect(await inkDb.blobs.count()).toBe(0);
      expect(await inkDb.documents.get(doc.id)).toEqual(doc);
      expect(await inkDb.syncOps.count()).toBe(0);
      expect(useTransferStore.getState().items).toEqual({});
      expect(syncError).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });
});
