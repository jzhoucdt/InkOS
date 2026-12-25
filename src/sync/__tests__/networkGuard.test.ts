import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyAuthRevocation, getAccountGuardState } from '../../db/accountSessionGuard';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import {
  classifyNetworkError,
  formatNetworkError,
  isNetworkResilienceError,
  NetworkResilienceError,
  parseApiJsonResponse,
  validateAuthConfigResponse,
  validateCursorWindowResponse,
  validateIdConfigResponse,
  validateSyncOpsPullResponse,
  validateSyncOpsPushResponse,
} from '../networkGuard';
import { fetchLifeosIdConfig } from '../ssoClient';
import { createSyncClient, subscribeAuthenticatedSyncError } from '../syncClient';
import { classifySyncFailure, syncWorkspace } from '../workspaceSync';

const syncConfig = {
  serverUrl: 'https://sync.example.test',
  authToken: 'live-session-token',
  accountId: 'user-1',
};

describe('networkGuard unit checks', () => {
  it('classifies HTML portals and keeps maintenance pages separate', async () => {
    await expect(
      parseApiJsonResponse(
        new Response('<!doctype html><html><body>Campus Wi-Fi Login</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
        '/api/sync/ops',
      ),
    ).rejects.toMatchObject({ kind: 'captive_portal', retryable: true });

    await expect(
      parseApiJsonResponse(
        new Response('<html><body>503 Service Temporarily Unavailable</body></html>', {
          status: 503,
          headers: { 'content-type': 'text/html' },
        }),
        '/api/sync/ops',
      ),
    ).rejects.toMatchObject({ kind: 'server_unavailable', retryable: true });

    try {
      await parseApiJsonResponse(new Response('<html>maintenance</html>', { status: 503 }), '/api/sync/ops');
    } catch (error) {
      expect(isNetworkResilienceError(error)).toBe(true);
      expect((error as Error).message).not.toContain('<html>');
      expect(formatNetworkError(error)).toContain('笔记已安全留在本地');
    }
  });

  it('wraps truncated JSON and classifies redirects as captive_portal', async () => {
    await expect(
      parseApiJsonResponse(
        new Response('{"operations": [{"id":', { headers: { 'content-type': 'application/json' } }),
        '/api/sync/ops',
      ),
    ).rejects.toMatchObject({ kind: 'malformed_response', retryable: true });

    await expect(
      parseApiJsonResponse({ type: 'opaqueredirect', status: 0, url: '', redirected: false } as Response, '/api/id/config'),
    ).rejects.toMatchObject({ kind: 'captive_portal', retryable: true });

    expect(classifyNetworkError(new TypeError('Failed to fetch: redirect mode is set to error'))).toBe('captive_portal');
  });

  it('rejects corrupted boundary payloads and formats bilingual copy', () => {
    expect(() => validateCursorWindowResponse(null)).toThrow();
    expect(() => validateSyncOpsPullResponse({ cursor: 1 })).toThrow();
    expect(() => validateSyncOpsPullResponse({ operations: [null] })).toThrow();
    expect(() => validateSyncOpsPushResponse({ cursors: ['1'] })).toThrow();
    expect(() => validateAuthConfigResponse([])).toThrow();
    expect(() => validateIdConfigResponse(null)).toThrow();

    expect(classifyAuthRevocation(new NetworkResilienceError('captive_portal'))).toBe(false);
    expect(classifyAuthRevocation(new NetworkResilienceError('server_unavailable'))).toBe(false);
    expect(classifyAuthRevocation(new NetworkResilienceError('malformed_response'))).toBe(false);

    expect(formatNetworkError(new Error('Failed to fetch'), 'zh')).toContain('离线');
    expect(formatNetworkError(new Error('503 <!doctype html><body>bad'), 'en')).toContain('Server is temporarily unavailable');
    expect(formatNetworkError(new Error('SyntaxError: Unexpected token <'))).not.toContain('SyntaxError');
  });
});

describe('networkGuard sync & auth integration', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await inkDb.delete();
    await inkDb.open();
    useInkStore.setState({
      documents: [],
      workspaceSettings: { ...defaultWorkspaceSettings, ...syncConfig, syncEnabled: true },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('classifies captive-portal 200 text/html on sync pull & auth/id config without revoking session', async () => {
    const authReporter = vi.fn();
    const unsubscribe = subscribeAuthenticatedSyncError(authReporter);
    try {
      const portalHtml = '<!doctype html><html><head><title>Campus Wi-Fi Auth</title></head><body>Please sign in</body></html>';
      vi.stubGlobal('fetch', vi.fn(async () => new Response(portalHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })));

      const client = createSyncClient(syncConfig);
      await expect(client.pullOperations(0)).rejects.toMatchObject({
        kind: 'captive_portal',
        retryable: true,
        userMessage: '当前网络需要网页认证（如校园网或酒店 Wi-Fi），笔记已安全留在本地',
      });
      await expect(client.getAuthConfig()).rejects.toMatchObject({
        kind: 'captive_portal',
        retryable: true,
      });
      await expect(fetchLifeosIdConfig(syncConfig.serverUrl)).rejects.toMatchObject({
        kind: 'captive_portal',
        retryable: true,
      });

      expect(authReporter).not.toHaveBeenCalled();
      expect(getAccountGuardState()).toBe('ready');
      expect(useInkStore.getState().workspaceSettings.authToken).toBe('live-session-token');
    } finally {
      unsubscribe();
    }
  });

  it('classifies 503 HTML maintenance page as server_unavailable, strips HTML, and preserves session', async () => {
    const authReporter = vi.fn();
    const unsubscribe = subscribeAuthenticatedSyncError(authReporter);
    try {
      const maintenanceHtml = '<!doctype html><html><body><h1>503 Service Temporarily Unavailable</h1><p>nginx</p></body></html>';
      vi.stubGlobal('fetch', vi.fn(async () => new Response(maintenanceHtml, {
        status: 503,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })));

      const client = createSyncClient(syncConfig);
      let caught: unknown;
      try {
        await client.pullOperations(0);
      } catch (error) {
        caught = error;
      }

      expect(isNetworkResilienceError(caught)).toBe(true);
      expect(caught).toMatchObject({ kind: 'server_unavailable', retryable: true, status: 503 });
      expect((caught as Error).message).not.toMatch(/<!doctype|<html|<body|<h1/i);
      expect(classifySyncFailure(caught)).toEqual({
        code: 'network',
        label: '服务器短暂维护中，笔记已安全留在本地，稍后将自动重试',
      });
      expect(authReporter).not.toHaveBeenCalled();
      expect(getAccountGuardState()).toBe('ready');
    } finally {
      unsubscribe();
    }
  });

  it('classifies truncated JSON on sync pull as malformed_response without uncaught SyntaxError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"operations":[{"opId":"op-1","payload":', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    const client = createSyncClient(syncConfig);
    let caught: unknown;
    try {
      await client.pullOperations(0);
    } catch (error) {
      caught = error;
    }

    expect(isNetworkResilienceError(caught)).toBe(true);
    expect(caught).toMatchObject({ kind: 'malformed_response', retryable: true });
    expect(caught instanceof SyntaxError).toBe(false);
    expect(formatNetworkError(caught)).not.toContain('SyntaxError');
    expect(formatNetworkError(caught)).toContain('笔记已安全留在本地');
  });

  it('rejects malformed /api/sync/ops payload at boundary without corrupting Dexie state', async () => {
    const doc = newDocument('board', '本地重要笔记', 'local-safe-doc');
    await inkDb.documents.put({ ...doc, ownerAccountId: syncConfig.accountId });

    let corruptNextPull = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/api/sync/bootstrap-metadata')) {
        return new Response(JSON.stringify({ detail: 'not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/sync/cursor-window')) {
        return new Response(JSON.stringify({ oldestRetainedCursor: 0, headCursor: corruptNextPull ? 50 : 42 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/sync/ops') && method === 'POST') {
        const body = init?.body ? JSON.parse(String(init.body)) as { operations?: unknown[] } : {};
        const count = Array.isArray(body.operations) ? body.operations.length : 0;
        return new Response(JSON.stringify({ cursors: Array.from({ length: count }, (_, idx) => 43 + idx) }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/sync/ops') && method === 'GET') {
        if (!corruptNextPull) {
          return new Response(JSON.stringify({ operations: [], cursor: 42, hasMore: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ operations: null, cursor: 50, hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    const first = await syncWorkspace(syncConfig);
    expect(first.cursor).toBeGreaterThanOrEqual(42);
    const kvBefore = (await inkDb.kv.toArray()).find((entry) => entry.key.startsWith('workspace-sync:'));
    const cursorBefore = (kvBefore?.value as { cursor?: number } | undefined)?.cursor;
    expect(cursorBefore).toBe(first.cursor);

    corruptNextPull = true;
    let caught: unknown;
    try {
      await syncWorkspace(syncConfig);
    } catch (error) {
      caught = error;
    }

    expect(isNetworkResilienceError(caught)).toBe(true);
    expect(caught).toMatchObject({ kind: 'malformed_response', retryable: true });
    expect(classifySyncFailure(caught).code).toBe('network');

    const persistedDoc = await inkDb.documents.get(doc.id);
    const kvAfter = kvBefore ? await inkDb.kv.get(kvBefore.key) : undefined;
    expect(persistedDoc?.title).toBe('本地重要笔记');
    expect((kvAfter?.value as { cursor?: number } | undefined)?.cursor).toBe(cursorBefore);
  });
});
