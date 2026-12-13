import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushLibrary, newDocument } from '../../store/library';
import { inkDb } from '../../db/inkDb';
import { useInkStore } from '../../store/useInkStore';
import { createSyncClient, SNAPSHOT_UPLOAD_TIMEOUT_MS, encodeSnapshotBody } from '../syncClient';
import { ownerRoomVersionScope } from '../workspaceSync';
import { getAbortReason, REQUEST_TIMEOUT_MESSAGE, withRequestTimeout } from '../requestTimeout';

const config = { serverUrl: 'https://sync.example.test', authToken: 'test-session', accountId: 'test-account' };

function largePayload(minBytes: number) {
  const strokes = [];
  let size = 0;
  let index = 0;
  while (size < minBytes) {
    const stroke = { id: `stroke-${index}`, targetId: 'board:big', points: [{ x: index, y: index }] };
    strokes.push(stroke);
    size += JSON.stringify(stroke).length + 1;
    index += 1;
  }
  return { id: 'auto-op', createdAt: 1000, state: { strokes } };
}

describe('snapshot upload hardening (v0.2.11)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('cancels an in-flight snapshot upload through its caller signal', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      controller.abort(new Error('cancel snapshot'));
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason);
        else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(createSyncClient(config).saveSnapshot('study', { state: {} }, controller.signal))
      .rejects.toThrow('cancel snapshot');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('gzip 压缩快照请求体并带 Content-Encoding: gzip', async () => {
    const payload = largePayload(120 * 1024);
    const raw = JSON.stringify(payload).length;
    const encoded = await encodeSnapshotBody(payload);

    expect(encoded.compressed).toBe(true);
    expect(encoded.headers.get('Content-Encoding')).toBe('gzip');
    expect(encoded.headers.get('Content-Type')).toBe('application/json');
    expect(encoded.bytes).toBeLessThan(raw * 0.5);

    const text = await new Response(encoded.body).arrayBuffer();
    const decompressed = await new Response(
      new Blob([text]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).text();
    expect(JSON.parse(decompressed)).toEqual(payload);
  });

  it('小快照不走 gzip，保持明文 JSON', async () => {
    const encoded = await encodeSnapshotBody({ id: 'small', createdAt: 1, state: { strokes: [] } });
    expect(encoded.compressed).toBe(false);
    expect(encoded.headers.get('Content-Encoding')).toBeNull();
  });

  it('快照上传超时窗口是上传级（240s），不是默认 15s', async () => {
    expect(SNAPSHOT_UPLOAD_TIMEOUT_MS).toBeGreaterThanOrEqual(180_000);

    // 用真实 withRequestTimeout 的窗口行为证明：15s 默认窗口会 abort，240s 上传窗口在 16s 不会。
    const hangingRequest = (signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(getAbortReason(signal)), { once: true });
      });

    vi.useFakeTimers();
    const upload = withRequestTimeout(undefined, hangingRequest, SNAPSHOT_UPLOAD_TIMEOUT_MS)
      .then(() => 'resolved', (error: Error) => error);

    await vi.advanceTimersByTimeAsync(16_000);
    let settledEarly = false;
    void upload.then(() => { settledEarly = true; });
    await Promise.resolve();
    expect(settledEarly).toBe(false);

    await vi.advanceTimersByTimeAsync(SNAPSHOT_UPLOAD_TIMEOUT_MS);
    const timeoutError = await upload;
    expect(timeoutError).toBeInstanceOf(Error);
    expect((timeoutError as Error).message).toBe(REQUEST_TIMEOUT_MESSAGE);

    // 对照组：默认 15s 窗口在 16s 时已经 abort——正是 v0.2.10 里大快照被掐断的原因。
    const legacy = withRequestTimeout(undefined, hangingRequest).then(() => 'resolved', (error: Error) => error);
    await vi.advanceTimersByTimeAsync(16_000);
    const legacyError = await legacy;
    expect(legacyError).toBeInstanceOf(Error);
    expect((legacyError as Error).message).toBe(REQUEST_TIMEOUT_MESSAGE);
  });

  it('单篇快照失败不抛出、保留 dirty 记录并写入可诊断原因', async () => {
    await inkDb.open();
    const doc = { ...newDocument('board', '大综述', 'default'), updatedAt: 50 };
    await inkDb.documents.put(doc);
    const scope = await ownerRoomVersionScope(config);
    await inkDb.kv.put({
      key: `workspace-sync:${scope}`,
      value: { cursor: 0, metadataBootstrapped: true, dirtySnapshots: { [doc.id]: 'op-1' }, snapshotDates: {} },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === `/api/documents/${doc.id}/snapshots`) {
        return new Response(JSON.stringify({ detail: 'snapshot store offline' }), { status: 500 });
      }
      return Response.json({});
    }));

    const { createSyncClient } = await import('../syncClient');
    const { snapshotIfDue } = await import('../workspaceSync');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(snapshotIfDue(config, createSyncClient(config), scope, 1)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();

    const state = (await inkDb.kv.get(`workspace-sync:${scope}`))!.value as {
      dirtySnapshots: Record<string, string>;
      snapshotFailures?: Record<string, { message: string }>;
    };
    expect(state.dirtySnapshots[doc.id]).toBe('op-1');
    expect(state.snapshotFailures?.[doc.id]?.message).toContain('snapshot');

    await flushLibrary();
    await inkDb.delete();
  });
});
