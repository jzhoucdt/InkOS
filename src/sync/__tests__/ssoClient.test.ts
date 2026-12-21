// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { useInkStore } from '../../store/useInkStore';
import { resolveLocale, useI18nStore } from '../../i18n';
import { applyVerifiedAccount, clearActiveSuiteProfile, fetchLifeosIdConfig, parseSuiteProfile, refreshActiveSuiteProfile, useSuiteProfile } from '../ssoClient';

const config = { enabled: true, apps: [], sso: { endpoint: '/', profilePath: '/me', themeSyncEnabled: false } };
const session = { authToken: 'session', accountId: 'reader', serverUrl: 'https://sync.example.com' };
const request = vi.fn<typeof fetch>();
const refresh = () => refreshActiveSuiteProfile(config, session.authToken);
const cached = () => useInkStore.getState().workspaceSettings.accountProfile;
const mount = () => renderHook(() => useSuiteProfile(config, useInkStore((state) => state.workspaceSettings.authToken)));

beforeEach(async () => {
  vi.stubGlobal('isTauri', true);
  vi.stubGlobal('fetch', request);
  await inkDb.open();
  useInkStore.setState({ hydrated: true });
  useInkStore.getState().setWorkspaceSettings(session);
  vi.spyOn(Date, 'now').mockReturnValue(1000);
});

afterEach(async () => {
  cleanup();
  resetWritingFreezeForTest();
  vi.useRealTimers();
  clearActiveSuiteProfile();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  request.mockReset();
  await useInkStore.getState().flushPersistence();
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.delete();
});

describe('Cloud ID captcha config', () => {
  it.each([
    { captcha_enabled: true, captcha_prefix: 'prefix', captcha_scene_id: 'scene', captcha_region: 'sgp' },
    { captcha: { enabled: true, prefix: 'prefix', scene_id: 'scene', region: 'sgp' } },
  ])('normalizes published captcha settings from %o', async (value) => {
    request.mockResolvedValueOnce(Response.json({ data: value }));
    await expect(fetchLifeosIdConfig(session.serverUrl)).resolves.toMatchObject({
      captcha_enabled: true, captcha_prefix: 'prefix', captcha_scene_id: 'scene', captcha_region: 'sgp',
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it('defaults to captcha disabled when both config endpoints are absent in standalone mode', async () => {
    request.mockImplementation(async () => new Response(null, { status: 404 }));
    await expect(fetchLifeosIdConfig(session.serverUrl)).resolves.toMatchObject({ captcha_enabled: false });
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/api/id/config', '/api/auth/captcha-config']);
  });
});

describe('suite avatar refresh', () => {
  it('defers focus and visibility refreshes together and drops pending work on unmount', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    request.mockResolvedValueOnce(Response.json({ avatarUrl: '/old' }))
      .mockResolvedValueOnce(Response.json({ avatarUrl: '/new' }));
    const view = mount();
    await act(refresh);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(Date.now).mockReturnValue(61000);
    enterWritingFreeze();
    window.dispatchEvent(new Event('focus'));
    exitWritingFreeze();
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(499);
    expect(request).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(2); });
    expect(request).toHaveBeenCalledTimes(2);
    expect(view.result.current?.avatarUrl).toBe(session.serverUrl + '/new');
    vi.mocked(Date.now).mockReturnValue(121000);
    enterWritingFreeze();
    window.dispatchEvent(new Event('focus'));
    view.unmount();
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(501);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('shares in-flight work and a 60 second cooldown across mounts, focus and visible events', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    request.mockResolvedValueOnce(Response.json({ avatar_url: '/one' })).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ avatar_url: '/two' }));
    const first = refresh();
    expect(refresh()).toBe(first);
    await first;
    const left = mount();
    const right = mount();
    vi.mocked(Date.now).mockReturnValue(60999);
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await refresh();
    expect(request).toHaveBeenCalledTimes(1);
    vi.mocked(Date.now).mockReturnValue(61000);
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(request).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(request).toHaveBeenCalledTimes(2);
    await refresh();
    window.dispatchEvent(new Event('focus'));
    expect(request).toHaveBeenCalledTimes(2);
    expect(right.result.current?.avatarUrl).toBe(session.serverUrl + '/one');
    left.unmount();
    vi.mocked(Date.now).mockReturnValue(121000);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(right.result.current?.avatarUrl).toBe(session.serverUrl + '/two');
    right.unmount();
    vi.mocked(Date.now).mockReturnValue(181000);
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('refreshes /me once at 60 seconds and publishes the new avatar to all subscribers', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    request.mockResolvedValueOnce(Response.json({ avatarUrl: '/old' }))
      .mockResolvedValueOnce(Response.json({ user: { avatar: '/new' } }));
    const first = mount();
    const second = mount();
    await act(refresh);
    expect(first.result.current?.avatarUrl).toBe(session.serverUrl + '/old');
    vi.mocked(Date.now).mockReturnValue(60999);
    window.dispatchEvent(new Event('focus'));
    vi.mocked(Date.now).mockReturnValue(61000);
    visibility.mockReturnValue('hidden');
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(request).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(String(request.mock.calls[1][0])).toBe(session.serverUrl + '/me');
    expect(first.result.current?.avatarUrl).toBe(session.serverUrl + '/new');
    expect(second.result.current?.avatarUrl).toBe(session.serverUrl + '/new');
    expect(cached()?.avatarUrl).toBe(session.serverUrl + '/new');
  });

  it('does not fetch on mount, focus or visibility without a token', () => {
    useInkStore.getState().setWorkspaceSettings({ authToken: '' });
    mount();
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(request).not.toHaveBeenCalled();
  });

  it('does not refresh a suite profile without a configured endpoint', async () => {
    const unconfigured = { ...config, sso: { ...config.sso, endpoint: '  ' } };
    await refreshActiveSuiteProfile(unconfigured, session.authToken);
    renderHook(() => useSuiteProfile(unconfigured, session.authToken));
    window.dispatchEvent(new Event('focus'));
    expect(request).not.toHaveBeenCalled();
  });

  it('updates the cached avatar, preserves partial responses and honors explicit removal', async () => {
    applyVerifiedAccount(session, session.authToken, { name: 'Reader', avatarUrl: '/first' });
    request.mockResolvedValueOnce(Response.json({ avatar_url: '/second' }))
      .mockResolvedValueOnce(Response.json({ username: 'reader' }))
      .mockResolvedValueOnce(Response.json({ profile: { avatarUrl: null } }));
    await refresh();
    expect(cached()?.avatarUrl).toBe(session.serverUrl + '/second');
    vi.mocked(Date.now).mockReturnValue(61000);
    await refresh();
    expect(cached()?.avatarUrl).toBe(session.serverUrl + '/second');
    vi.mocked(Date.now).mockReturnValue(121000);
    await refresh();
    expect(cached()).toEqual({ name: 'Reader', username: 'reader', avatarUrl: undefined });
  });

  it('allows a verified avatar to replace remote data without resurrecting it after removal', async () => {
    request.mockResolvedValueOnce(Response.json({ avatarUrl: '/old' }));
    await refresh();
    const updated = { ...session, profile: { avatar_url: '/new' } };
    applyVerifiedAccount(updated, session.authToken);
    expect(cached()?.avatarUrl).toBe(session.serverUrl + '/new');
    applyVerifiedAccount(session, session.authToken, { avatarUrl: 'javascript:void(0)' });
    expect(cached()?.avatarUrl).toBe(session.serverUrl + '/new');
    applyVerifiedAccount(session, session.authToken, { avatar_url: '  ' });
    applyVerifiedAccount(session, session.authToken);
    expect(cached()?.avatarUrl).toBeUndefined();
  });

  it('cancels a pending request while disabled and refreshes immediately when re-enabled', async () => {
    let finish!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json({ avatarUrl: '/new' }));
    const pending = refresh();
    const view = renderHook((enabled) => useSuiteProfile({ ...config, enabled }, session.authToken), { initialProps: true });
    expect(request).toHaveBeenCalledTimes(1);
    view.rerender(false);
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    finish(Response.json({ avatarUrl: '/late' }));
    await pending;
    window.dispatchEvent(new Event('focus'));
    expect(request).toHaveBeenCalledTimes(1);
    expect(view.result.current).toBeUndefined();
    await act(async () => { view.rerender(true); });
    expect(view.result.current?.avatarUrl).toBe(session.serverUrl + '/new');
  });

  it.each([{ accountId: 'other' }, { serverUrl: 'https://other.example.com' }, { authToken: 'next' }])(
    'drops old details, cancels stale work and refreshes immediately on %o', async (change) => {
      let finish!: (response: Response) => void;
      request.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
        .mockResolvedValueOnce(Response.json({ name: 'New' }));
      applyVerifiedAccount(session, session.authToken, { avatar_url: '/old' });
      const pending = refresh();
      const view = mount();
      await act(async () => { useInkStore.getState().setWorkspaceSettings(change); });
      expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
      finish(Response.json({ avatar_url: '/late' }));
      await pending;
      expect(view.result.current?.name).toBe('New');
      expect(view.result.current?.avatarUrl).toBeUndefined();
      expect(cached()?.avatarUrl).toBeUndefined();
    });

  it('waits for hydration, refreshes on focus and resets the cooldown on sign-out', async () => {
    useInkStore.setState({ hydrated: false });
    request.mockImplementation(async () => Response.json({ name: 'Reader' }));
    const view = mount();
    window.dispatchEvent(new Event('focus'));
    expect(request).not.toHaveBeenCalled();
    await act(async () => { useInkStore.setState({ hydrated: true }); });
    vi.mocked(Date.now).mockReturnValue(61000);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(request).toHaveBeenCalledTimes(2);
    act(clearActiveSuiteProfile);
    window.dispatchEvent(new Event('focus'));
    expect(request).toHaveBeenCalledTimes(2);
    expect(view.result.current).toBeUndefined();
    await act(refresh);
    expect(request).toHaveBeenCalledTimes(3);
  });
});

describe('SuiteProfile language sync', () => {
  afterEach(() => {
    localStorage.clear();
    useI18nStore.setState({
      preference: 'system',
      locale: resolveLocale('system', 'zh-CN'),
      updatedAt: null,
      scope: null,
      editCount: 0,
    });
  });

  it('parses language and language_updated_at from top-level, profile, preferences, and prefs_json', () => {
    const ts = '2026-06-05T10:00:00.000Z';
    expect(parseSuiteProfile({ language: 'en-US', language_updated_at: ts })).toMatchObject({
      language: 'en-US',
      languageUpdatedAt: Date.parse(ts),
    });
    expect(parseSuiteProfile({ profile: { language: 'zh', languageUpdatedAt: 1700000000000 } })).toMatchObject({
      language: 'zh-CN',
      languageUpdatedAt: 1700000000000,
    });
    expect(parseSuiteProfile({ user: { preferences: { language: 'system', language_updated_at: ts } } })).toMatchObject({
      language: 'system',
      languageUpdatedAt: Date.parse(ts),
    });
    expect(parseSuiteProfile({ prefs_json: { language: 'en-GB', language_updated_at: ts } })).toMatchObject({
      language: 'en-US',
      languageUpdatedAt: Date.parse(ts),
    });
  });

  it('applies newer remote profile language and preserves newer local language preference', async () => {
    localStorage.clear();
    useI18nStore.setState({
      preference: 'system',
      locale: resolveLocale('system', 'zh-CN'),
      updatedAt: null,
      scope: null,
      editCount: 0,
    });

    request.mockResolvedValueOnce(Response.json({
      account_id: 'reader',
      language: 'en-US',
      language_updated_at: '2026-06-01T12:00:00.000Z',
    }));
    await act(refresh);
    expect(useI18nStore.getState().preference).toBe('en-US');
    expect(useI18nStore.getState().scope).toBe('reader');

    // Local change with newer timestamp should not be overwritten by older profile payload
    const newerLocal = Date.parse('2026-06-02T12:00:00.000Z');
    vi.mocked(Date.now).mockReturnValue(newerLocal);
    useI18nStore.getState().setLanguage('zh-CN');

    vi.mocked(Date.now).mockReturnValue(newerLocal + 61_000);
    request.mockResolvedValueOnce(Response.json({
      account_id: 'reader',
      language: 'en-US',
      language_updated_at: '2026-06-01T12:00:00.000Z',
    }));
    await act(refresh);
    expect(useI18nStore.getState().preference).toBe('zh-CN');

    // Signing out resets i18n scope
    act(clearActiveSuiteProfile);
    expect(useI18nStore.getState().scope).toBeNull();
  });
});

