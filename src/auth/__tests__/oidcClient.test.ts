// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudAuthModal } from '../../components/CloudAuthModal';
import { completeOidcCallback, consumeOidcRedirect, fetchOidcConfig, resolveOidcRedirectUri, startOidcAuthorize } from '../oidcClient';

const { settings, save, assertAccount } = vi.hoisted(() => ({
  settings: { serverUrl: '/', syncMode: 'cloud' as const }, save: vi.fn(), assertAccount: vi.fn(),
}));
vi.mock('../../store/useInkStore', () => ({
  useInkStore: Object.assign(() => settings, { getState: () => ({ setWorkspaceSettings: save }) }),
}));
vi.mock('../../sync/workspaceSync', () => ({ assertWorkspaceSyncAccount: assertAccount }));
vi.mock('../../sync/localSafetySnapshot', () => ({ ensurePreCloudMergeSafetySnapshot: vi.fn(async () => undefined) }));
vi.mock('../../sync/ssoClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../sync/ssoClient')>(),
  applyVerifiedAccount: vi.fn(), refreshActiveSuiteProfile: vi.fn(),
  fetchLifeosIdConfig: vi.fn(async () => ({ brand_name: 'Folven ID', signup_mode: 'invite' })),
}));

const base = window.location.origin + '/sync';
const authorization = { authorizeUrl: base + '/sign-in', state: 'request-id', codeVerifier: 'test-verifier' };
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  settings.serverUrl = '/';
  vi.stubGlobal('fetch', request);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('OIDC', () => {
  it.each([false, true])('reads enabled=%s from the configured server', async (enabled) => {
    request.mockResolvedValueOnce(Response.json({ enabled }));
    const { signal } = new AbortController();
    await expect(fetchOidcConfig('/sync/', signal)).resolves.toEqual({ enabled });
    expect(request).toHaveBeenCalledWith(base + '/api/auth/oidc/config', expect.objectContaining({ method: 'GET', signal }));
  });

  it.each(['web', 'tauri'] as const)('binds the %s callback to the original request and consumes the verifier once', async (platform) => {
    const redirectUri = resolveOidcRedirectUri(platform);
    expect(redirectUri).toBe(platform === 'web' ? window.location.origin + '/auth/oidc/callback' : 'inkos://auth/callback');
    request.mockResolvedValueOnce(Response.json(authorization)).mockResolvedValueOnce(Response.json({ token: 'session' }));
    await expect(startOidcAuthorize(base, redirectUri)).resolves.toEqual(authorization);
    expect(request).toHaveBeenCalledWith(base + '/api/auth/oidc/authorize', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ redirectUri }),
    }));
    expect(window.sessionStorage.length).toBe(1);
    const callback = new URL(redirectUri + '?code=code&state=wrong&serverUrl=/other');
    expect(() => consumeOidcRedirect(callback, platform)).toThrow();
    callback.searchParams.set('state', authorization.state);
    const { serverUrl, payload } = consumeOidcRedirect(callback, platform);
    expect(serverUrl).toBe(base);
    expect(payload).toEqual({ code: 'code', state: authorization.state, codeVerifier: authorization.codeVerifier, redirectUri });
    expect(window.sessionStorage.length).toBe(0);
    expect(() => consumeOidcRedirect(callback, platform)).toThrow();
    await expect(completeOidcCallback(serverUrl, payload)).resolves.toEqual({ token: 'session' });
    expect(request).toHaveBeenLastCalledWith(base + '/api/auth/oidc/callback', expect.objectContaining({
      method: 'POST', body: JSON.stringify(payload),
    }));
  });

  it('keeps local login available when the configured server changes or lacks OIDC', async () => {
    request.mockImplementation(async (input) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/api/id/config') return new Response(null, { status: 404 });
      if (pathname === '/api/auth/config') return new Response(null, { status: 404 });
      if (pathname.endsWith('/api/auth/oidc/config')) return Response.json({ enabled: new URL(String(input), window.location.origin).pathname === '/api/auth/oidc/config' });
      return new Response(null, { status: 404 });
    });
    const modal = () => createElement(CloudAuthModal, { onClose: vi.fn(), onSuccess: vi.fn() });
    const view = render(modal());
    expect(await screen.findByRole('button', { name: /OIDC/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: '邮箱密码' }));
    expect(screen.getByLabelText('密码')).toBeTruthy();
    expect(screen.queryByLabelText('同步服务器')).toBeNull();
    for (const [index, value] of ['/other', '/offline'].entries()) {
      settings.serverUrl = value;
      view.rerender(modal());
      expect(screen.queryByText(/OIDC/)).toBeNull();
      await waitFor(() => expect(request.mock.calls.some(([input]) => String(input).includes(value))).toBe(true));
      expect(screen.queryByText(/OIDC/)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('button', { name: '登录' })).toBeTruthy();
    }
  });

  it('verifies the returned account before saving the web session and clears the callback URL', async () => {
    const redirectUri = resolveOidcRedirectUri('web');
    request.mockImplementation(async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.endsWith('/api/id/config')) return Response.json({ signup_mode: 'open' });
      if (pathname.endsWith('/api/auth/config')) return Response.json({ auth_mode: 'password', signup_mode: 'open' });
      if (pathname.endsWith('/api/auth/oidc/callback') && init?.method === 'POST') return Response.json({ token: 'session' });
      if (pathname.endsWith('/api/auth/oidc/authorize') && init?.method === 'POST') return Response.json(authorization);
      if (pathname.endsWith('/api/auth/me')) return Response.json({ accountId: 'account' });
      if (pathname === '/api/sync/account/guard') return Response.json({ ok: true });
      if (pathname.endsWith('/api/auth/oidc/config')) return new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    });
    await startOidcAuthorize(base, redirectUri);
    window.history.replaceState(null, '', redirectUri + '?code=code&state=' + authorization.state);
    const onSuccess = vi.fn();
    render(createElement(CloudAuthModal, { onClose: vi.fn(), onSuccess }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    const settings = { serverUrl: base, authToken: 'session', accountId: 'account' };
    expect(assertAccount).toHaveBeenCalledWith(settings);
    expect(assertAccount).toHaveBeenCalledBefore(save);
    expect(save).toHaveBeenCalledWith({ syncEnabled: true, serverUrl: base, authToken: 'session', accountId: 'account', syncMode: 'cloud' });
    expect(window.location.href).toBe(window.location.origin + '/');
  });

  it('preserves PKCE state in memory when sessionStorage throws SecurityError and surfaces a clear error if redirect loses memory state', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new DOMException('Session storage blocked', 'SecurityError');
      },
    });
    try {
      const redirectUri = resolveOidcRedirectUri('web');
      request.mockResolvedValueOnce(Response.json(authorization));
      await expect(startOidcAuthorize(base, redirectUri)).resolves.toEqual(authorization);

      // Same-tab memory fallback preserves PKCE state and succeeds.
      const callback = new URL(redirectUri + '?code=code-1&state=' + authorization.state);
      const consumed = consumeOidcRedirect(callback, 'web');
      expect(consumed.serverUrl).toBe(base);
      expect(consumed.payload).toEqual({
        code: 'code-1',
        codeVerifier: authorization.codeVerifier,
        redirectUri,
        state: authorization.state,
      });

      // Full-page redirect in a storage-blocked WebView loses memory state and surfaces a clear error.
      expect(() => consumeOidcRedirect(callback, 'web')).toThrow(/Session Storage|Session storage is blocked/);
    } finally {
      if (originalDescriptor) Object.defineProperty(window, 'sessionStorage', originalDescriptor);
    }
  });
});
