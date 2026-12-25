import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { createDockGroup, splitGroupWithTab } from '../../store/dockLayout';
import { flushLibrary, initializeLibrary, newDocument, refreshLibrary } from '../../store/library';
import { initialLibrary } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import type { RemoteSessionState, SpatialLink, ToolSet, WorkspaceSnapshot } from '../../types/ink';
import { convertPptxToPdf, fetchConvertCapabilities } from '../pptxConverter';
import {
  applyRemoteSessionState, evaluateSessionHandoff, getOrCreateDeviceId, isRemoteSessionState, processRemoteSessionHandoff,
  REMOTE_SESSION_KV_KEY, scheduleSessionStatePush, SESSION_STATE_ENTITY_ID,
} from '../sessionHandoff';
import { createSyncClient, createSyncOperation, documentIdForTarget, type RemoteOperation, type SyncOperation } from '../syncClient';
import { syncWorkspace } from '../workspaceSync';

const serverUrl = 'https://sync.example.test';
const session: RemoteSessionState = {
  id: SESSION_STATE_ENTITY_ID, kind: 'session-state', view: 'workspace', activeWorkspaceId: 'study',
  openWorkspaceIds: ['study'], activeDocId: 'book', activePage: 3, updatedAt: 200, deviceId: 'remote-device',
};

beforeEach(async () => { await inkDb.open(); });

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await flushLibrary();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  useInkStore.setState({ ...initialLibrary, localLastInteractionAt: 0, userHasNavigatedLocally: false, pendingRemoteHandoff: null });
});

describe('presentation conversion', () => {
  it('posts raw bytes with an accepted MIME type and encoded filename, and returns the PDF', async () => {
    const file = new File(['slides'], '讲义 1.pptx', { type: 'application/zip' });
    const progress = vi.fn();
    const fetch = vi.fn(async () => new Response('%PDF-1.7', {
      headers: { 'Content-Type': 'application/pdf; charset=binary', 'X-InkOS-Converter': 'upstream' },
    }));
    vi.stubGlobal('fetch', fetch);
    const result = await convertPptxToPdf(file, { serverUrl: `${serverUrl}/gateway/`, authToken: ' token ', onProgress: progress });

    const filename = encodeURIComponent(file.name);
    expect(fetch).toHaveBeenCalledWith(`${serverUrl}/gateway/api/convert/pptx?filename=${filename}`, expect.objectContaining({
      method: 'POST', body: file, headers: new Headers({ 'X-Filename': filename, 'Authorization': 'Bearer token',
        'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }),
    }));
    expect(result).toMatchObject({ ok: true, converter: 'upstream' });
    if (result.ok) expect(await result.blob.text()).toBe('%PDF-1.7');
    expect(progress.mock.calls).toEqual([[0], [100]]);
  });

  it.each([[501, 'NOT_IMPLEMENTED'], [413, 'ERROR'], [422, 'ERROR'], [200, 'ERROR']] as const)(
    'uses same-origin conversion and maps HTTP %i to %s', async (status, code) => {
      vi.stubGlobal('location', { origin: serverUrl });
      const fetch = vi.fn(async () => status === 501
        ? Response.json({ code: 'pptx_converter_unavailable' }, { status })
        : new Response('not a PDF', { status }));
      vi.stubGlobal('fetch', fetch);
      const file = new File(['slides'], 'slides.PPT');
      await expect(convertPptxToPdf(file, {})).resolves.toMatchObject({ ok: false, code });
      expect(fetch).toHaveBeenCalledWith(`${serverUrl}/api/convert/pptx?filename=slides.PPT`, expect.objectContaining({
        headers: new Headers({ 'Content-Type': 'application/vnd.ms-powerpoint', 'X-Filename': 'slides.PPT' }),
      }));
    },
  );

  it('reports unavailable origins and network failures as offline', async () => {
    vi.stubGlobal('location', { origin: 'null' });
    const fetch = vi.fn(async () => { throw new TypeError('network unavailable'); });
    vi.stubGlobal('fetch', fetch);
    const file = new File(['slides'], 'slides.pptx');
    await expect(convertPptxToPdf(file, {})).resolves.toMatchObject({ ok: false, code: 'OFFLINE' });
    expect(fetch).not.toHaveBeenCalled();
    await expect(convertPptxToPdf(file, { serverUrl })).resolves.toMatchObject({ ok: false, code: 'OFFLINE' });
  });

  it('discovers the configured backend with an authenticated GET', async () => {
    const fetch = vi.fn(async () => Response.json({ pptx: true, backend: 'upstream' }));
    vi.stubGlobal('fetch', fetch);
    await expect(fetchConvertCapabilities({ serverUrl: `${serverUrl}/gateway/`, authToken: ' token ' }))
      .resolves.toEqual({ pptx: true, backend: 'upstream' });
    expect(fetch).toHaveBeenCalledWith(`${serverUrl}/gateway/api/convert/capabilities`, expect.objectContaining({
      method: 'GET', headers: expect.any(Headers),
    }));
  });

  it('defaults to an unavailable converter when discovery fails', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ pptx: true, backend: 'unknown' }))
      .mockResolvedValueOnce(new Response('invalid JSON'))
      .mockRejectedValueOnce(new TypeError('network unavailable'));
    vi.stubGlobal('fetch', fetch);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(fetchConvertCapabilities({ serverUrl })).resolves.toEqual({ pptx: false, backend: 'none' });
    }
  });
});

describe('session sync client', () => {
  it('gets the enveloped session and sends the raw session in a dedicated PUT', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ sessionState: session }))
      .mockResolvedValueOnce(Response.json({ sessionState: session }))
      .mockResolvedValueOnce(Response.json({ sessionState: null }));
    vi.stubGlobal('fetch', fetch);
    const client = createSyncClient({ serverUrl, authToken: 'token' });

    await expect(client.getSessionState()).resolves.toEqual(session);
    await expect(client.putSessionState(session)).resolves.toBeUndefined();
    await expect(client.getSessionState()).resolves.toBeNull();
    expect(fetch).toHaveBeenNthCalledWith(1, `${serverUrl}/api/sync/session`, expect.objectContaining({
      method: 'GET', headers: expect.any(Headers),
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, `${serverUrl}/api/sync/session`, expect.objectContaining({
      method: 'PUT', body: JSON.stringify(session),
      headers: expect.any(Headers),
    }));
    for (const [, request] of fetch.mock.calls) {
      expect(request?.headers instanceof Headers ? request.headers.get('X-Client-Request-Id') : null).toMatch(/^[0-9a-f-]{36}$/i);
    }
  });

  it.each([404, 405])('tolerates HTTP %i when the dedicated endpoints are unavailable', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
    const client = createSyncClient({ serverUrl });
    await expect(client.getSessionState()).resolves.toBeNull();
    await expect(client.putSessionState(session)).resolves.toBeUndefined();
  });

  it('propagates errors from supported dedicated endpoints', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 500 })));
    const client = createSyncClient({ serverUrl });
    await expect(client.getSessionState()).rejects.toMatchObject({ status: 500 });
    await expect(client.putSessionState(session)).rejects.toMatchObject({ status: 500 });
  });

  it('passes optional top-level session state through operations POST and GET', async () => {
    const op = createSyncOperation('settings', 'device', 'theme', { id: 'theme' });
    const delta = { operations: [{ ...op, cursor: 8 }], cursor: 8, hasMore: false, sessionState: session };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ cursors: [8], sessionState: session }))
      .mockResolvedValueOnce(Response.json(delta))
      .mockResolvedValueOnce(Response.json({ cursors: [] }));
    vi.stubGlobal('fetch', fetch);
    const client = createSyncClient({ serverUrl });

    await expect(client.pushOperations([op], session)).resolves.toEqual({ cursors: [8], sessionState: session });
    await expect(client.pullOperations(7)).resolves.toEqual(delta);
    await expect(client.pushOperations([])).resolves.toEqual({ cursors: [] });
    expect(fetch).toHaveBeenNthCalledWith(1, `${serverUrl}/api/sync/ops`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ operations: [op], sessionState: session }),
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, `${serverUrl}/api/sync/ops?since=7&limit=1000`, expect.objectContaining({ method: 'GET' }));
    expect(fetch).toHaveBeenNthCalledWith(3, `${serverUrl}/api/sync/ops`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ operations: [] }),
    }));
  });
});

describe('session handoff', () => {
  it('only auto-applies a newer foreign session before local navigation', () => {
    expect(evaluateSessionHandoff(undefined, 'local', 0, false)).toEqual({ action: 'ignore' });
    expect(evaluateSessionHandoff(session, session.deviceId, 0, false)).toEqual({ action: 'ignore' });
    expect(evaluateSessionHandoff(session, 'local', session.updatedAt, true)).toEqual({ action: 'ignore' });
    expect(evaluateSessionHandoff(session, 'local', 199, false)).toEqual({ action: 'apply', remote: session });
    expect(evaluateSessionHandoff(session, 'local', 199, true)).toEqual({ action: 'notify', remote: session });
  });

  it('persists a stable device ID and debounces the latest session into the sync queue', async () => {
    const [deviceId, concurrent] = await Promise.all([getOrCreateDeviceId(), getOrCreateDeviceId()]);
    expect(concurrent).toBe(deviceId);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(1_000);
    scheduleSessionStatePush({ view: 'library', activeWorkspaceId: null, openWorkspaceIds: ['old'] });
    await vi.advanceTimersByTimeAsync(1_000);
    scheduleSessionStatePush(session);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(await inkDb.syncOps.count()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(async () => expect(await inkDb.syncOps.toArray()).toEqual([
      expect.objectContaining({ action: 'put', collection: 'workspaces', documentId: SESSION_STATE_ENTITY_ID,
        entityId: SESSION_STATE_ENTITY_ID, timestamp: 2_000, value: { ...session, deviceId, updatedAt: 2_000 } }),
    ]));
    expect((await inkDb.kv.get('local-session-state'))?.value).toEqual({ ...session, deviceId, updatedAt: 2_000 });
  });

  it('restores the active workspace and child page, then switches back to the library', async () => {
    await inkDb.documents.bulkPut([
      newDocument('board', 'Study', 'study'),
      { ...newDocument('pdf', 'Book', 'book'), parentWorkspaceId: 'study', pageCount: 6 },
    ]);
    await initializeLibrary();
    await applyRemoteSessionState(session);
    const state = useInkStore.getState();
    expect(state).toMatchObject({ activeTabId: 'study', openTabIds: ['study'], userHasNavigatedLocally: false });
    expect(state.documents.find(({ id }) => id === 'study')?.workspace?.focusedDocId).toBe('book');
    expect(state.documents.find(({ id }) => id === 'book')?.readingState.page).toBe(3);
    await applyRemoteSessionState({ ...session, view: 'library', activeWorkspaceId: null });
    expect(useInkStore.getState().activeTabId).toBeNull();
  });

  it('round-trips recursive docking and group focus for each open workspace through account session state', async () => {
    const workspace = newDocument('board', 'Study', 'study');
    const book = { ...newDocument('pdf', 'Book', 'book'), parentWorkspaceId: 'study', pageCount: 6 };
    const other = newDocument('board', 'Another workspace', 'other');
    await inkDb.documents.bulkPut([workspace, book, other]);
    await initializeLibrary();
    const main = createDockGroup('reading', [{ id: 'book', kind: 'pdf', docId: 'book' }]);
    const studyDock = splitGroupWithTab(main, 'reading', 'right',
      { id: 'notes', kind: 'companion-notes', docId: 'book', followMode: 'pinned', pinnedPage: 2 });
    const otherDock = createDockGroup('board-group', [{ id: 'board-tab', kind: 'canvas', canvasId: 'other' }]);
    const accountSession: RemoteSessionState = { ...session, openWorkspaceIds: ['study', 'other'], dockLayouts: {
      study: { dockRoot: studyDock, activeGroupId: 'dock-group' },
      other: { dockRoot: otherDock, activeGroupId: otherDock.id },
    } };
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ sessionState: accountSession }));
    vi.stubGlobal('fetch', fetch);
    const client = createSyncClient({ serverUrl });
    await client.putSessionState(accountSession);
    expect(JSON.parse(fetch.mock.calls[0]?.[1]?.body as string)).toEqual(accountSession);
    const incoming = await client.getSessionState();
    expect(isRemoteSessionState(incoming)).toBe(true);
    await applyRemoteSessionState(incoming!);
    expect(await inkDb.documents.get('study')).toMatchObject({ workspace: accountSession.dockLayouts!.study });
    expect(await inkDb.documents.get('other')).toMatchObject({ workspace: accountSession.dockLayouts!.other });
    expect((await inkDb.documents.get('book'))?.readingState.page).toBe(3);
    expect(useInkStore.getState()).toMatchObject({ activeTabId: 'study', openTabIds: ['study', 'other'], userHasNavigatedLocally: false });
  });

  it('offers the handoff during local use without reopening a dismissed banner', async () => {
    const workspace = newDocument('board', 'Study', 'study');
    await inkDb.documents.put(workspace);
    useInkStore.setState({ documents: [workspace], libraryReady: true, userHasNavigatedLocally: true, localLastInteractionAt: 199 });
    await inkDb.kv.put({ key: REMOTE_SESSION_KV_KEY, value: session });
    await processRemoteSessionHandoff();
    expect(useInkStore.getState()).toMatchObject({ activeTabId: null, pendingRemoteHandoff: session });
    useInkStore.getState().dismissPendingRemoteHandoff();
    await processRemoteSessionHandoff();
    expect(useInkStore.getState().pendingRemoteHandoff).toBeNull();
  });

  it('keeps a cold handoff pending until its workspace metadata arrives', async () => {
    await initializeLibrary();
    await inkDb.kv.put({ key: REMOTE_SESSION_KV_KEY, value: session });
    await processRemoteSessionHandoff();
    expect(useInkStore.getState().activeTabId).toBeNull();
    await inkDb.documents.bulkPut([
      newDocument('board', 'Study', 'study'),
      { ...newDocument('pdf', 'Book', 'book'), parentWorkspaceId: 'study', pageCount: 6 },
    ]);
    await refreshLibrary();
    await processRemoteSessionHandoff();
    expect(useInkStore.getState()).toMatchObject({ activeTabId: 'study', pdfCurrentPage: 3, userHasNavigatedLocally: false });
  });
});

describe('Wave 3B sync integration', () => {
  it('boots an empty library and drops only a pristine starter board after a pull', async () => {
    await initializeLibrary();
    expect(useInkStore.getState()).toMatchObject({ documents: [], openTabIds: [], activeTabId: null, recentIds: [] });
    const starter = { ...newDocument('board', '无限白板', 'default'), updatedAt: 0 };
    await inkDb.documents.put(starter);
    await inkDb.syncOps.put(createSyncOperation('documents', starter.id, starter.id, starter, 0));

    const workspace = newDocument('board', 'Study', 'study');
    const pull = vi.fn(async (url: string) => ['/api/sync/bootstrap-metadata', '/api/sync/session'].includes(new URL(url).pathname)
      ? new Response(null, { status: 404 })
      : Response.json({ cursor: 1, hasMore: false, operations: [
        { ...createSyncOperation('documents', workspace.id, workspace.id, workspace), cursor: 1 },
      ] }));
    vi.stubGlobal('fetch', pull);
    await syncWorkspace({ serverUrl }, refreshLibrary);
    expect(await inkDb.documents.get('default')).toBeUndefined();
    expect(useInkStore.getState().documents.map(({ id }) => id)).toEqual(['study']);
    expect(pull.mock.calls.map(([url]) => new URL(url).pathname))
      .toEqual(['/api/sync/bootstrap-metadata', '/api/sync/ops', '/api/sync/session', '/api/snapshots']);
  });

  it('routes workspace targets and applies new collections while ignoring legacy snapshot operations', async () => {
    const targetId = 'workspace-canvas:study:canvas-a';
    expect(documentIdForTarget(targetId)).toBe('study');
    const anchor = { docId: 'study', targetId, bbox: { minX: 0, minY: 0, maxX: 10, maxY: 10 }, kind: 'canvas-selection' } as const;
    const link: SpatialLink = { id: 'link', workspaceId: 'study', from: anchor, to: anchor, kind: 'link', createdAt: 1 };
    const preset: ToolSet = { id: 'preset', name: 'Preset', icon: 'custom', wheelSlots: [], brushSlots: [], createdAt: 1, updatedAt: 1 };
    const snapshot: WorkspaceSnapshot = { id: 'snapshot', workspaceId: 'study', kind: 'manual', label: 'Backup', createdAt: 1,
      summary: { strokesDelta: 0, notesDelta: 0, clipsDelta: 0, linksDelta: 1, totalStrokes: 0, totalNotes: 0, totalClips: 0, totalLinks: 1 },
      payload: { rootDoc: {}, childDocs: [], strokesByTarget: {}, notesByTarget: {}, clipsByTarget: {}, imagesByTarget: {}, spatialLinks: [link] },
    };
    const entries: RemoteOperation[] = [];
    const append = (...ops: SyncOperation[]) => {
      for (const op of ops) entries.push({ ...op, cursor: entries.length + 1 });
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const request = new URL(url);
      if (request.pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
      if (request.pathname === '/api/sync/cursor-window') return new Response(null, { status: 404 });
      const since = Number(request.searchParams.get('since'));
      return Response.json({ operations: entries.filter(({ cursor }) => cursor > since), cursor: entries.length, hasMore: false });
    }));
    append(createSyncOperation('spatialLinks', 'study', link.id, link), createSyncOperation('toolPresets', preset.id, preset.id, preset),
      createSyncOperation('workspaceSnapshots', 'study', snapshot.id, snapshot),
      createSyncOperation('workspaces', session.id, session.id, session, session.updatedAt));
    await syncWorkspace({ serverUrl });
    expect(await inkDb.spatialLinks.get(link.id)).toEqual(link);
    expect(await inkDb.toolSets.get(preset.id)).toEqual(preset);
    expect(await inkDb.workspaceSnapshots.get(snapshot.id)).toBeUndefined();
    expect((await inkDb.kv.get(REMOTE_SESSION_KV_KEY))?.value).toEqual(session);
    await inkDb.workspaceSnapshots.put(snapshot);
    append(createSyncOperation('spatialLinks', 'study', link.id), createSyncOperation('toolPresets', preset.id, preset.id),
      createSyncOperation('workspaceSnapshots', 'study', snapshot.id), createSyncOperation('workspaces', session.id, session.id));
    await syncWorkspace({ serverUrl });
    expect(await inkDb.spatialLinks.count()).toBe(0);
    expect(await inkDb.toolSets.count()).toBe(0);
    expect(await inkDb.workspaceSnapshots.get(snapshot.id)).toEqual(snapshot);
    expect(await inkDb.kv.get(REMOTE_SESSION_KV_KEY)).toBeUndefined();
  });

  it('still pushes ordinary edits to a server that rejects extended collections', async () => {
    const doc = newDocument('board', 'Study', 'study');
    const docOp = createSyncOperation('documents', doc.id, doc.id, doc);
    const sessionOp = createSyncOperation('workspaces', session.id, session.id, session);
    await inkDb.documents.put(doc);
    await inkDb.syncOps.bulkPut([docOp, sessionOp]);
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (['/api/sync/bootstrap-metadata', '/api/sync/session'].includes(new URL(url).pathname)) return new Response(null, { status: 405 });
      if (init?.method !== 'POST') return Response.json({ operations: [], cursor: 0, hasMore: false });
      const { operations } = JSON.parse(String(init.body)) as { operations: SyncOperation[] };
      const index = operations.findIndex(({ collection }) => collection === 'workspaces');
      if (index < 0) return Response.json({ cursors: [1] });
      return Response.json({ detail: [{ type: 'literal_error', loc: ['body', 'operations', index, 'collection'] }] }, { status: 422 });
    });
    vi.stubGlobal('fetch', fetch);
    await syncWorkspace({ serverUrl });
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
    expect(await inkDb.syncOps.toArray()).toEqual([sessionOp]);
  });

  it.each(['operations delta', 'dedicated endpoint'] as const)(
    'applies a cold handoff from the %s after refreshing the shelf', async (source) => {
      await initializeLibrary();
      const workspace = newDocument('board', 'Study', 'study');
      const book = { ...newDocument('pdf', 'Book', 'book'), parentWorkspaceId: 'study', pageCount: 5 };
      const operations = [workspace, book].map((doc, index) => ({
        ...createSyncOperation('documents', doc.id, doc.id, doc), cursor: index + 1,
      }));
      const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
        if (new URL(url).pathname === '/api/sync/session') return Response.json({ sessionState: session });
        if (init?.method === 'POST') return Response.json({ cursors: [3] });
        const since = Number(new URL(url).searchParams.get('since'));
        return Response.json({
          operations: operations.filter((operation) => operation.cursor > since),
          cursor: 2, hasMore: false, sessionState: source === 'operations delta' ? session : undefined,
        });
      });
      vi.stubGlobal('fetch', fetch);

      await syncWorkspace({ serverUrl }, refreshLibrary);

      expect((await inkDb.kv.get(REMOTE_SESSION_KV_KEY))?.value).toEqual(session);
      expect(useInkStore.getState()).toMatchObject({ activeTabId: workspace.id, pdfCurrentPage: 3, userHasNavigatedLocally: false });
      expect(fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/api/sync/session'))
        .toHaveLength(source === 'operations delta' ? 0 : 1);
    },
  );

  it.each(['with edits', 'session alone'] as const)('pushes the latest local session %s', async (mode) => {
    const deviceId = await getOrCreateDeviceId();
    const localSession = { ...session, deviceId };
    const older = createSyncOperation('workspaces', session.id, session.id, { ...localSession, updatedAt: 199 }, 199);
    const pending = createSyncOperation('workspaces', session.id, session.id, localSession, localSession.updatedAt);
    const workspace = newDocument('board', 'Study', 'study');
    const docOp = createSyncOperation('documents', workspace.id, workspace.id, workspace);
    await inkDb.syncOps.bulkPut(mode === 'with edits' ? [older, pending, docOp] : [older, pending]);
    let remoteSession: RemoteSessionState | null = null;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
      if (new URL(url).pathname === '/api/sync/session') {
        if (init?.method === 'PUT') remoteSession = JSON.parse(String(init.body)) as RemoteSessionState;
        return Response.json({ sessionState: remoteSession });
      }
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { operations: SyncOperation[]; sessionState?: RemoteSessionState };
        remoteSession = body.sessionState ?? null;
        return Response.json({ cursors: [1], sessionState: remoteSession });
      }
      return Response.json({ operations: [], cursor: 0, hasMore: false, sessionState: remoteSession ?? undefined });
    });
    vi.stubGlobal('fetch', fetch);

    await syncWorkspace({ serverUrl });
    await syncWorkspace({ serverUrl });

    const writes = fetch.mock.calls.filter(([, init]) => ['POST', 'PUT'].includes(init?.method ?? ''));
    expect(writes.map(([url, init]) => [new URL(url).pathname, init?.method, JSON.parse(String(init?.body))]))
      .toEqual(mode === 'with edits'
        ? [['/api/sync/ops', 'POST', { operations: [expect.objectContaining({ opId: docOp.opId })], sessionState: localSession }]]
        : [['/api/sync/session', 'PUT', localSession]]);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('retries a rejected inline session through the legacy operation format', async () => {
    const workspace = newDocument('board', 'Study', 'study');
    const docOp = createSyncOperation('documents', workspace.id, workspace.id, workspace);
    const sessionOp = createSyncOperation('workspaces', session.id, session.id, session);
    await inkDb.syncOps.bulkPut([docOp, sessionOp]);
    const submitted: Array<{ operations: SyncOperation[]; sessionState?: RemoteSessionState }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (['/api/sync/bootstrap-metadata', '/api/sync/session'].includes(new URL(url).pathname)) return new Response(null, { status: 405 });
      if (init?.method !== 'POST') return Response.json({ operations: [], cursor: 0, hasMore: false });
      const payload = JSON.parse(String(init.body)) as typeof submitted[number];
      submitted.push(payload);
      return payload.sessionState ? new Response(null, { status: 404 }) : Response.json({ cursors: [submitted.length] });
    }));

    await syncWorkspace({ serverUrl });

    expect(submitted.map((payload) => [payload.operations.map(({ opId }) => opId), payload.sessionState])).toEqual([
      [[docOp.opId], session], [[docOp.opId], undefined], [[sessionOp.opId], undefined],
    ]);
    expect(await inkDb.syncOps.count()).toBe(0);
  });
});
