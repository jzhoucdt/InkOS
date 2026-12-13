import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { initialLibrary, defaultWorkspaceSettings } from '../../store/libraryState';
import { useTransferStore } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import type { Folder } from '../../types/ink';
import { createSyncOperation, type RemoteOperation, type SyncOperation } from '../syncClient';
import { ownerRoomVersionScope, syncWorkspace } from '../workspaceSync';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session', accountId: 'test-account' };

function folder(id: string, updatedAt: number): Folder {
  return { id, name: id, parentId: null, createdAt: 1, updatedAt };
}

interface FakeCloud {
  fetchMock: ReturnType<typeof vi.fn>;
  remote(...entries: SyncOperation[]): void;
}

function api(): FakeCloud {
  const operations: RemoteOperation[] = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (['/api/sync/bootstrap-metadata', '/api/sync/cursor-window'].includes(url.pathname)) return new Response(null, { status: 404 });
    if (url.pathname === '/api/sync/session') return new Response(null, { status: 404 });
    if (url.pathname === '/api/sync/ops' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { operations: SyncOperation[] };
      const cursors = body.operations.map(() => operations.length + 1);
      return Response.json({ cursors });
    }
    if (url.pathname === '/api/sync/ops') {
      return Response.json({ operations, cursor: operations.at(-1)?.cursor ?? 0, hasMore: false });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    remote(...entries: SyncOperation[]) {
      for (const entry of entries) operations.push({ ...entry, cursor: operations.length + 1 });
    },
  };
}

describe('v0.2.10 syncVersions 墓碑', () => {
  beforeEach(async () => {
    useInkStore.setState({ ...initialLibrary, workspaceSettings: defaultWorkspaceSettings, persistenceError: null });
    useTransferStore.getState().resetTransferStore();
    await inkDb.open();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await inkDb.delete();
  });

  it('删除操作写入 deleted=true 墓碑，重启后旧 put 不能复活该实体', async () => {
    const cloud = api();
    const scope = await ownerRoomVersionScope(config);
    const gone = folder('gone', 5);
    await inkDb.folders.put(gone);
    const deleteOp = createSyncOperation('folders', 'study', 'gone', undefined, 100);
    cloud.remote(deleteOp);

    await syncWorkspace(config);
    expect(await inkDb.folders.get('gone')).toBeUndefined();
    const tombstone = await inkDb.syncVersions.get(`${scope}:folders:gone`);
    expect(tombstone).toMatchObject({ timestamp: 100, opId: deleteOp.opId, deleted: true });

    // 模拟重启：关闭后重新打开本地库，墓碑仍应持久保留。
    await inkDb.close();
    await inkDb.open();
    const persisted = await inkDb.syncVersions.get(`${scope}:folders:gone`);
    expect(persisted).toMatchObject({ timestamp: 100, deleted: true });

    // 断线补收回放一条更旧的 put：不得复活已删除实体，墓碑不被覆盖。
    const stalePut = createSyncOperation('folders', 'study', 'gone', folder('gone', 10), 10);
    const replay = api();
    replay.remote(stalePut);
    await syncWorkspace(config);

    expect(await inkDb.folders.get('gone')).toBeUndefined();
    const afterReplay = await inkDb.syncVersions.get(`${scope}:folders:gone`);
    expect(afterReplay).toMatchObject({ timestamp: 100, deleted: true });
    expect(afterReplay?.opId).toBe(deleteOp.opId);
  });
});
