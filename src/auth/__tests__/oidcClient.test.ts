// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudAuthModal } from '../../components/CloudAuthModal';
import { completeOidcCallback, consumeOidcRedirect, fetchOidcConfig, resolveOidcRedirectUri, startOidcAuthorize } from '../oidcClient';

const { save, assertAccount } = vi.hoisted(() => ({ save: vi.fn(), assertAccount: vi.fn() }));
vi.mock('../../store/useInkStore', () => ({
  useInkStore: Object.assign(() => ({ serverUrl: '/' }), { getState: () => ({ setWorkspaceSettings: save }) }),
}));
vi.mock('../../sync/workspaceSync', () => ({ assertWorkspaceSyncAccount: assertAccount }));
vi.mock('../../sync/ssoClient', () => ({
  parseSuiteProfile: vi.fn(), refreshActiveSuiteProfile: vi.fn(), setActiveSuiteProfile: vi.fn(),
}));

const base = window.location.origin + '/sync';
const authorization = { authorizeUrl: base + '/sign-in', state: 'request-id', codeVerifier: 'test-verifier' };
const request = vi.fn<typeof fetch>();

beforeEach(() => {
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
    request.mockResolvedValueOnce(Response.json({ enabled: true }))
      .mockResolvedValueOnce(Response.json({ enabled: false }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    render(createElement(CloudAuthModal, { onClose: vi.fn(), onSuccess: vi.fn() }));
    expect(await screen.findByRole('button', { name: /OIDC/ })).toBeTruthy();
    expect(screen.getByLabelText('密码')).toBeTruthy();
    for (const [index, value] of ['/other', '/offline'].entries()) {
      fireEvent.change(screen.getByLabelText('同步服务器'), { target: { value } });
      expect(screen.queryByText(/OIDC/)).toBeNull();
      await waitFor(() => expect(request).toHaveBeenCalledTimes(index + 2));
      expect(screen.queryByText(/OIDC/)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('button', { name: '登录' })).toBeTruthy();
    }
  });

  it('verifies the returned account before saving the web session and clears the callback URL', async () => {
    const redirectUri = resolveOidcRedirectUri('web');
    request.mockResolvedValueOnce(Response.json(authorization))
      .mockResolvedValueOnce(Response.json({ token: 'session' }))
      .mockResolvedValueOnce(Response.json({ accountId: 'account' }));
    await startOidcAuthorize(base, redirectUri);
    window.history.replaceState(null, '', redirectUri + '?code=code&state=' + authorization.state);
    const onSuccess = vi.fn();
    render(createElement(CloudAuthModal, { onClose: vi.fn(), onSuccess }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    const settings = { serverUrl: base, authToken: 'session', accountId: 'account' };
    expect(assertAccount).toHaveBeenCalledWith(settings);
    expect(assertAccount).toHaveBeenCalledBefore(save);
    expect(save).toHaveBeenCalledWith({ ...settings, syncEnabled: true });
    expect(window.location.href).toBe(window.location.origin + '/');
  });
});
