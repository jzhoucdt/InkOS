import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { initialLibrary, defaultWorkspaceSettings } from '../../store/libraryState';
import { useTransferStore } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import {
  createSyncClient, createSyncOperation,
  type RemoteOperation, type SyncOperation,
} from '../syncClient';
import { syncWorkspace } from '../workspaceSync';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session', accountId: 'test-account' };

interface FakeCloud {
  fetchMock: ReturnType<typeof vi.fn>;
  pushed: SyncOperation[];
  pulledUntil: (number | undefined)[];
  remote(...entries: SyncOperation[]): void;
}

function api(): FakeCloud {
  const operations: RemoteOperation[] = [];
  const pushed: SyncOperation[] = [];
  const pulledUntil: (number | undefined)[] = [];
  let expiredSince: number | null = null;

  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.pathname === '/api/sync/bootstrap-metadata') return new Response(null, { status: 404 });
    if (url.pathname === '/api/sync/cursor-window') {
      const head = operations.at(-1)?.cursor ?? 0;
      const oldest = operations[0]?.cursor ?? 0;
      return Response.json({ oldestRetainedCursor: oldest, headCursor: head });
    }
    if (url.pathname === '/api/sync/ops' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { operations: SyncOperation[] };
      pushed.push(...body.operations);
      const cursors: number[] = [];
      for (const op of body.operations) {
        operations.push({ ...op, cursor: operations.length + 1 });
        cursors.push(operations.length);
      }
      return Response.json({ cursors });
    }
    if (url.pathname === '/api/sync/ops') {
      const since = Number(url.searchParams.get('since'));
      const untilParam = url.searchParams.get('until');
      const until = untilParam === null ? undefined : Number(untilParam);
      pulledUntil.push(until);
      if (expiredSince !== null && since > 0 && since < expiredSince) {
        return Response.json({
          detail: { code: 'cursor_expired', oldestRetainedCursor: expiredSince, headCursor: operations.at(-1)?.cursor ?? 0 },
        }, { status: 409 });
      }
      const delta = operations.filter((op) => op.cursor > since && (until === undefined || op.cursor <= until));
      return Response.json({ operations: delta, cursor: delta.at(-1)?.cursor ?? since, hasMore: false });
    }
    if (url.pathname === '/api/sync/session') return new Response(null, { status: 404 });
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    pushed,
    pulledUntil,
    remote(...entries: SyncOperation[]) {
      for (const entry of entries) operations.push({ ...entry, cursor: operations.length + 1 });
    },
    // 暴露给测试：把 since < 该值的拉取判为过期。
    setExpiredSince(value: number | null) { expiredSince = value; },
  } as FakeCloud & { setExpiredSince(value: number | null): void };
}

async function syncState() {
  const [row] = await inkDb.kv.where('key').startsWith('workspace-sync:').toArray();
  return row;
}

describe('v0.2.10 断线补收与游标重放', () => {
  beforeEach(async () => {
    useInkStore.setState({ ...initialLibrary, workspaceSettings: defaultWorkspaceSettings, persistenceError: null });
    useTransferStore.getState().resetTransferStore();
    await inkDb.open();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await inkDb.delete();
  });

  it('cursor_expired：不静默跳过，进入 needsReplay 后重放并与服务端逐字节一致', async () => {
    const cloud = api() as FakeCloud & { setExpiredSince(value: number | null): void };
    const strokes = Array.from({ length: 5 }, (_, index) =>
      createSyncOperation('strokes', 'study', `s-${index}`,
        { id: `s-${index}`, targetId: 'board:study', v: index }, index + 1));
    cloud.remote(...strokes);

    await syncWorkspace(config);
    for (let index = 0; index < 5; index++) {
      expect(await inkDb.strokes.get(`s-${index}`)).toMatchObject({ v: index });
    }

    // 本地游标回退到已回收区间之前；服务端对 since=1 返回 409 cursor_expired。
    const established = await syncState();
    expect(established?.value).toMatchObject({ cursor: 5 });
    await inkDb.kv.put({ key: established!.key, value: { ...(established!.value as object), cursor: 1 } });
    cloud.setExpiredSince(3);

    await syncWorkspace(config);

    for (let index = 0; index < 5; index++) {
      expect(await inkDb.strokes.get(`s-${index}`)).toMatchObject({ v: index });
    }
    const replayed = await syncState();
    expect(replayed?.value).not.toHaveProperty('needsReplay');
    expect(replayed?.value).toMatchObject({ cursor: 5 });
    // 过期请求被 409 拒绝后必须重放，而不是沿用旧游标静默跳过。
    const opsCalls = cloud.fetchMock.mock.calls
      .filter(([url]) => new URL(url).pathname === '/api/sync/ops');
    expect(opsCalls.length).toBeGreaterThan(1);
  });

  it('until 区间重放：分两段补齐，游标集合不重复', async () => {
    const cloud = api();
    const strokes = Array.from({ length: 5 }, (_, index) =>
      createSyncOperation('strokes', 'study', `s-${index}`,
        { id: `s-${index}`, targetId: 'board:study', v: index }, index + 1));
    cloud.remote(...strokes);

    const client = createSyncClient(config);
    const first = await client.pullOperations(0, undefined, 2);
    const second = await client.pullOperations(2, undefined, 5);
    const cursors = [...first.operations, ...second.operations].map((op) => op.cursor);

    expect(cursors).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(cursors).size).toBe(5);
    expect(cloud.pulledUntil).toEqual([2, 5]);
  });
});
