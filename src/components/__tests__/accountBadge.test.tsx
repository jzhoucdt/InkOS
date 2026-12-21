// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { suiteConfig } from '../../config/suiteConfig';
import { inkDb } from '../../db/inkDb';
import { useInkStore } from '../../store/useInkStore';
import { applyVerifiedAccount, clearActiveSuiteProfile, parseSuiteProfile, refreshActiveSuiteProfile } from '../../sync/ssoClient';
import * as logoutModals from '../LogoutConfirmModals';
import { AccountBadge } from '../SuiteControls';

const serverUrl = 'https://sync.example.com';
const account = { accountId: 'account', username: 'reader' };
const token = 'session';
const request = vi.fn<typeof fetch>();

beforeEach(async () => {
  vi.stubGlobal('isTauri', true);
  vi.stubGlobal('fetch', request);
  suiteConfig.enabled = true;
  suiteConfig.sso = { endpoint: '/', profilePath: '/api/profile', themeSyncEnabled: false };
  await inkDb.open();
  useInkStore.getState().setWorkspaceSettings({ serverUrl, authToken: token, accountId: account.accountId, syncEnabled: true });
});

afterEach(async () => {
  cleanup();
  clearActiveSuiteProfile();
  await useInkStore.getState().flushPersistence();
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.delete();
  suiteConfig.enabled = false;
  delete suiteConfig.sso;
  request.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('account badge', () => {
  it('closes the account menu and requests logout confirmation before changing the session', async () => {
    const requestLogout = vi.spyOn(logoutModals, 'requestAccountLogout');
    request.mockResolvedValueOnce(Response.json({}));
    applyVerifiedAccount(account, token);
    render(<AccountBadge onCloudAuth={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'reader' });
    await act(async () => { fireEvent.click(trigger); });
    fireEvent.click(screen.getByRole('button', { name: '退出登录' }));

    expect(requestLogout).toHaveBeenCalledOnce();
    expect(useInkStore.getState().workspaceSettings.accountId).toBe(account.accountId);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: '退出登录' })).toBeNull();
  });

  it('resolves desktop profile and protected avatar paths on the server, then falls back to the nickname', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:avatar');
    request.mockResolvedValueOnce(Response.json({ data: { profile: { nickname: ' Alex ', avatar_url: '/avatars/one' } } }))
      .mockResolvedValueOnce(new Response('image', { headers: { 'Content-Type': 'image/png' } }));
    await refreshActiveSuiteProfile(suiteConfig, token);
    applyVerifiedAccount(account, token);
    const view = render(<AccountBadge onCloudAuth={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'Alex' });
    await waitFor(() => expect(trigger.querySelector('img')?.getAttribute('src')).toBe('blob:avatar'));
    const options = expect.objectContaining({ credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer session' } });
    expect(request).toHaveBeenNthCalledWith(1, new URL(`${serverUrl}/api/profile`), options);
    expect(request).toHaveBeenNthCalledWith(2, `${serverUrl}/avatars/one`, options);
    fireEvent.error(trigger.querySelector('img')!);
    expect(trigger.querySelector('[aria-hidden]')?.textContent).toBe('A');
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:avatar');
  });

  it('keeps login details on restart when SSO is offline and never sends auth to an external image host', async () => {
    const avatar = 'https://images.example.org/one.png';
    applyVerifiedAccount(account, token, { user: { display_name: 'Alex', avatar_url: avatar } });
    await useInkStore.getState().flushPersistence();
    clearActiveSuiteProfile();
    useInkStore.setState(useInkStore.getInitialState(), true);
    await useInkStore.getState().hydrateFromDb();
    request.mockRejectedValueOnce(new TypeError('offline'));
    await refreshActiveSuiteProfile(suiteConfig, token);
    applyVerifiedAccount(account, token);
    render(<AccountBadge onCloudAuth={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'Alex' });
    expect(trigger.querySelector('img')?.src).toBe(avatar);
    expect(request).toHaveBeenCalledTimes(1);
    act(() => useInkStore.getState().setWorkspaceSettings({ authToken: 'different' }));
    expect(useInkStore.getState().workspaceSettings.accountProfile).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Alex' })).toBeNull();
    expect(screen.getByRole('button', { name: '织野账号 · Folven ID' }).querySelector('img')).toBeNull();
  });

  it('uses the verified username without an avatar and ignores a different account response', async () => {
    applyVerifiedAccount(account, token);
    request.mockResolvedValueOnce(Response.json({ account_id: 'other', nickname: 'Other' }));
    await refreshActiveSuiteProfile(suiteConfig, token);
    render(<AccountBadge onCloudAuth={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'reader' });
    expect(trigger.querySelector('[aria-hidden]')?.textContent).toBe('R');
    expect(trigger.querySelector('img')).toBeNull();
  });

  it('accepts nested refreshed details and rejects invalid image sources', () => {
    const refreshed = { ...account, profile: { displayName: '新昵称', avatarUrl: 'data:image/png;base64,AAAA' } };
    applyVerifiedAccount(refreshed, token);
    render(<AccountBadge onCloudAuth={vi.fn()} />);
    expect(screen.getByRole('button', { name: '新昵称' }).querySelector('img')?.src).toBe(refreshed.profile.avatarUrl);
    for (const avatar_url of ['//other.example/x', 'https://tauri.localhost/x', 'javascript:void(0)', 'file:///x', 'data:text/plain,abc']) {
      expect(parseSuiteProfile({ avatar_url }, serverUrl)?.avatarUrl).toBeUndefined();
    }
    expect(request).not.toHaveBeenCalled();
  });
});
