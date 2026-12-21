// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { inkDb } from '../../db/inkDb';
import { newDocument, updateReadingState } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { useTransferStore } from '../../store/transferStore';
import { desktopExit, installWebExitGuard, keepaliveBody, pendingExitKey } from '../appExit';
import { createExitSyncGuard } from '../exitSyncGuard';
import { createSyncOperation } from '../syncClient';
import { assertWorkspaceSyncAccount } from '../workspaceSync';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

const settings = { ...useInkStore.getInitialState().workspaceSettings, syncEnabled: true, serverUrl: '/sync' };
const note = createSyncOperation('notes', 'book', 'note', '墨迹');
const sync = vi.fn(async () => undefined);
let dispose: (() => void) | undefined;

function unload() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
  await inkDb.open();
  useInkStore.setState({ ...useInkStore.getInitialState(), hydrated: true, workspaceSettings: settings }, true);
});

afterEach(async () => {
  dispose?.();
  dispose = undefined;
  await desktopExit.flush();
  useTransferStore.getState().resetTransferStore();
  await inkDb.delete();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('native exit integration', () => {
  it('detaches app-close-requested before invoking exit_app on a clean close', async () => {
    const detach = vi.fn();
    vi.mocked(listen).mockResolvedValue(detach);
    const guard = createExitSyncGuard({ ...desktopExit, push: sync }, vi.fn());
    dispose = guard.dispose;
    await vi.waitFor(() => expect(listen).toHaveBeenCalledWith('app-close-requested', expect.any(Function)));
    await vi.mocked(listen).mock.calls[0][1]({ event: 'app-close-requested', id: 1, payload: null });
    expect(invoke).toHaveBeenCalledWith('exit_app');
    expect(detach).toHaveBeenCalledBefore(vi.mocked(invoke));
  });

  it('records the pending count for startup and leaves the actual queue durable', async () => {
    await inkDb.syncOps.put(note);
    await desktopExit.persistPending(await desktopExit.readState());
    expect((await inkDb.kv.get(pendingExitKey))?.value).toMatchObject({ pendingSyncOps: 1 });
    expect(await inkDb.syncOps.get(note.opId)).toEqual(note);
  });

  it('rechecks the queue when a local write commits during the close inspection', async () => {
    vi.spyOn(useInkStore.getState(), 'hasPendingPersistence').mockReturnValueOnce(true);
    const count = vi.spyOn(inkDb.syncOps, 'count').mockResolvedValueOnce(0);
    await inkDb.syncOps.put(note);
    expect(await desktopExit.readState()).toMatchObject({ pendingSyncOps: 1, dirtyLocalPersistence: false });
    expect(count).toHaveBeenCalledTimes(2);
  });
});

describe('web exit integration', () => {
  it('keeps local-only workspace and child content out of the exit upload body', () => {
    const root = { ...newDocument('board', 'private', 'private'), syncState: 'local-only' as const };
    const child = { ...newDocument('board', 'child', 'child'), parentWorkspaceId: root.id };
    useInkStore.setState({ documents: [root, child] });
    expect(keepaliveBody([
      createSyncOperation('documents', root.id, root.id, root),
      createSyncOperation('strokes', child.id, 'private-ink', { id: 'private-ink' }), note,
    ])).toBe(JSON.stringify({ operations: [note] }));
  });

  it('filters queued local-only child operations using database metadata absent from memory', async () => {
    const root = { ...newDocument('board', 'private', 'private'), syncState: 'local-only' as const };
    const child = { ...newDocument('board', 'child', 'child'), parentWorkspaceId: root.id };
    await inkDb.documents.bulkPut([root, child]);
    await inkDb.syncOps.put(createSyncOperation('notes', child.id, 'private-note', { id: 'private-note' }));
    dispose = installWebExitGuard(() => settings, sync);
    await vi.waitFor(() => expect(unload()).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    window.dispatchEvent(new Event('pagehide'));
    expect(fetch).not.toHaveBeenCalled();
  });
  it('checks pending operations even with sync disabled and removes its listeners on cleanup', async () => {
    useInkStore.setState({ workspaceSettings: { ...settings, syncEnabled: false } });
    dispose = installWebExitGuard(() => undefined, sync);
    expect(unload()).toBe(false);
    await inkDb.syncOps.put(note);
    await vi.waitFor(() => expect(unload()).toBe(true));
    window.dispatchEvent(new Event('pagehide'));
    expect(fetch).not.toHaveBeenCalled();
    dispose();
    expect(unload()).toBe(false);
  });

  it('covers queued preferences, debounced reading changes and active uploads synchronously', async () => {
    dispose = installWebExitGuard(() => settings, sync);
    useInkStore.getState().setWorkspaceSettings({ snapshotInterval: 40 });
    expect(unload()).toBe(true);
    const saving = desktopExit.flush();
    expect(unload()).toBe(true);
    await saving;
    expect(unload()).toBe(false);
    useInkStore.setState({ documents: [newDocument('board', 'A', 'book')] });
    updateReadingState('book', { page: 4 });
    expect(unload()).toBe(true);
    await desktopExit.flush();
    expect(unload()).toBe(false);
    const transfers = useTransferStore.getState();
    transfers.startTransfer({ id: 'pdf', direction: 'upload', name: 'a.pdf', channel: 'edge', loadedBytes: 0, totalBytes: 42 });
    expect(unload()).toBe(true);
    transfers.completeTransfer('pdf');
    expect(unload()).toBe(false);
  });

  it('sends an authenticated bounded keepalive synchronously and leaves acknowledgement to normal sync', async () => {
    const config = { ...settings, authToken: 'test' };
    useInkStore.setState({ workspaceSettings: config });
    await inkDb.syncOps.bulkPut([note, { ...note, opId: 'big', value: '墨'.repeat(25_000) }]);
    dispose = installWebExitGuard(() => config, sync);
    await vi.waitFor(() => expect(unload()).toBe(true));
    window.dispatchEvent(new Event('pagehide'));
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe(location.origin + '/sync/api/sync/ops');
    expect(init).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit' });
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
    expect(JSON.parse(String(init?.body))).toEqual({ operations: [note] });
    expect(new TextEncoder().encode(String(init?.body)).length).toBeLessThanOrEqual(65_536);
    expect(await inkDb.syncOps.count()).toBe(2);
    await inkDb.syncOps.clear();
    await vi.waitFor(() => expect(unload()).toBe(false));
    window.dispatchEvent(new Event('pagehide'));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('debounces keepalive materialization instead of reading 75 operations per write', async () => {
    const limit = vi.spyOn(inkDb.syncOps, 'limit');
    await inkDb.syncOps.put(note);
    dispose = installWebExitGuard(() => settings, sync);
    await vi.waitFor(() => expect(limit).toHaveBeenCalledWith(75));
    for (let index = 0; index < 5; index++) {
      await inkDb.syncOps.put({ ...note, opId: `more-${index}` });
    }
    expect(limit).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(limit).toHaveBeenCalledTimes(2));
  });

  it('flushes a pending batch on hide and does not send an operation that became blocked', async () => {
    await inkDb.syncOps.put(note);
    const limit = vi.spyOn(inkDb.syncOps, 'limit');
    dispose = installWebExitGuard(() => settings, sync);
    await vi.waitFor(() => expect(unload()).toBe(true));
    await inkDb.syncOps.put({ ...note, lastConflict: { code: 'blocked', at: 1 } });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    expect(limit.mock.calls.length).toBeGreaterThanOrEqual(2);
    window.dispatchEvent(new Event('pagehide'));
    expect(fetch).not.toHaveBeenCalled();
    expect(await inkDb.syncOps.count()).toBe(1);
  });

  it('excludes oversized, blocked and blob-dependent operations and counts envelope and separator bytes', () => {
    const empty = { ...note, value: '' };
    const size = new TextEncoder().encode(JSON.stringify({ operations: [note, empty] })).length;
    const exact = { ...empty, value: 'x'.repeat(65_536 - size) };
    expect(new TextEncoder().encode(keepaliveBody([note, exact])).length).toBe(65_536);
    expect(keepaliveBody([note, { ...exact, value: exact.value + 'x' }])).toBe(keepaliveBody([note]));
    expect(keepaliveBody([{ ...note, value: '🖊'.repeat(16_384) },
      { ...note, lastConflict: { code: 'blocked', at: 1 } },
      createSyncOperation('documents', 'pdf', 'pdf', { sourceSha256: 'abc' })])).toBeUndefined();
  });

  it('suppresses keepalive when the local account binding does not match', async () => {
    await inkDb.kv.put({ key: 'workspace-sync-account', value: 'another-account' });
    await expect(assertWorkspaceSyncAccount(settings)).rejects.toThrow();
    await inkDb.syncOps.put(note);
    dispose = installWebExitGuard(() => settings, sync);
    await vi.waitFor(() => expect(unload()).toBe(true));
    window.dispatchEvent(new Event('pagehide'));
    expect(fetch).not.toHaveBeenCalled();
  });
});
