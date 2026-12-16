import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { suiteConfig } from '../../config/suiteConfig';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, hashSource, newDocument, updateReadingState } from '../../store/library';
import { defaultReadingState, defaultWorkspaceSettings, initialLibrary } from '../../store/libraryState';
import { AUTO_SNAPSHOT_MAX_COUNT, captureWorkspaceSnapshot, deleteWorkspaceSnapshot } from '../../store/timeMachine';
import { useTransferStore } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import type { CanvasImage, PdfClipCard } from '../../types/ink';
import { REQUEST_TIMEOUT_MS } from '../requestTimeout';
import { SESSION_STATE_TIMEOUT_MS } from '../syncClient';
import {
  createSyncClient, createSyncOperation, normalizeSyncUrl, SyncHttpError,
  type DiskSnapshot, type RemoteOperation, type SyncOperation,
} from '../syncClient';
import { assertWorkspaceSyncAccount, downloadDocumentBlob, prepareOwnerRoomOperation, syncWorkspace,
  type WorkspaceSnapshot } from '../workspaceSync';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session', accountId: 'test-account' };
const contents = 'source PDF bytes';
const source = new Blob([contents], { type: 'application/pdf' });
const sampleStroke = { id: 'stroke', targetId: 'pdf-page:book:2' };
const imageDataUrl = `data:image/png;base64,${'aGVsbG8='.repeat(16_384)}`;
const image: CanvasImage = { id: 'image', targetId: 'board:study', x: 0, y: 0, width: 10, height: 10, createdAt: 1, imageDataUrl };
const clip: PdfClipCard = {
  ...image, id: 'clip', sourceDocId: 'book', sourcePage: 2, sourceRect: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
};

function snapshotMetadata({ id, workspaceId, kind, label, createdAt, summary }: DiskSnapshot) {
  return { id, workspaceId, kind, label, createdAt, summary, byteSize: 512, storageBacked: true };
}

function api() {
  const operations: RemoteOperation[] = [];
  const pushed: SyncOperation[] = [];
  const cursors: number[] = [];
  const disk = new Map<string, DiskSnapshot>();
  const diskUploads: DiskSnapshot[] = [];
  const documentSnapshots: WorkspaceSnapshot[] = [];
  let diskOnline = true;
  let pushStatus = 200;
  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (['/api/sync/bootstrap-metadata', '/api/sync/cursor-window'].includes(url.pathname)) return new Response(null, { status: 404 });
    if (url.pathname === '/api/sync/ops' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { operations: SyncOperation[] };
      if (pushStatus !== 200) return Response.json({ conflict: { code: 'opid_payload_mismatch', opId: body.operations[0]?.opId,
        collection: body.operations[0]?.collection } }, { status: pushStatus });
      pushed.push(...body.operations);
      const nextCursors = body.operations.map((op) => operations.push({ ...op, cursor: operations.length + 1 }));
      return Response.json({ cursors: nextCursors });
    }
    if (url.pathname === '/api/sync/ops') {
      const since = Number(url.searchParams.get('since'));
      cursors.push(since);
      const delta = operations.filter((op) => op.cursor > since);
      return Response.json({ operations: delta, cursor: delta.at(-1)?.cursor ?? since, hasMore: false });
    }
    if (url.pathname === '/api/sync/session') return new Response(null, { status: 404 });
    if (url.pathname === '/api/blobs/check') {
      const body = JSON.parse(String(init?.body)) as { hashes: string[] };
      return Response.json({ present: body.hashes, missing: [] });
    }
    if (url.pathname.startsWith('/api/snapshots')) {
      if (!diskOnline) throw new TypeError('Network unavailable');
      if (init?.method === 'POST') {
        const snapshot = JSON.parse(String(init.body)) as DiskSnapshot;
        diskUploads.push(snapshot);
        disk.set(snapshot.id, snapshot);
        return Response.json(snapshotMetadata(snapshot));
      }
      const workspaceId = url.searchParams.get('workspaceId');
      if (url.pathname === '/api/snapshots') {
        return Response.json({ snapshots: [...disk.values()].filter((item) => !workspaceId || item.workspaceId === workspaceId).map(snapshotMetadata) });
      }
      const id = decodeURIComponent(url.pathname.slice('/api/snapshots/'.length));
      const snapshot = disk.get(id);
      if (!snapshot || (workspaceId && snapshot.workspaceId !== workspaceId)) return new Response(null, { status: 404 });
      if (init?.method === 'DELETE') {
        disk.delete(id);
        return Response.json({ deleted: true, id });
      }
      return Response.json({ ...snapshotMetadata(snapshot), payload: snapshot.payload });
    }
    if (url.pathname === '/api/documents/study/snapshots' && init?.method === 'POST') {
      const snapshot = JSON.parse(String(init.body)) as WorkspaceSnapshot;
      documentSnapshots.push(snapshot);
      return Response.json(snapshot);
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock, pushed, cursors, disk, diskUploads, documentSnapshots,
    setDiskOnline(online: boolean) { diskOnline = online; },
    setPushStatus(status: number) { pushStatus = status; },
    remote(...entries: SyncOperation[]) {
      for (const entry of entries) operations.push({ ...entry, cursor: operations.length + 1 });
    },
  };
}

describe('cloud sync', () => {
  beforeEach(async () => {
    useInkStore.setState({ ...initialLibrary, workspaceSettings: defaultWorkspaceSettings, persistenceError: null, timeMachinePreview: null });
    useTransferStore.getState().resetTransferStore();
    await inkDb.open();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await flushLibrary();
    await inkDb.delete();
  });

  it('syncs selection colors from one device to another and keeps an incremental clear over stale replays', async () => {
    const server = api();
    const colors = ['#336699', '#A34239'];
    useInkStore.getState().setSelectionColors(colors);
    await useInkStore.getState().flushPersistence();
    await syncWorkspace(config);
    const palette = server.pushed.find(({ collection }) => collection === 'preferences')!;
    expect(palette.value).toEqual({ id: 'selectionColors', selectionColors: colors });

    await inkDb.delete();
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.kv.put({ key: 'settings', value: { zenMode: true } });
    await useInkStore.getState().hydrateFromDb();
    const fallback = server.fetchMock.getMockImplementation()!;
    server.fetchMock.mockImplementation(async (input, init) => {
      if (new URL(input).pathname === '/api/sync/bootstrap-metadata') {
        return Response.json({ cursor: 1, documents: [], folders: [], toolPresets: [], sessionState: null, selectionColorsOp: palette });
      }
      return fallback(input, init);
    });
    await syncWorkspace(config);
    expect(useInkStore.getState().selectionColors).toEqual(colors);
    const clear = createSyncOperation('preferences', 'selectionColors', 'selectionColors',
      { id: 'selectionColors', selectionColors: [], zenMode: false }, palette.timestamp + 1);
    server.remote(clear);
    await syncWorkspace(config);
    expect(useInkStore.getState().selectionColors).toEqual([]);
    server.remote(palette);
    await syncWorkspace(config);
    expect(useInkStore.getState().selectionColors).toEqual([]);
    expect(await inkDb.kv.get('settings')).toMatchObject({ value: { selectionColors: [], zenMode: true } });
    expect(server.pushed.filter(({ collection }) => collection === 'preferences')).toEqual([palette]);
    useInkStore.setState(useInkStore.getInitialState(), true);
  });

  it('reads at most two workspace blobs while overlapping uploads are in progress', async () => {
    const entries = await Promise.all(['First paper', 'Second paper', 'Third paper'].map(async (title, index) => {
      const blob = new Blob([title], { type: 'application/pdf' });
      const sha256 = await hashSource(await blob.arrayBuffer());
      return { blob, sha256, document: { ...newDocument('pdf', title, `paper-${index}`), sourceSha256: sha256 } };
    }));
    await inkDb.documents.bulkPut(entries.map(({ document }) => document));
    await inkDb.blobs.bulkPut(entries.map(({ sha256, blob }) => ({ sha256, blob })));
    const getBlob = vi.spyOn(inkDb.blobs, 'get');
    const pendingUploads: Array<(response: Response) => void> = [];
    let releaseAll = false;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (new URL(input).pathname === '/api/blobs/check') {
        return Response.json({ missing: JSON.parse(String(init?.body)).hashes, present: [] });
      }
      if (init?.method === 'HEAD') return new Response(null, { status: 404 });
      if (input.endsWith('/presign-upload')) return Response.json({ direct: false });
      if (init?.method === 'PUT') {
        if (releaseAll) return new Response(null, { status: 204 });
        return new Promise<Response>((resolve) => pendingUploads.push(resolve));
      }
      throw new Error(`Unexpected request ${input}`);
    }));
    const uploads = entries.map(({ document }) => prepareOwnerRoomOperation(config,
      createSyncOperation('documents', document.id, document.id, document)));
    try {
      await vi.waitFor(() => expect(pendingUploads).toHaveLength(2));
      expect(getBlob).toHaveBeenCalledTimes(2);
      pendingUploads.shift()?.(new Response(null, { status: 204 }));
      await vi.waitFor(() => expect(getBlob).toHaveBeenCalledTimes(3));
    } finally {
      releaseAll = true;
      for (const finish of pendingUploads) finish(new Response(null, { status: 204 }));
      getBlob.mockRestore();
      await Promise.all(uploads);
    }
    expect(Object.values(useTransferStore.getState().items).map(({ name }) => name).sort())
      .toEqual(entries.map(({ document }) => document.title).sort());
  });

  it('uploads local PDF and thumbnail batches before publishing their document manifest', async () => {
    const pdfHash = await hashSource(await source.arrayBuffer());
    const pack = new Blob(['INKTHUMB']);
    const packHash = await hashSource(await pack.arrayBuffer());
    const thumbnailPacks = { pdfSha256: pdfHash, batches: [packHash, 'c'.repeat(64)] };
    const doc = { ...newDocument('pdf', 'Paper'), sourceSha256: pdfHash, thumbnailPacks };
    await inkDb.documents.put(doc);
    await inkDb.blobs.bulkPut([{ sha256: pdfHash, blob: source }, { sha256: packHash, blob: pack }]);
    const uploaded: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/api/blobs/check')) {
        return Response.json({ missing: JSON.parse(String(init?.body)).hashes, present: [] });
      }
      if (init?.method === 'HEAD' || input.endsWith('/presign-upload')) return new Response(null, { status: 404 });
      if (init?.method === 'PUT') {
        uploaded.push(new URL(input).pathname.split('/').at(-1)!);
        return new Response(null, { status: 204 });
      }
      throw new Error('Unexpected request');
    }));
    const prepared = await prepareOwnerRoomOperation(config, createSyncOperation('documents', doc.id, doc.id, doc));
    expect(uploaded).toEqual([pdfHash, packHash]);
    expect(prepared.value).toMatchObject({ thumbnailPacks });
  });

  it('pulls shelf metadata and vector annotations without fetching a document blob', async () => {
    const hash = await hashSource(await source.arrayBuffer());
    const cloud = api();
    const folder = { id: 'folder', name: 'Research', parentId: null, createdAt: 4, updatedAt: 4 };
    const book = { ...newDocument('pdf', 'Book', 'book'), sourceSha256: hash, folderId: folder.id, updatedAt: 4 };
    const docx = { ...newDocument('docx', 'Article', 'article'), sourceSha256: hash, updatedAt: 4 };
    cloud.remote(
      createSyncOperation('folders', folder.id, folder.id, folder, 4),
      createSyncOperation('documents', book.id, book.id, book, 4),
      createSyncOperation('documents', docx.id, docx.id, docx, 4),
      createSyncOperation('strokes', book.id, sampleStroke.id, sampleStroke, 4),
      ...(['notes', 'clips', 'images'] as const).map((collection) =>
        createSyncOperation(collection, book.id, collection, { id: collection, targetId: sampleStroke.targetId }, 4)),
    );
    const starter = { ...newDocument('board', 'Starter', 'default'), updatedAt: 0 };
    await inkDb.documents.put(starter);
    await inkDb.syncOps.put(createSyncOperation('documents', starter.id, starter.id, starter, 0));

    expect(await syncWorkspace(config)).toEqual({ cursor: 7, changed: true });
    expect(await inkDb.documents.get(book.id)).toMatchObject({ sourceSha256: hash, folderId: 'folder' });
    expect(await inkDb.documents.get(docx.id)).toMatchObject({ kind: 'docx', sourceSha256: hash });
    expect(await inkDb.folders.get(folder.id)).toEqual(folder);
    expect(await inkDb.strokes.get(sampleStroke.id)).toEqual(sampleStroke);
    expect(await inkDb.notes.get('notes')).toMatchObject({ targetId: sampleStroke.targetId });
    expect(await inkDb.clips.get('clips')).toMatchObject({ targetId: sampleStroke.targetId });
    expect(await inkDb.images.get('images')).toMatchObject({ targetId: sampleStroke.targetId });
    expect(await inkDb.blobs.count()).toBe(0);
    expect(await inkDb.syncOps.count()).toBe(0);
    expect(cloud.fetchMock.mock.calls.map(([url]) => new URL(url).pathname))
      .toEqual(['/api/sync/bootstrap-metadata', '/api/sync/ops', '/api/sync/session', '/api/snapshots']);
  });

  it('skips snapshots when seeding and purges legacy queued snapshot puts and deletes', async () => {
    const cloud = api();
    const workspace = newDocument('board', 'Study', 'study');
    await inkDb.documents.put(workspace);
    const local = await captureWorkspaceSnapshot(workspace.id, 'auto');
    const deleted = { ...local, id: 'deleted-locally' };
    await inkDb.syncOps.bulkPut([
      createSyncOperation('workspaceSnapshots', workspace.id, local.id, local),
      createSyncOperation('workspaceSnapshots', workspace.id, deleted.id),
    ]);
    cloud.remote(
      createSyncOperation('workspaceSnapshots', workspace.id, deleted.id, deleted),
      createSyncOperation('workspaceSnapshots', workspace.id, local.id),
    );

    expect(await syncWorkspace(config)).toMatchObject({ cursor: 3 });
    expect(cloud.pushed.map(({ collection }) => collection)).toEqual(['documents']);
    expect(await inkDb.syncOps.count()).toBe(0);
    expect(await inkDb.workspaceSnapshots.toCollection().primaryKeys()).toEqual([local.id]);
    expect(cloud.diskUploads).toEqual([]);
  });

  it('re-seeds newer persisted workspace groups and strokes and keeps current queued operations', async () => {
    const cloud = api();
    const workspace = { ...newDocument('board', 'Study', 'study'), updatedAt: 10 };
    const changed = { id: 'changed', targetId: 'board:study', createdAt: 5, updatedAt: 10 };
    const unchanged = { ...changed, id: 'unchanged' };
    cloud.remote(
      createSyncOperation('documents', workspace.id, workspace.id, workspace, workspace.updatedAt),
      createSyncOperation('strokes', workspace.id, changed.id, changed, changed.updatedAt),
      createSyncOperation('strokes', workspace.id, unchanged.id, unchanged, unchanged.updatedAt),
    );
    await syncWorkspace(config);
    expect(await inkDb.syncVersions.count()).toBe(3);

    const [state] = await inkDb.kv.where('key').startsWith('workspace-sync:').toArray();
    const snapshotDates = { [workspace.id]: 12 };
    await inkDb.kv.put({ ...state, value: { ...(state.value as object), seeded: false, snapshotDates } });
    const groups = [{ id: 'research', name: 'Research', order: 0 }];
    await inkDb.documents.update(workspace.id, {
      workspace: { ...resolveStudyWorkspace(workspace, []), groups }, updatedAt: 20,
    });
    await inkDb.strokes.update(changed.id, { updatedAt: 21 });
    const queuedStroke = { ...(await inkDb.strokes.get(changed.id))!, id: 'already-queued' };
    await inkDb.strokes.put(queuedStroke);
    const queued = createSyncOperation('strokes', workspace.id, queuedStroke.id, queuedStroke, queuedStroke.updatedAt);
    await inkDb.syncOps.put(queued);

    await syncWorkspace(config);

    expect(cloud.cursors).toEqual([0, 3, 3]);
    expect(cloud.pushed).toHaveLength(3);
    expect(cloud.pushed).toEqual(expect.arrayContaining([
      expect.objectContaining({ collection: 'documents', entityId: workspace.id, timestamp: 20, value: expect.objectContaining({
        workspace: expect.objectContaining({ groups }),
      }) }),
      expect.objectContaining({ collection: 'strokes', entityId: changed.id, timestamp: 21 }),
      expect.objectContaining({ opId: queued.opId }),
    ]));
    const finalState = (await inkDb.kv.get(state.key))?.value;
    expect(finalState).toMatchObject({ cursor: 6, snapshotDates });
    expect(finalState).not.toHaveProperty('seeded');
  });

  it('runs the per-workspace rolling cap before fetching remote changes', async () => {
    const cloud = api();
    const workspace = newDocument('board', 'Study', 'study');
    await inkDb.documents.put(workspace);
    const local = await captureWorkspaceSnapshot(workspace.id, 'auto');
    await inkDb.workspaceSnapshots.bulkPut(Array.from({ length: 41 }, (_, index) => ({
      ...local, id: `old-${index}`, createdAt: index,
    })));
    const remote = newDocument('board', 'Remote', 'remote');
    cloud.remote(createSyncOperation('documents', remote.id, remote.id, remote));
    const onShelfPulled = vi.fn(async () => {
      expect(await inkDb.workspaceSnapshots.count()).toBe(AUTO_SNAPSHOT_MAX_COUNT);
    });

    await syncWorkspace(config, onShelfPulled);
    expect(onShelfPulled).toHaveBeenCalled();
    expect(await inkDb.workspaceSnapshots.bulkGet(['old-0', 'old-1'])).toEqual([undefined, undefined]);
    expect(await inkDb.workspaceSnapshots.get('old-2')).toBeDefined();
    expect(cloud.diskUploads).toEqual([]);
  });

  it('keeps captures offline and uploads only dehydrated manual and safety snapshots on sync', async () => {
    const cloud = api();
    cloud.setDiskOnline(false);
    useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, ...config, syncEnabled: true } });
    const workspace = newDocument('board', 'Study', 'study');
    await inkDb.documents.put(workspace);
    await inkDb.clips.put(clip);
    await inkDb.images.put(image);
    const auto = await captureWorkspaceSnapshot(workspace.id, 'auto');
    const manual = await captureWorkspaceSnapshot(workspace.id, 'manual', 'Milestone');
    const safety = await captureWorkspaceSnapshot(workspace.id, 'safety');

    await syncWorkspace(config);
    expect(await inkDb.workspaceSnapshots.count()).toBe(3);
    expect(cloud.diskUploads).toEqual([]);

    cloud.setDiskOnline(true);
    await syncWorkspace(config);
    expect(cloud.diskUploads.map(({ id }) => id).sort()).toEqual([manual.id, safety.id].sort());
    expect(cloud.disk.has(auto.id)).toBe(false);
    expect(cloud.pushed.some(({ collection }) => collection === 'workspaceSnapshots')).toBe(false);
    expect(JSON.stringify(cloud.diskUploads)).not.toContain('data:image/');
    expect(JSON.stringify(cloud.diskUploads).length).toBeLessThan(imageDataUrl.length / 10);
    const clipRef = cloud.disk.get(manual.id)?.payload.clipsByTarget[clip.targetId][0];
    expect(clipRef).toMatchObject({ imageDataUrl: '', imageBlobHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(cloud.disk.get(safety.id)?.payload.imagesByTarget[image.targetId][0]).toMatchObject({ imageDataUrl: '', imageBlobHash: clipRef?.imageBlobHash });

    cloud.setDiskOnline(false);
    await deleteWorkspaceSnapshot(manual.id);
    expect(await inkDb.workspaceSnapshots.get(manual.id)).toBeUndefined();
    await syncWorkspace(config);
    expect(cloud.disk.has(manual.id)).toBe(true);
    cloud.setDiskOnline(true);
    await syncWorkspace(config);
    expect(cloud.disk.has(manual.id)).toBe(false);
    expect(await inkDb.workspaceSnapshots.get(manual.id)).toBeUndefined();
    expect(cloud.fetchMock.mock.calls).toContainEqual([
      `${config.serverUrl}/api/snapshots/${manual.id}?workspaceId=study`, expect.objectContaining({ method: 'DELETE' }),
    ]);
  });

  it('merges cloud metadata and loads the disk payload on preview', async () => {
    const cloud = api();
    useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, ...config, syncEnabled: true } });
    const workspace = newDocument('board', 'Study', 'study');
    await inkDb.documents.put(workspace);
    const local = await captureWorkspaceSnapshot(workspace.id, 'auto');
    const remote = { ...local, id: 'cloud snapshot', kind: 'manual' as const, label: 'Cloud milestone' };
    cloud.disk.set(remote.id, remote);
    cloud.disk.set('cloud-auto', { ...local, id: 'cloud-auto' });

    await syncWorkspace(config);
    const metadata = await inkDb.workspaceSnapshots.get(remote.id);
    expect(metadata).toMatchObject({ id: remote.id, cloudOnly: true, storageSource: 'cloud', byteSize: 512 });
    expect(metadata).not.toHaveProperty('payload');
    expect(await inkDb.workspaceSnapshots.get('cloud-auto')).toBeUndefined();
    const url = `${config.serverUrl}/api/snapshots/cloud%20snapshot?workspaceId=study`;
    expect(cloud.fetchMock.mock.calls.map(([request]) => request)).not.toContain(url);
    expect(metadata).toBeDefined();
    await useInkStore.getState().enterTimeMachinePreview(metadata!);
    expect(useInkStore.getState().timeMachinePreview?.snapshot).toMatchObject({
      id: remote.id, payload: { rootDoc: { id: workspace.id, title: workspace.title } },
    });
    expect(cloud.fetchMock.mock.calls.map(([request]) => request)).toContain(url);
    expect(await inkDb.workspaceSnapshots.get(remote.id)).toHaveProperty('payload');
  });

  it('sends legacy document snapshots with hashes for inline clip and image media', async () => {
    const cloud = api();
    const workspace = newDocument('board', 'Study', 'study');
    await inkDb.documents.put(workspace);
    await inkDb.clips.put(clip);
    await inkDb.images.put(image);

    await syncWorkspace({ ...config, snapshotIntervalMinutes: 1 });
    expect(cloud.documentSnapshots).toHaveLength(1);
    const { clips, images } = cloud.documentSnapshots[0].state;
    expect(clips[0]).toMatchObject({ ...clip, imageDataUrl: '', imageBlobHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(images[0]).toMatchObject({ ...image, imageDataUrl: '', imageBlobHash: clips[0].imageBlobHash });
    expect(await inkDb.clips.get(clip.id)).toEqual(clip);
    expect(await inkDb.images.get(image.id)).toEqual(image);
  });

  it('seeds the starter board after its first content edit following the initial sync', async () => {
    const cloud = api();
    const starter = { ...newDocument('board', 'Starter', 'default'), updatedAt: 0 };
    await inkDb.documents.put(starter);
    await syncWorkspace(config);
    expect(cloud.pushed).toEqual([]);

    const stroke = { ...sampleStroke, targetId: 'board:default' };
    await inkDb.syncOps.put(createSyncOperation('strokes', starter.id, stroke.id, stroke, 5));
    await syncWorkspace(config);
    expect(cloud.pushed).toEqual(expect.arrayContaining([
      expect.objectContaining({ collection: 'documents', entityId: starter.id }),
      expect.objectContaining({ collection: 'strokes', entityId: stroke.id }),
    ]));
  });

  it('publishes cloud metadata before starting a pending upload', async () => {
    const hash = await hashSource(await source.arrayBuffer());
    const local = { ...newDocument('pdf', 'Local PDF', 'local'), sourceSha256: hash };
    const remote = newDocument('board', 'Cloud board', 'remote');
    await inkDb.documents.put(local);
    await inkDb.blobs.put({ sha256: hash, blob: source });
    const calls: string[] = [];
    let uploaded = false;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/api/sync/bootstrap-metadata') {
        return Response.json({ cursor: 1, documents: [remote], folders: [], toolPresets: [], sessionState: null });
      }
      if (init?.method === 'PUT') {
        expect(calls).toContain('shelf ready');
        expect(Object.values(useTransferStore.getState().items)).toContainEqual(expect.objectContaining({
          sha256: hash, name: 'Local PDF', documentId: local.id, direction: 'upload', status: 'active',
        }));
        uploaded = true;
        return Response.json({ sha256: hash, stored: true });
      }
      if (url.pathname === '/api/blobs/check') return Response.json({ present: [], missing: [hash] });
      if (init?.method === 'POST') return Response.json({ cursors: [2] });
      return Response.json({ operations: [], cursor: 2, hasMore: false });
    }));
    const onShelfPulled = vi.fn(async () => {
      expect(await inkDb.documents.get(remote.id)).toMatchObject({ id: remote.id });
      expect(uploaded).toBe(false);
      calls.push('shelf ready');
    });

    await syncWorkspace(config, onShelfPulled);
    expect(onShelfPulled).toHaveBeenCalledOnce();
    expect(uploaded).toBe(true);
  });

  it('streams progress to concurrent callers, verifies the digest and caches the shared download', async () => {
    const hash = await hashSource(await source.arrayBuffer());
    const bytes = new TextEncoder().encode(contents);
    let finishResponse!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 4));
        finishResponse = () => { controller.enqueue(bytes.slice(4)); controller.close(); };
      },
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValue(new Response(stream, {
      headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(bytes.byteLength) },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const firstProgress = vi.fn();
    const secondProgress = vi.fn();
    const first = downloadDocumentBlob(config, hash, firstProgress);
    const second = downloadDocumentBlob(config, hash, secondProgress);
    try {
      await vi.waitFor(() => {
        for (const callback of [firstProgress, secondProgress]) {
          expect(callback).toHaveBeenCalledWith({ loaded: 4, total: bytes.byteLength, percent: 4 / bytes.byteLength * 100 });
        }
      });
    } finally {
      finishResponse();
    }
    const [firstBlob, secondBlob] = await Promise.all([first, second]);
    expect(firstBlob).toBe(secondBlob);
    expect(firstBlob.type).toBe('application/pdf');
    expect(await firstBlob.text()).toBe(contents);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(`${config.serverUrl}/api/blobs/${hash}`);
    for (const callback of [firstProgress, secondProgress]) {
      expect(callback).toHaveBeenLastCalledWith({ loaded: bytes.byteLength, total: bytes.byteLength, percent: 100 });
    }
    expect(await (await inkDb.blobs.get(hash))?.blob.text()).toBe(contents);
    expect(await (await downloadDocumentBlob(config, hash)).text()).toBe(contents);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects corrupt bytes and allows retry with the response.blob fallback and unknown length', async () => {
    const hash = await hashSource(await source.arrayBuffer());
    const fallback = { ok: true, headers: new Headers(), body: null, blob: vi.fn().mockResolvedValue(source) };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ direct: false })).mockResolvedValueOnce(new Response('corrupted'))
      .mockResolvedValueOnce(Response.json({ direct: false })).mockResolvedValueOnce(fallback);
    vi.stubGlobal('fetch', fetchMock);
    await expect(downloadDocumentBlob(config, hash)).rejects.toThrow('文件校验失败');
    expect(await inkDb.blobs.get(hash)).toBeUndefined();
    const onProgress = vi.fn();
    expect(await downloadDocumentBlob(config, hash, onProgress)).toBe(source);
    expect(fallback.blob).toHaveBeenCalledOnce();
    expect(onProgress).toHaveBeenLastCalledWith({ loaded: source.size, total: null, percent: null });
  });

  it('isolates failures from a replaced session while downloading the same blob', async () => {
    const hash = await hashSource(await source.arrayBuffer());
    let rejectOldSession!: (response: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => { rejectOldSession = resolve; });
    const fetchMock = vi.fn()
      .mockReturnValueOnce(oldResponse)
      .mockResolvedValueOnce(Response.json({ direct: false }))
      .mockResolvedValueOnce(new Response(source));
    vi.stubGlobal('fetch', fetchMock);
    const old = downloadDocumentBlob(config, hash);
    const oldResult = expect(old).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const next = downloadDocumentBlob({ ...config, authToken: 'refreshed-session' }, hash);
    rejectOldSession(Response.json({}, { status: 401 }));
    await oldResult;
    expect(await (await next).text()).toBe(contents);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('pushes a cloud-only book reading state and applies newer reading state on a second device', async () => {
    const hash = await hashSource(await source.arrayBuffer());
    const cloud = api();
    const book = { ...newDocument('pdf', 'Book', 'book'), sourceSha256: hash, updatedAt: 9 };
    cloud.remote(createSyncOperation('documents', book.id, book.id, book, 9));
    await syncWorkspace(config);
    useInkStore.setState({ documents: [(await inkDb.documents.get(book.id))!] });
    updateReadingState(book.id, { page: 8, zoom: 1.7, scrollY: 330 });
    await flushLibrary();
    const [queued] = await inkDb.syncOps.toArray();
    expect(queued).toMatchObject({ collection: 'documents', entityId: book.id, value: { readingState: { page: 8, zoom: 1.7, scrollY: 330 } } });
    expect(queued.timestamp).toBeGreaterThan(book.updatedAt);
    await syncWorkspace(config);
    expect(cloud.pushed).toEqual([expect.objectContaining({ opId: queued.opId })]);
    expect(cloud.fetchMock).toHaveBeenCalledWith(`${config.serverUrl}/api/blobs/check`, expect.objectContaining({ method: 'POST' }));
    expect(await inkDb.blobs.count()).toBe(0);

    // Recreate the local workspace, then give the second device its previously synced copy.
    await inkDb.delete();
    await inkDb.open();
    await inkDb.documents.put({ ...book, readingState: { ...defaultReadingState, page: 2 } });
    await syncWorkspace({ ...config, authToken: 'another-device-session' });
    expect((await inkDb.documents.get(book.id))?.readingState).toMatchObject({ page: 8, zoom: 1.7, scrollY: 330 });
    const updatedAt = queued.timestamp + 1;
    const newer = { ...book, updatedAt, readingState: { page: 10 } };
    cloud.remote(createSyncOperation('documents', book.id, book.id, newer, updatedAt));
    await syncWorkspace({ ...config, authToken: 'refreshed-session' });
    expect(cloud.cursors.at(-1)).toBeGreaterThan(0);
    expect((await inkDb.documents.get(book.id))?.readingState).toMatchObject({ page: 10, zoom: 1.7, scrollY: 330 });
  });

  it('blocks a different account from syncing a previously linked local workspace', async () => {
    const cloud = api();
    await syncWorkspace(config);
    const other = { ...config, authToken: 'other-session', accountId: 'other-account' };
    const local = newDocument('board', 'Account private board', 'account-board');
    await inkDb.documents.put(local);
    await inkDb.syncOps.put(createSyncOperation('documents', local.id, local.id, local));
    await expect(assertWorkspaceSyncAccount(other)).rejects.toThrow('原账户');
    await expect(syncWorkspace(other)).rejects.toThrow('原账户');
    await expect(syncWorkspace({ serverUrl: config.serverUrl })).rejects.toThrow('原账户');
    expect(cloud.fetchMock).toHaveBeenCalledTimes(4);
    expect(await inkDb.syncOps.count()).toBe(1);
  });

  it('migrates a legacy session cursor and version to the stable account scope', async () => {
    const cloud = api();
    const book = newDocument('board', 'Legacy board', 'book');
    cloud.remote(createSyncOperation('documents', book.id, book.id, book, book.updatedAt));
    await syncWorkspace({ ...config, accountId: undefined });
    await syncWorkspace(config);
    await syncWorkspace({ ...config, authToken: 'refreshed-session' });
    expect(cloud.cursors).toEqual([0, 1, 1]);
    expect(cloud.pushed).toEqual([]);
    expect(await inkDb.syncVersions.count()).toBe(2);
  });

  it('normalizes same-origin URLs and keeps the public config local by default', () => {
    vi.stubGlobal('location', { origin: 'https://ink.example.test' });
    expect(normalizeSyncUrl('')).toBe('https://ink.example.test');
    expect(normalizeSyncUrl('/gateway/')).toBe('https://ink.example.test/gateway');
    expect(normalizeSyncUrl(config.serverUrl)).toBe(config.serverUrl);
    expect(() => normalizeSyncUrl('//different.example.test')).toThrow();
    expect(suiteConfig.enabled).toBe(false);
    expect(suiteConfig.cloud).toBeUndefined();
  });

  it('preserves HTTP status and detail for expired sessions', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ detail: 'Session expired' }, { status: 401 })));
    const result = createSyncClient(config).getMe();
    await expect(result).rejects.toBeInstanceOf(SyncHttpError);
    await expect(result).rejects.toMatchObject({ status: 401, detail: 'Session expired' });
  });

  it('times out auth and session metadata while allowing a long blob download', async () => {
    vi.useFakeTimers();
    try {
      let finishBlob!: (response: Response) => void;
      const fetcher = vi.fn((url: string, { signal }: RequestInit) => new Promise<Response>((resolve, reject) => {
        if (url.includes('/api/blobs/book/url?')) resolve(Response.json({ direct: false }));
        if (url.endsWith('/api/blobs/book')) finishBlob = resolve;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      vi.stubGlobal('fetch', fetcher);
      const client = createSyncClient(config);
      const auth = expect(client.getMe()).rejects.toMatchObject({ name: 'TimeoutError' });
      const state = expect(client.getSessionState()).rejects.toMatchObject({ name: 'TimeoutError' });
      const download = client.getBlob('book');
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
      // v0.2.11：会话状态放宽到 30s（快照上传级），不再与 15s 请求窗口同步掐断。
      await vi.advanceTimersByTimeAsync(SESSION_STATE_TIMEOUT_MS);
      await Promise.all([auth, state]);
      expect(fetcher.mock.calls[3][1].signal).toBeUndefined();
      finishBlob(new Response('pdf bytes'));
      expect(await (await download).text()).toBe('pdf bytes');
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows slow operation pushes and pulls with caller cancellation signals', async () => {
    vi.useFakeTimers();
    try {
      const pushed = { cursors: [1] };
      const pulled = { operations: [], cursor: 1, hasMore: false };
      const fetcher = vi.fn(async (_url: string, { method, signal }: RequestInit) => {
        await new Promise<void>((resolve) => setTimeout(resolve, REQUEST_TIMEOUT_MS + 1));
        signal?.throwIfAborted();
        return Response.json(method === 'POST' ? pushed : pulled);
      });
      vi.stubGlobal('fetch', fetcher);
      const client = createSyncClient(config);
      const { signal } = new AbortController();
      const requests = Promise.allSettled([
        client.pushOperations([createSyncOperation('strokes', 'book', sampleStroke.id, sampleStroke)], undefined, signal),
        client.pullOperations(1, signal),
      ]);
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
      expect(await requests).toEqual([
        { status: 'fulfilled', value: pushed },
        { status: 'fulfilled', value: pulled },
      ]);
      expect(fetcher.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
      expect(fetcher.mock.calls[0][1].signal).not.toBe(signal);
      expect(fetcher.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
      expect(fetcher.mock.calls[1][1].signal).not.toBe(signal);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stalls a silent sync request after the configured idle interval', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn((_url: string, { signal }: RequestInit) => new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      vi.stubGlobal('fetch', fetcher);
      const pending = createSyncClient({ ...config, idleTimeoutMs: 75 }).pushOperations([]);
      const result = expect(pending).rejects.toMatchObject({ name: 'SyncStallError', stage: 'push', requestId: expect.any(String) });
      await vi.advanceTimersByTimeAsync(76);
      await result;
      expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('stores a 409 conflict on queued operations and suppresses silent resubmission', async () => {
    const cloud = api();
    cloud.setPushStatus(409);
    const operation = createSyncOperation('strokes', 'study', sampleStroke.id, sampleStroke);
    await inkDb.syncOps.put(operation);
    await expect(syncWorkspace(config)).rejects.toMatchObject({ status: 409 });
    const saved = await inkDb.syncOps.get(operation.opId);
    expect(saved?.lastConflict).toMatchObject({ code: 'opid_payload_mismatch', opId: operation.opId, collection: 'strokes' });
    await syncWorkspace(config);
    expect(cloud.fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/api/sync/ops') && init?.method === 'POST')).toHaveLength(1);

    cloud.setPushStatus(200);
    const unblocked = createSyncOperation('strokes', 'study', 'new-stroke', { ...sampleStroke, id: 'new-stroke' });
    await inkDb.syncOps.put(unblocked);
    await syncWorkspace(config);
    expect(cloud.pushed.map(({ opId }) => opId)).toEqual([unblocked.opId]);
    expect((await inkDb.syncOps.get(operation.opId))?.lastConflict).toEqual(saved?.lastConflict);
  });

  it('reports sync phase and page progress through the callback', async () => {
    api();
    const operation = createSyncOperation('strokes', 'study', sampleStroke.id, sampleStroke);
    await inkDb.syncOps.put(operation);
    const progress: string[] = [];
    await syncWorkspace(config, undefined, { onProgress: ({ stage }) => progress.push(stage) });
    const pushIndex = progress.indexOf('push');
    const pullIndex = progress.lastIndexOf('pull');
    expect([progress[0], progress[pushIndex], progress[pullIndex], progress.at(-1)])
      .toEqual(['flush', 'push', 'pull', 'done']);
    expect(pushIndex).toBeGreaterThan(0);
    expect(pullIndex).toBeGreaterThan(pushIndex);
  });
});
