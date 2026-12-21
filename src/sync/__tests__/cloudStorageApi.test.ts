import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudQuotaError, createSyncClient, isCloudQuotaError } from '../syncClient';
import { emitCloudQuotaNotice, useCloudQuotaNotice } from '../cloudQuotaNotice';

const client = () => createSyncClient({ serverUrl: 'https://example.test', authToken: 'test-token' });
afterEach(() => { vi.unstubAllGlobals(); useCloudQuotaNotice.getState().dismiss(); });

describe('cloud storage and account API contracts', () => {
  it('never assigns an unrelated quota failure to the previous workspace', () => {
    const first = { code: 'QUOTA_EXCEEDED' as const };
    emitCloudQuotaNotice(first, 'workspace-one');
    emitCloudQuotaNotice(first);
    expect(useCloudQuotaNotice.getState().notice?.workspaceId).toBe('workspace-one');
    emitCloudQuotaNotice({ code: 'FILE_TOO_LARGE' });
    expect(useCloudQuotaNotice.getState().notice?.workspaceId).toBeUndefined();
  });
  it('falls back preferences only on 404 and nests the PATCH fallback', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ preferences: { inkos_default_sync_mode: 'local' } })))
      .mockResolvedValueOnce(new Response('{}', { status: 404 })).mockResolvedValueOnce(new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    expect(await client().getPreferences()).toEqual({ inkos_default_sync_mode: 'local' });
    await client().patchPreferences({ inkos_startup_behavior: 'always_bookshelf' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://example.test/api/preferences', 'https://example.test/api/id/me',
      'https://example.test/api/preferences', 'https://example.test/api/id/me',
    ]);
    expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({ preferences: { inkos_startup_behavior: 'always_bookshelf' } });
  });

  it.each(['QUOTA_EXCEEDED', 'FILE_TOO_LARGE'] as const)('preserves structured 413 %s and emits a notice', async (code) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code, used_bytes: 20,
      quota_bytes: 30, incoming_bytes: 15, max_file_bytes: 500, file_bytes: 600 }), { status: 413 })));
    const failure = await client().putBlob('hash', new Blob(['data'])).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudQuotaError);
    expect(isCloudQuotaError(failure)).toBe(true);
    expect(failure).toMatchObject({ code, status: 413, quota_bytes: 30, max_file_bytes: 500 });
    expect(useCloudQuotaNotice.getState().notice?.error.code).toBe(code);
  });

  it('uses exact storage, eviction and purge paths and payloads', async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', fetch);
    await client().getStorageSummary();
    await client().evictWorkspaceFromCloud('id / 中文');
    await client().purgeTrash({ workspace_ids: ['one'] });
    await client().purgeTrash({ all: true });
    expect(fetch.mock.calls[0][0]).toBe('https://example.test/api/storage/summary');
    expect(fetch.mock.calls[1][0]).toBe('https://example.test/api/workspaces/id%20%2F%20%E4%B8%AD%E6%96%87/evict-cloud');
    expect(fetch.mock.calls[2][0]).toBe('https://example.test/api/trash/purge');
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ workspace_ids: ['one'] });
    expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({ all: true });
  });

  it('returns an empty shared shelf when offline or unauthenticated', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response('{}', { status: 401 })));
    expect(await client().listSharedWithMe()).toEqual([]);
    expect(await client().listSharedWithMe()).toEqual([]);
  });
});
