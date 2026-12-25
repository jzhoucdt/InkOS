import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSyncClient, isSameTrustedOrigin, resolveFreshSyncConfig, setActiveSyncAccountResolver, subscribeAuthenticatedSyncError } from '../syncClient';

const trustedServerUrl = 'https://inkos.example.test';
const authToken = 'test-credential';

afterEach(() => vi.unstubAllGlobals());

describe('sync request credentials', () => {
  it('resolves deferred transfer retries against the active account configuration', () => {
    const release = setActiveSyncAccountResolver(() => ({ serverUrl: trustedServerUrl, authToken: 'fresh-token', accountId: 'fresh-account' }));
    try {
      expect(resolveFreshSyncConfig({ serverUrl: 'https://old.example.test', authToken: 'stale-token', accountId: 'old-account' }))
        .toEqual({ serverUrl: trustedServerUrl, authToken: 'fresh-token', accountId: 'fresh-account' });
    } finally { release(); }
  });

  it('exposes standalone auth configuration and MCP token APIs with the expected wire contracts', async () => {
    const responses = [
      { auth_mode: 'password', require_auth: true, signup_mode: 'open', needs_setup: true,
        oidc_enabled: false, server_version: '1.0.0', api_version: '1' },
      { ok: true },
      { tokens: [{ tokenHash: 'abc123', scope: 'read', workspaceId: null, issuedAt: 10, expiresAt: null, aclCacheTtl: 30 }] },
      { token: 'ink_mcp_secret', tokenHash: 'def456', scope: 'read,write', workspaceId: null,
        issuedAt: 11, expiresAt: 100, aclCacheTtl: 30 },
      { revoked: true },
    ];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(responses.shift()));
    vi.stubGlobal('fetch', fetch);
    const client = createSyncClient({ serverUrl: trustedServerUrl, authToken });

    await expect(client.getAuthConfig()).resolves.toMatchObject({ auth_mode: 'password', needs_setup: true });
    await expect(client.changePassword('current-pass', 'replacement-pass')).resolves.toEqual({ ok: true });
    await expect(client.listMcpTokens()).resolves.toMatchObject({ tokens: [{ tokenHash: 'abc123' }] });
    await expect(client.createMcpToken({ scope: 'read,write', expiresAt: 100 })).resolves.toMatchObject({ token: 'ink_mcp_secret' });
    await expect(client.revokeMcpToken('hash/with space')).resolves.toEqual({ revoked: true });

    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      [`${trustedServerUrl}/api/auth/config`, 'GET'],
      [`${trustedServerUrl}/api/auth/change-password`, 'POST'],
      [`${trustedServerUrl}/api/mcp/tokens`, 'GET'],
      [`${trustedServerUrl}/api/mcp/tokens`, 'POST'],
      [`${trustedServerUrl}/api/mcp/tokens/hash%2Fwith%20space`, 'DELETE'],
    ]);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ currentPassword: 'current-pass', newPassword: 'replacement-pass' });
    expect(JSON.parse(String(fetch.mock.calls[3][1]?.body))).toEqual({ scope: 'read,write', expiresAt: 100 });
  });

  it.each([402, 403, 426, 413])('parses flat and FastAPI nested action errors on HTTP %s', async (status) => {
    const flat = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      code: status === 413 ? 'QUOTA_EXCEEDED' : 'CLOUD_ACCESS_REQUIRED',
      detail: 'Server detail', message: 'Fallback message', action_url: 'https://folven.cn/plans', action_label: 'Plans',
    }, { status }));
    vi.stubGlobal('fetch', flat);
    const flatClient = createSyncClient({ serverUrl: trustedServerUrl });
    const expectedCode = status === 413 ? 'QUOTA_EXCEEDED' : 'CLOUD_ACCESS_REQUIRED';
    await expect(flatClient.getMe()).rejects.toMatchObject({
      status, code: expectedCode, detail: 'Server detail', actionUrl: 'https://folven.cn/plans', actionLabel: 'Plans',
    });

    const nested = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      detail: { code: expectedCode, message: 'Nested message', detail: 'Nested detail',
        action_url: 'https://folven.cn/upgrade', action_label: 'Upgrade' },
    }, { status }));
    vi.stubGlobal('fetch', nested);
    await expect(createSyncClient({ serverUrl: trustedServerUrl }).getMe()).rejects.toMatchObject({
      status, code: expectedCode, detail: 'Nested detail', actionUrl: 'https://folven.cn/upgrade', actionLabel: 'Upgrade',
    });
  });

  it('preserves Retry-After delta-seconds and HTTP-date headers', async () => {
    const deltaFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ detail: 'Wait' }, {
      status: 429, headers: { 'Retry-After': '12' },
    }));
    vi.stubGlobal('fetch', deltaFetch);
    await expect(createSyncClient({ serverUrl: trustedServerUrl }).getMe()).rejects.toMatchObject({
      status: 429, retryAfterMs: 12_000,
    });

    const fixedNow = Date.now();
    const dateFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ detail: 'Wait' }, {
      status: 429, headers: { 'Retry-After': new Date(fixedNow + 5_000).toUTCString() },
    }));
    vi.stubGlobal('fetch', dateFetch);
    const error = await createSyncClient({ serverUrl: trustedServerUrl }).getMe().catch((value: unknown) => value);
    expect(error).toMatchObject({ status: 429, retryAfterMs: expect.any(Number) });
    expect((error as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);
    expect((error as { retryAfterMs: number }).retryAfterMs).toBeLessThanOrEqual(5_000);
  });

  it('resolves relative URLs and compares protocol, hostname and effective port', () => {
    vi.stubGlobal('location', { origin: trustedServerUrl });

    expect(isSameTrustedOrigin('/sync', '/proxy')).toBe(true);
    expect(isSameTrustedOrigin('/sync')).toBe(true);
    expect(isSameTrustedOrigin(`${trustedServerUrl}:443/api`, trustedServerUrl)).toBe(true);
    expect(isSameTrustedOrigin('http://inkos.example.test', trustedServerUrl)).toBe(false);
    expect(isSameTrustedOrigin('https://inkos.example.test:8443', trustedServerUrl)).toBe(false);
    expect(isSameTrustedOrigin('https://inkos.example.test.other.test', trustedServerUrl)).toBe(false);
    expect(isSameTrustedOrigin('blob:https://inkos.example.test/a', trustedServerUrl)).toBe(false);
    expect(isSameTrustedOrigin('https://[', trustedServerUrl)).toBe(false);
    expect(isSameTrustedOrigin(trustedServerUrl, 'https://user@inkos.example.test')).toBe(false);
    expect(isSameTrustedOrigin('/\\inkos.example.test', trustedServerUrl)).toBe(false);
  });

  it('accepts a configured HTTPS server from a desktop window with an opaque origin', () => {
    vi.stubGlobal('location', { origin: 'null' });
    expect(isSameTrustedOrigin(`${trustedServerUrl}/api`, trustedServerUrl)).toBe(true);
    expect(isSameTrustedOrigin('/sync', trustedServerUrl)).toBe(false);
  });

  it('omits bearer and cookies when a client targets a separate share server', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const serverUrl = 'https://other.example.test';
    const client = createSyncClient({ serverUrl, trustedServerUrl, authToken });

    await client.forkWorkspace('workspace', { share_token: 'public-share' });

    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${serverUrl}/api/workspaces/workspace/fork`, expect.objectContaining({
      credentials: 'omit', redirect: 'error',
    }));
    expect(new Headers(fetch.mock.calls[0][1]?.headers).has('Authorization')).toBe(false);
  });

  it('does not trust an arbitrary target simply because it was supplied with the active token', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const release = setActiveSyncAccountResolver(() => ({ serverUrl: trustedServerUrl, authToken }));
    try {
      await createSyncClient({ serverUrl: 'https://other.example.test', authToken }).getMe();
      await createSyncClient({ serverUrl: trustedServerUrl, authToken }).getMe();
      expect(new Headers(fetch.mock.calls[0][1]?.headers).has('Authorization')).toBe(false);
      expect(new Headers(fetch.mock.calls[1][1]?.headers).get('Authorization')).toBe(`Bearer ${authToken}`);
    } finally { release(); }
  });

  it('sends the bearer to the trusted origin and marks state-changing API requests', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const client = createSyncClient({ serverUrl: `${trustedServerUrl}/sync-proxy`, trustedServerUrl, authToken });

    await client.getMe();
    await client.forkWorkspace('workspace');
    await client.putBlob('hash', new Blob(['file contents']));
    await client.patchPreferences({ inkos_startup_behavior: 'always_bookshelf' });
    await client.deleteDiskSnapshot('snapshot');

    const requests = fetch.mock.calls.map(([, options]) => {
      const headers = new Headers(options?.headers);
      expect(headers.get('Authorization')).toBe(`Bearer ${authToken}`);
      return [options?.method, headers.get('X-Requested-With')];
    });
    expect(requests).toEqual([
      ['GET', null], ['POST', 'InkOS'], ['PUT', 'InkOS'], ['PATCH', 'InkOS'], ['DELETE', 'InkOS'],
    ]);
  });

  it('reports the server error code only when the request sent a bearer', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
      detail: { code: 'ACCOUNT_SUSPENDED', message: 'Session unavailable' },
    }, { status: 403 }));
    vi.stubGlobal('fetch', fetch);
    const listener = vi.fn();
    const unsubscribe = subscribeAuthenticatedSyncError(listener);
    const config = { serverUrl: trustedServerUrl, authToken, accountId: 'account-a' };

    try {
      await expect(createSyncClient(config).getMe()).rejects.toMatchObject({ status: 403, code: 'ACCOUNT_SUSPENDED' });
      await expect(createSyncClient({ serverUrl: 'https://other.example.test', trustedServerUrl, authToken }).getMe())
        .rejects.toMatchObject({ status: 403 });
      await expect(createSyncClient({ serverUrl: trustedServerUrl }).getMe()).rejects.toMatchObject({ status: 403 });
      await expect(createSyncClient({ ...config, shareHeaders: { 'X-InkOS-Share-Token': 'public-share' } }).getMe())
        .rejects.toMatchObject({ status: 403 });
      expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        status: 403, code: 'ACCOUNT_SUSPENDED', detail: 'Session unavailable',
      }), config);
    } finally { unsubscribe(); }
  });

  it('ignores a redirected 401 response and retains the credentials sent with a pending request', async () => {
    const config = { serverUrl: trustedServerUrl, authToken };
    const client = createSyncClient(config);
    const response = Response.json({}, { status: 401 });
    Object.defineProperty(response, 'url', { value: 'https://other.example.test/api/auth/me' });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(response).mockImplementationOnce(async () => {
      config.authToken = 'next-session';
      return Response.json({}, { status: 401 });
    });
    vi.stubGlobal('fetch', fetch);
    const listener = vi.fn();
    const unsubscribe = subscribeAuthenticatedSyncError(listener);

    try {
      await expect(client.getMe()).rejects.toMatchObject({ status: 401 });
      expect(listener).not.toHaveBeenCalled();
      await expect(client.getMe()).rejects.toMatchObject({ status: 401 });
      expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 401 }),
        { serverUrl: trustedServerUrl, authToken });
    } finally { unsubscribe(); }
  });

  it('marks XHR uploads and observes 401 only on the original authenticated upload URL', async () => {
    const serverUrl = trustedServerUrl;
    const uploadUrl = `${serverUrl}/api/blobs/hash`;
    const headers = new Headers();
    let responseURL = 'https://other.example.test/api/blobs/hash';
    const xhr = vi.fn(class UploadXhr {
      status = 401;
      responseText = '{}';
      upload = {};
      onload?: () => void;
      get responseURL() { return responseURL; }
      getResponseHeader() { return null; }
      open = vi.fn();
      setRequestHeader(name: string, value: string) { headers.set(name, value); }
      send() { this.onload?.(); }
    });
    vi.stubGlobal('XMLHttpRequest', xhr);
    const config = { serverUrl, authToken };
    const client = createSyncClient(config);
    const listener = vi.fn();
    const unsubscribe = subscribeAuthenticatedSyncError(listener);

    try {
      await expect(client.putBlobWithProgress('hash', new Blob(['content']))).rejects.toMatchObject({ status: 401 });
      expect(listener).not.toHaveBeenCalled();
      responseURL = uploadUrl;
      await expect(client.putBlobWithProgress('hash', new Blob(['content']))).rejects.toMatchObject({ status: 401 });
      expect(headers.get('X-Requested-With')).toBe('InkOS');
      expect(headers.get('Authorization')).toBe(`Bearer ${authToken}`);
      expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 401 }), config);
    } finally { unsubscribe(); }
  });

  it('preserves Retry-After from XHR upload responses', async () => {
    const xhr = vi.fn(class UploadXhr {
      status = 429;
      responseText = '{}';
      responseURL = `${trustedServerUrl}/api/blobs/hash`;
      upload = {};
      onload?: () => void;
      getResponseHeader(name: string) { return name === 'Retry-After' ? '12' : null; }
      open = vi.fn();
      setRequestHeader = vi.fn();
      send() { this.onload?.(); }
    });
    vi.stubGlobal('XMLHttpRequest', xhr);
    const error = await createSyncClient({ serverUrl: trustedServerUrl }).putBlobWithProgress('hash', new Blob(['content']))
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 12_000 });
  });
});
