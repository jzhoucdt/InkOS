// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { suiteConfig } from '../../config/suiteConfig';
import { CloudAuthModal } from '../CloudAuthModal';

const { settings, runtime, invoke, openExternalUrl, setWorkspaceSettings } = vi.hoisted(() => ({
  settings: { serverUrl: '', syncMode: 'local' as 'local' | 'cloud' | 'self-hosted', syncEnabled: false, authToken: '', accountId: undefined as string | undefined },
  runtime: { platform: 'web' as 'web' | 'tauri' }, invoke: vi.fn(), openExternalUrl: vi.fn().mockResolvedValue(undefined), setWorkspaceSettings: vi.fn((patch: object) => Object.assign(settings, patch)),
}));

vi.mock('../../store/useInkStore', () => ({
  useInkStore: Object.assign((select: (state: unknown) => unknown) => select({ workspaceSettings: settings }), {
    getState: () => ({ workspaceSettings: settings, setWorkspaceSettings }),
  }),
}));
vi.mock('../../sync/workspaceSync', () => ({ assertWorkspaceSyncAccount: vi.fn() }));
vi.mock('../../sync/localSafetySnapshot', () => ({ ensurePreCloudMergeSafetySnapshot: vi.fn(async () => undefined) }));
vi.mock('../../runtime/adapter', () => ({ runtimeAdapter: runtime }));
vi.mock('../../runtime/externalUrl', () => ({ openExternalUrl }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({ ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke }));

const configPath = '/api/id/config';
const legacyCaptchaPath = '/api/auth/captcha-config';
const smsPath = '/api/id/sms/send-code';
const phone = '13800138000';
const captchaConfig = { enabled: true, prefix: 'test-prefix', scene_id: 'login-scene', region: 'sgp' };
const commercial = { enabled: true, defaultServerUrl: 'https://suite.example.test', authMode: 'hybrid', phoneAuthBasePath: '/api/auth/phone' } as const;
const request = vi.fn<typeof fetch>();
type SdkOptions = {
  button: string;
  captchaVerifyCallback(param: string): Promise<{ captchaResult: boolean; bizResult: boolean }>;
  getInstance(instance: { destroy(): void }): void;
};
const initCaptcha = vi.fn((options: SdkOptions) => {
  for (const id of ['aliyunCaptcha-mask', 'aliyunCaptcha-window-popup']) {
    const element = document.createElement('div');
    element.id = id;
    document.body.append(element);
  }
  options.getInstance({ destroy: vi.fn() });
});

const path = (input: Parameters<typeof fetch>[0]) => new URL(String(input)).pathname;
const calls = (pathname: string) => request.mock.calls.filter(([input]) => path(input) === pathname);
const payload = (call: Parameters<typeof fetch> | undefined) => JSON.parse(String(call?.[1]?.body));
const missing = () => Response.json({}, { status: 404 });
function modal() {
  return render(<CloudAuthModal onClose={vi.fn()} onSuccess={vi.fn()} />);
}
function sendCode() {
  fireEvent.change(screen.getByLabelText('手机号'), { target: { value: phone } });
  fireEvent.click(screen.getByRole('button', { name: '获取验证码' }));
}
function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  runtime.platform = 'web';
  settings.serverUrl = '';
  settings.syncMode = 'local';
  settings.syncEnabled = false;
  settings.authToken = '';
  settings.accountId = undefined;
  setWorkspaceSettings.mockClear();
  delete suiteConfig.cloud;
  vi.stubEnv('VITE_SYNC_SERVER_URL', '');
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('initAliyunCaptcha', initCaptcha);
  const prototype = HTMLDialogElement.prototype;
  for (const method of ['showModal', 'show', 'close'] as const) {
    if (!prototype[method]) Object.defineProperty(prototype, method, { configurable: true, value(this: HTMLDialogElement) { this.open = method !== 'close'; } });
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  request.mockReset();
  initCaptcha.mockReset();
  invoke.mockReset();
  openExternalUrl.mockReset().mockResolvedValue(undefined);
  delete suiteConfig.cloud;
  window.sessionStorage.clear();
});

describe('cloud authentication modal', () => {
  it('defaults to phone SMS without a legacy phone endpoint and lets users switch to either password method', async () => {
    request.mockImplementation(async (input) => path(input) === configPath ? Response.json({ captcha_enabled: false }) : missing());
    modal();
    expect(await screen.findByRole('radio', { name: '手机短信', checked: true })).toBeTruthy();
    expect(screen.getByLabelText('手机号')).toBeTruthy();
    expect(screen.getByLabelText('短信验证码')).toBeTruthy();
    expect(screen.queryByLabelText('密码')).toBeNull();
    expect(screen.queryByLabelText('邮箱')).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: '手机密码' }));
    expect(screen.getByLabelText('手机号')).toBeTruthy();
    expect(screen.getByLabelText('密码')).toBeTruthy();
    expect(screen.queryByLabelText('短信验证码')).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: '邮箱密码' }));
    expect(screen.getByLabelText('邮箱')).toBeTruthy();
    expect(screen.getByLabelText('密码')).toBeTruthy();
    expect(screen.queryByLabelText('手机号')).toBeNull();
  });

  it.each([undefined, commercial])('omits the server input and resolves the automatic web origin for %o', async (cloud) => {
    suiteConfig.cloud = cloud;
    request.mockImplementation(async (input) => path(input) === configPath ? Response.json({ captcha_enabled: false }) : missing());
    modal();
    expect(screen.queryByLabelText('同步服务器')).toBeNull();
    expect(document.querySelector('input[inputmode="url"]')).toBeNull();
    await waitFor(() => expect(String(calls(configPath)[0]?.[0])).toBe(`${cloud?.defaultServerUrl ?? location.origin}${configPath}`));
  });

  it('uses the build-time server before suite and settings defaults', async () => {
    suiteConfig.cloud = commercial;
    settings.serverUrl = 'https://settings.example.test';
    vi.stubEnv('VITE_SYNC_SERVER_URL', ' https://build.example.test ');
    request.mockImplementation(async () => Response.json({ captcha_enabled: false }));
    modal();
    await waitFor(() => expect(String(calls(configPath)[0]?.[0])).toBe(`https://build.example.test${configPath}`));
  });

  it('waits for the initial config, opens the popup once above the dialog, and verifies before SMS', async () => {
    const pending = deferredResponse();
    request.mockImplementation(async (input) => {
      if (path(input) === configPath) return pending.promise;
      if (path(input) === smsPath) return Response.json({ ok: true });
      return missing();
    });
    const click = vi.spyOn(HTMLButtonElement.prototype, 'click');
    const view = modal();
    sendCode();
    await waitFor(() => expect(calls(configPath)).toHaveLength(1));
    expect(calls(smsPath)).toHaveLength(0);
    expect(initCaptcha).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => pending.resolve(Response.json({ captcha: captchaConfig })));
    await waitFor(() => expect(initCaptcha).toHaveBeenCalledOnce());
    const options = initCaptcha.mock.calls[0][0];
    expect(options).toMatchObject({ immediate: true, mode: 'popup', SceneId: captchaConfig.scene_id, region: captchaConfig.region });
    expect(click).not.toHaveBeenCalled();
    expect(view.container.querySelector('dialog[data-cloud-captcha]')?.hasAttribute('open')).toBe(true);
    expect(document.getElementById('aliyunCaptcha-window-popup')?.parentElement).toBe(document.body);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls(smsPath)).toHaveLength(0);

    await act(async () => {
      await expect(options.captchaVerifyCallback('test-verification')).resolves.toEqual({ captchaResult: true, bizResult: true });
    });
    await screen.findByText('60 秒后重发');
    expect(payload(calls(smsPath)[0])).toEqual({ phone: `+86${phone}`, purpose: 'login', captcha_verify_param: 'test-verification' });
    expect(view.container.querySelector('dialog[data-cloud-captcha]')).toBeNull();
    expect(document.getElementById('aliyunCaptcha-window-popup')).toBeNull();
  });

  it('opens the popup for registration and shows red feedback only after a failed verification', async () => {
    request.mockImplementation(async (input) => {
      if (path(input) === configPath) return Response.json({ brand_name: 'Ink ID', signup_mode: 'open', captcha: captchaConfig });
       if (path(input) === smsPath) return calls(smsPath).length <= 2
        ? Response.json({ detail: { code: 'CAPTCHA_REQUIRED', message: '请先完成人机验证' } }, { status: 400 })
        : Response.json({ ok: true });
      return missing();
    });
    modal();
    await screen.findByRole('heading', { name: '织野账号 · Folven ID' });
    fireEvent.click(screen.getByRole('radio', { name: '注册' }));
    sendCode();
    await waitFor(() => expect(initCaptcha).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
    const { captchaVerifyCallback } = initCaptcha.mock.calls[0][0];
    await act(async () => {
      await expect(captchaVerifyCallback('rejected-verification')).resolves.toEqual({ captchaResult: false, bizResult: false });
    });
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => {
      await expect(captchaVerifyCallback('rejected-interactive-verification')).resolves.toEqual({ captchaResult: false, bizResult: false });
    });
    expect(screen.getByRole('alert').textContent).toBe('人机验证未通过，请重试');
    await act(async () => {
      await expect(captchaVerifyCallback('accepted-verification')).resolves.toEqual({ captchaResult: true, bizResult: true });
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(payload(calls(smsPath)[2])).toEqual({ phone: `+86${phone}`, purpose: 'register', captcha_verify_param: 'accepted-verification' });
  });

  it('opens the configured HTTPS invite application page in the external browser', async () => {
    const applyUrl = 'https://apply.example.test/request-invite';
    request.mockImplementation(async (input) => path(input) === configPath
      ? Response.json({ signup_mode: 'invite', apply_url: applyUrl }) : missing());
    modal();
    await screen.findByRole('heading', { name: '织野账号 · Folven ID' });
    fireEvent.click(screen.getByRole('radio', { name: '注册' }));

    const link = await screen.findByRole('button', { name: '没有邀请码？前往申请 ↗' });
    fireEvent.click(link);
    await waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith(applyUrl));
  });

  it('uses the official invite application fallback and suppresses unsafe application URLs', async () => {
    suiteConfig.cloud = { enabled: true, defaultServerUrl: 'https://official.example.test', authMode: 'password' };
    request.mockImplementation(async (input) => path(input) === configPath
      ? Response.json({ signup_mode: 'invite' }) : missing());
    modal();
    await screen.findByRole('heading', { name: '织野账号 · Folven ID' });
    fireEvent.click(screen.getByRole('radio', { name: '注册' }));
    fireEvent.click(await screen.findByRole('button', { name: '没有邀请码？前往申请 ↗' }));
    await waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith('https://lcnixm01o0ez.feishu.cn/share/base/shrcn5lSmYj5lI6uV4ov9tAeMop'));

    cleanup();
    openExternalUrl.mockClear();
    request.mockImplementation(async (input) => path(input) === configPath
      ? Response.json({ signup_mode: 'invite', apply_url: 'javascript:alert(1)' }) : missing());
    modal();
    fireEvent.click(await screen.findByRole('radio', { name: '注册' }));
    await waitFor(() => expect(screen.getByLabelText('邀请码')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '没有邀请码？前往申请 ↗' })).toBeNull();
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('does not expose an HTTP invite application URL', async () => {
    request.mockImplementation(async (input) => path(input) === configPath
      ? Response.json({ signup_mode: 'invite', apply_url: 'http://apply.example.test/request-invite' }) : missing());
    modal();
    await screen.findByRole('heading', { name: '织野账号 · Folven ID' });
    fireEvent.click(screen.getByRole('radio', { name: '注册' }));
    await waitFor(() => expect(screen.getByLabelText('邀请码')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '没有邀请码？前往申请 ↗' })).toBeNull();
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('labels Folven ID authentication as a server account in self-hosted mode', async () => {
    settings.serverUrl = 'https://self-hosted.example.test';
    settings.syncMode = 'self-hosted';
    request.mockImplementation(async (input) => path(input) === configPath
      ? Response.json({ signup_mode: 'invite', captcha_enabled: false }) : missing());
    modal();

    expect(await screen.findByRole('heading', { name: '服务器账号' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '织野账号 · Folven ID' })).toBeNull();
  });

  it('silently refreshes stale config when a direct SMS call returns CAPTCHA_REQUIRED', async () => {
    const refreshed = deferredResponse();
    request.mockImplementation(async (input) => {
      if (path(input) === configPath) return calls(configPath).length === 1
        ? Response.json({}) : calls(configPath).length === 2 ? Response.json({ captcha_enabled: false }) : refreshed.promise;
      if (path(input) === smsPath) return calls(smsPath).length === 1
        ? Response.json({ code: 'CAPTCHA_REQUIRED' }, { status: 400 }) : Response.json({ ok: true });
      return missing();
    });
    modal();
    fireEvent.click(screen.getByRole('radio', { name: '手机短信' }));
    sendCode();
    await waitFor(() => expect(calls(configPath)).toHaveLength(3));
    expect(calls(smsPath)).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(initCaptcha).not.toHaveBeenCalled();
    await act(async () => refreshed.resolve(Response.json({ captcha: captchaConfig })));
    await waitFor(() => expect(initCaptcha).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { await initCaptcha.mock.calls[0][0].captchaVerifyCallback('updated-verification'); });
    expect(payload(calls(smsPath)[1]).captcha_verify_param).toBe('updated-verification');
  });

  it('awaits the InkOS fallback config when Cloud ID omits captcha', async () => {
    const fallback = deferredResponse();
    request.mockImplementation(async (input) => {
      if (path(input) === configPath) return Response.json({ signup_mode: 'open' });
      if (path(input) === legacyCaptchaPath) return fallback.promise;
      return missing();
    });
    modal();
    fireEvent.click(screen.getByRole('radio', { name: '手机短信' }));
    sendCode();
    await waitFor(() => expect(calls(legacyCaptchaPath)).toHaveLength(1));
    expect(calls(smsPath)).toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => fallback.resolve(Response.json(captchaConfig)));
    await waitFor(() => expect(initCaptcha).toHaveBeenCalledOnce());
  });

  it('requires captcha on the legacy SMS fallback after LifeOS SMS is unavailable', async () => {
    suiteConfig.cloud = commercial;
    const legacy = deferredResponse();
    const legacySmsPath = `${commercial.phoneAuthBasePath}/sms/send`;
    request.mockImplementation(async (input) => {
      if (path(input) === configPath) return Response.json({ captcha_enabled: false });
      if (path(input) === `${commercial.phoneAuthBasePath}/config`) return legacy.promise;
      if (path(input) === legacySmsPath) return Response.json({ ok: true });
      return missing();
    });
    modal();
    sendCode();
    await waitFor(() => expect(calls(smsPath)).toHaveLength(1));
    expect(calls(legacySmsPath)).toHaveLength(0);
    await act(async () => legacy.resolve(Response.json({ smsEnabled: true, captcha: captchaConfig })));
    await waitFor(() => expect(initCaptcha).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls(legacySmsPath)).toHaveLength(0);
    await act(async () => { await initCaptcha.mock.calls[0][0].captchaVerifyCallback('legacy-verification'); });
    expect(payload(calls(legacySmsPath)[0])).toEqual({ phone: `+86${phone}`, captcha_verify_param: 'legacy-verification' });
  });

  it('restores the modal and displays a red error when the SDK fails to initialize', async () => {
    request.mockImplementation(async (input) => path(input) === configPath ? Response.json({ captcha: captchaConfig }) : missing());
    initCaptcha.mockImplementationOnce(() => { throw new Error('SDK unavailable'); });
    const view = modal();
    fireEvent.click(screen.getByRole('radio', { name: '手机短信' }));
    sendCode();
    expect((await screen.findByRole('alert')).textContent).toBe('人机验证暂时无法加载，请重试');
    expect(view.container.querySelector('dialog[data-cloud-captcha]')).toBeNull();
    expect(calls(smsPath)).toHaveLength(0);
  });

  it('restores the modal when the captcha is dismissed and leaves SMS available to retry', async () => {
    request.mockImplementation(async (input) => path(input) === configPath ? Response.json({ captcha: captchaConfig }) : missing());
    const view = modal();
    fireEvent.click(screen.getByRole('radio', { name: '手机短信' }));
    sendCode();
    await waitFor(() => expect(initCaptcha).toHaveBeenCalledOnce());
    await act(async () => document.getElementById('aliyunCaptcha-window-popup')?.remove());
    expect(await screen.findByRole('button', { name: '获取验证码' })).toBeTruthy();
    expect(view.container.querySelector('dialog[data-cloud-captcha]')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls(smsPath)).toHaveLength(0);
  });

  it.each([false, true])('opens OIDC after healing the Tauri alias, with unavailable opener=%s', async (unavailable) => {
    runtime.platform = 'tauri';
    settings.serverUrl = 'http://tauri.localhost';
    suiteConfig.cloud = commercial;
    const authorizeUrl = 'https://login.example.test/oidc';
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    if (unavailable) invoke.mockRejectedValueOnce(new Error('Command open_external_url not found'));
    request.mockImplementation(async (input) => {
      if (path(input) === configPath) return Response.json({ captcha_enabled: false });
      if (path(input) === '/api/auth/oidc/config') return Response.json({ enabled: true });
      if (path(input) === '/api/auth/oidc/authorize') return Response.json({ authorizeUrl, state: 'test-state', codeVerifier: 'test-verifier' });
      return missing();
    });
    modal();
    fireEvent.click(await screen.findByRole('button', { name: /OIDC/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('open_external_url', { url: authorizeUrl }));
    if (unavailable) await waitFor(() => expect(open).toHaveBeenCalledWith(authorizeUrl, '_blank', 'noopener,noreferrer'));
    else expect(open).not.toHaveBeenCalled();
    expect(String(calls(configPath)[0]?.[0])).toBe(`${commercial.defaultServerUrl}${configPath}`);
  });

  it('uses standalone password registration for a server without Folven ID', async () => {
    const onSuccess = vi.fn();
    request.mockImplementation(async (input, init) => {
      const pathname = path(input);
      if (pathname === configPath) return missing();
      if (pathname === '/api/auth/config') return Response.json({ auth_mode: 'password', require_auth: true, signup_mode: 'open', needs_setup: true, oidc_enabled: false });
      if (pathname === '/api/auth/register') return Response.json({ token: 'standalone-token' });
      if (pathname === '/api/auth/me') return Response.json({ accountId: 'alice-id', username: 'alice' });
      if (pathname === '/api/sync/account/guard') return Response.json({ ok: true });
      if (init?.method === 'POST') return Response.json({ ok: true });
      return missing();
    });
    render(<CloudAuthModal onClose={vi.fn()} onSuccess={onSuccess} serverUrl="https://standalone.example.test" />);
    await screen.findByRole('heading', { name: '登录服务器账号' });
    expect(screen.queryByText('织野账号 · Folven ID')).toBeNull();
    expect(screen.queryByText('邀请码')).toBeNull();
    expect(screen.queryByText('短信验证码')).toBeNull();
    expect(screen.queryByText('忘记密码？')).toBeNull();
    expect(screen.queryByText(/管理织野账号/)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '注册' }));
    expect(screen.getByText('首次初始化：请创建第一个账号。')).toBeTruthy();
    const username = screen.getByLabelText('用户名或邮箱') as HTMLInputElement;
    expect(username.type).toBe('text');
    fireEvent.change(username, { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('密码（至少 8 位）'), { target: { value: 'password123' } });
    fireEvent.change(screen.getByLabelText('确认密码'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }));
    await waitFor(() => expect(calls('/api/auth/register')).toHaveLength(1));
    expect(payload(calls('/api/auth/register')[0])).toEqual({ username: 'alice', password: 'password123' });
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(settings.syncMode).toBe('self-hosted');
  });

  it('logs in with a plain standalone username and blocks closed registration', async () => {
    request.mockImplementation(async (input, init) => {
      const pathname = path(input);
      if (pathname === configPath) return missing();
      if (pathname === '/api/auth/config') return Response.json({ auth_mode: 'password', require_auth: true, signup_mode: 'closed', needs_setup: false, oidc_enabled: false });
      if (pathname === '/api/auth/login') return Response.json({ token: 'standalone-token' });
      if (pathname === '/api/auth/me') return Response.json({ accountId: 'alice-id', username: 'alice' });
      if (init?.method === 'POST') return Response.json({ ok: true });
      return missing();
    });
    const onSuccess = vi.fn();
    render(<CloudAuthModal onClose={vi.fn()} onSuccess={onSuccess} serverUrl="https://standalone.example.test" />);
    const username = await screen.findByLabelText('用户名或邮箱') as HTMLInputElement;
    expect(username.type).toBe('text');
    fireEvent.change(username, { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password123' } });
    const registerTab = screen.getByRole('radio', { name: '注册' }) as HTMLButtonElement;
    expect(registerTab.disabled).toBe(true);
    expect(screen.getByText('当前服务器已关闭公开注册，请联系管理员。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(calls('/api/auth/login')).toHaveLength(1));
    expect(payload(calls('/api/auth/login')[0])).toEqual({ username: 'alice', password: 'password123' });
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  });
});
