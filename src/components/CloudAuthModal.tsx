import { KeyRound, LoaderCircle, LogIn } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { completeOidcCallback, consumeOidcRedirect, fetchOidcConfig, oidcCallbackPath, resolveOidcRedirectUri, startOidcAuthorize } from '../auth/oidcClient';
import { suiteConfig } from '../config/suiteConfig';
import { healTauriServerUrl } from '../config/tauriOrigin';
import { runtimeAdapter } from '../runtime/adapter';
import { useInkStore } from '../store/useInkStore';
import { parseSuiteProfile, refreshActiveSuiteProfile, setActiveSuiteProfile } from '../sync/ssoClient';
import { createSyncClient, normalizeSyncUrl, SyncHttpError, type AuthSession, type PhoneAuthConfig } from '../sync/syncClient';
import { assertWorkspaceSyncAccount } from '../sync/workspaceSync';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { Dialog } from './Dialog';
import './cloudAuthModal.css';

type CaptchaConfig = NonNullable<PhoneAuthConfig['captcha']>;
type CaptchaOutcome = { captchaResult: boolean; bizResult: boolean };
type CaptchaInstance = { show?(): void; hide?(): void; destroy?(): void; __isFailoverStub?: boolean };
type CaptchaWindow = Window & {
  AliyunCaptchaConfig?: { region: string; prefix: string };
  initAliyunCaptcha?: (options: Record<string, unknown>) => void | Promise<unknown>;
  destroyCaptcha?: () => void;
};

const captchaSource = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
let captchaScript: Promise<void> | undefined;

function loadCaptcha(browser: CaptchaWindow, config: CaptchaConfig): Promise<void> {
  if (typeof browser.initAliyunCaptcha === 'function') return Promise.resolve();
  if (!captchaScript) {
    captchaScript = new Promise<void>((resolve, reject) => {
      browser.AliyunCaptchaConfig = { region: config.region || 'cn', prefix: config.prefix || '' };
      const script = document.createElement('script');
      const fail = () => {
        window.clearTimeout(timeout);
        script.remove();
        reject(new Error('验证码加载失败，请重试'));
      };
      const timeout = window.setTimeout(fail, 15_000);
      script.src = captchaSource;
      script.async = true;
      script.onload = () => {
        if (typeof browser.initAliyunCaptcha !== 'function') { fail(); return; }
        window.clearTimeout(timeout);
        resolve();
      };
      script.onerror = fail;
      document.head.append(script);
    }).catch((error: unknown) => { captchaScript = undefined; throw error; });
  }
  return captchaScript;
}

function teardownCaptcha(instance?: CaptchaInstance) {
  try { instance?.destroy?.(); } catch { /* Already torn down. */ }
  try { (window as CaptchaWindow).destroyCaptcha?.(); } catch { /* Already torn down. */ }
  document.getElementById('aliyunCaptcha-mask')?.remove();
  document.getElementById('aliyunCaptcha-window-popup')?.remove();
}

async function runAliyunCaptcha(
  config: CaptchaConfig,
  mount: HTMLDivElement,
  signal: AbortSignal,
  onVerify: (param: string) => Promise<CaptchaOutcome>,
): Promise<void> {
  const sceneId = config.sceneId || config.SceneId || (typeof config.scene_id === 'string' ? config.scene_id : undefined);
  if (!sceneId || !config.prefix) throw new Error('服务器验证码配置不完整');
  const browser = window as CaptchaWindow;
  browser.AliyunCaptchaConfig = { region: config.region || 'cn', prefix: config.prefix };
  await loadCaptcha(browser, config);
  if (signal.aborted) return;
  const dialog = mount.closest('dialog');

  return new Promise<void>((resolve, reject) => {
    let instance: CaptchaInstance | undefined;
    let settled = false;
    let suspendedDialog = false;
    let observer: MutationObserver | undefined;

    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      signal.removeEventListener('abort', cancel);
      window.removeEventListener('keydown', escape);
      teardownCaptcha(instance);
      if (suspendedDialog && dialog?.isConnected) {
        delete dialog.dataset.cloudCaptcha;
        if (!signal.aborted) { dialog.close(); dialog.showModal(); }
      }
      if (error) reject(error);
      else resolve();
    }

    const cancel = () => finish();
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      cancel();
    };
    signal.addEventListener('abort', cancel, { once: true });
    window.addEventListener('keydown', escape);

    if (dialog?.open) {
      dialog.close();
      dialog.dataset.cloudCaptcha = '';
      dialog.show();
      suspendedDialog = true;
    }

    void Promise.resolve().then(() => browser.initAliyunCaptcha?.({
      SceneId: sceneId,
      prefix: config.prefix,
      region: config.region || 'cn',
      mode: 'popup',
      element: `#${mount.id}`,
      button: `#${mount.id}-trigger`,
      immediate: true,
      language: 'cn',
      slideStyle: { width: Math.min(320, window.innerWidth - 48), height: 40 },
      captchaVerifyCallback: async (captchaVerifyParam: string): Promise<CaptchaOutcome> => {
        try {
          const outcome = await onVerify(captchaVerifyParam);
          if (outcome.captchaResult) {
            window.setTimeout(() => finish(), 150);
          }
          return outcome;
        } catch {
          return { captchaResult: false, bizResult: false };
        }
      },
      onBizResultCallback: () => undefined,
      getInstance: (value: CaptchaInstance) => {
        if (settled) { teardownCaptcha(value); return; }
        instance = value;
        if (value.__isFailoverStub) { finish(new Error('验证码暂不可用，请重试')); }
      },
    })).then(() => {
      if (settled) return;
      document.getElementById(`${mount.id}-trigger`)?.click();
      // If user dismisses the Aliyun popup manually, detect popup removal and restore dialog modal layer.
      observer = new MutationObserver(() => {
        const popup = document.getElementById('aliyunCaptcha-window-popup');
        if (popup && getComputedStyle(popup).display === 'none') {
          window.setTimeout(() => {
            if (!settled) {
              const current = document.getElementById('aliyunCaptcha-window-popup');
              if (!current || getComputedStyle(current).display === 'none') finish();
            }
          }, 250);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
    }).catch(() => finish(new Error('验证码暂不可用，请重试')));
  });
}

const dialString = (value: string) => value.trim().replace(/[\s()-]/g, '');
const mainlandPhone = /^1\d{10}$/;

function normalizePhone(value: string): string {
  const phone = dialString(value);
  if (mainlandPhone.test(phone)) return `+86${phone}`;
  if (/^\+[1-9]\d{1,14}$/.test(phone)) return phone;
  throw new Error('请输入有效的手机号或带国际区号的号码');
}

function errorMessage(error: unknown): string {
  if (error instanceof SyncHttpError) {
    if (error.status === 401) return '登录失败，请检查账号和凭据';
    if (error.status === 429) return '请求过于频繁，请稍后再试';
    if (error.status >= 500) return '云端服务暂不可用，请稍后再试';
  }
  if (error instanceof TypeError) return '无法连接云端服务器，请检查地址和网络';
  return error instanceof Error ? error.message : '请求失败，请重试';
}

export function CloudAuthModal({ onClose, onSuccess }: { onClose(): void; onSuccess(): void }) {
  const cloud = suiteConfig.cloud?.enabled ? suiteConfig.cloud : undefined;
  const mode = cloud?.authMode ?? 'password';
  const phonePath = cloud?.phoneAuthBasePath?.trim();
  const smsMode = Boolean(mode !== 'password' && phonePath);
  const settings = useInkStore((state) => state.workspaceSettings);
  const [serverUrl, setServerUrl] = useState(() =>
    healTauriServerUrl(settings.serverUrl, suiteConfig.cloud?.defaultServerUrl) || cloud?.defaultServerUrl || '',
  );
  const [tab, setTab] = useState<'sms' | 'credentials'>(smsMode ? 'sms' : 'credentials');
  const [phone, setPhone] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [pat, setPat] = useState('');
  const [credential, setCredential] = useState<'password' | 'token'>('password');
  const [registering, setRegistering] = useState(false);
  const [busy, setBusy] = useState<'send' | 'submit' | 'oidc'>();
  const [oidcServer, setOidcServer] = useState<string>();
  const [error, setError] = useState('');
  const [resendAt, setResendAt] = useState(0);
  const [retry, setRetry] = useState(0);
  const [phoneConfig, setPhoneConfig] = useState<{ url: string; retry: number; value?: PhoneAuthConfig; error?: string }>();
  const active = useRef<AbortController | undefined>(undefined);
  const captchaMount = useRef<HTMLDivElement>(null);
  const captchaId = `ink-captcha-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const url = serverUrl.trim() || '/';
  const remote = phoneConfig?.url === url && phoneConfig.retry === retry ? phoneConfig.value : undefined;
  const configError = phoneConfig?.url === url && phoneConfig.retry === retry ? phoneConfig.error : undefined;
  const smsEnabled = smsMode && remote?.smsEnabled === true;
  const smsUnavailable = remote && !smsEnabled;
  const fallbackEnabled = Boolean(phonePath && (remote?.fallbackPasswordEnabled ?? cloud?.fallbackPasswordEnabled));
  const passwordEnabled = mode !== 'phone-sms' || fallbackEnabled;
  const tokenEnabled = Boolean(phonePath && (cloud?.tokenLoginEnabled || remote?.patEnabled));
  const showCredentials = passwordEnabled || tokenEnabled;
  const visibleTab = tab === 'sms' && smsUnavailable && showCredentials ? 'credentials' : tab;
  const visibleCredential = tokenEnabled && (!passwordEnabled || credential === 'token') ? 'token' : 'password';
  const canRegister = Boolean(cloud?.allowRegistration && mode !== 'phone-sms');
  const fallbackLogin = fallbackEnabled && !registering && (mode === 'phone-sms' || username.trim().startsWith('+') || mainlandPhone.test(dialString(username)));

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchOidcConfig(url, controller.signal).then((config) => {
        if (!controller.signal.aborted) setOidcServer(config.enabled === true ? url : undefined);
      }).catch(() => {
        if (!controller.signal.aborted) setOidcServer(undefined);
      });
    }, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [url]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (runtimeAdapter.platform === 'tauri') {
      void import('@tauri-apps/api/event').then(({ listen }) =>
        listen<string[]>('deep-link://new-url', ({ payload }) => {
          const callback = payload.find((link) => link.startsWith(resolveOidcRedirectUri('tauri') + '?'));
          if (!disposed && callback) finishOidc(new URL(callback));
        }),
      ).then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch(() => undefined);
    } else if (window.location.pathname === oidcCallbackPath) {
      queueMicrotask(() => {
        if (disposed) return;
        const callback = new URL(window.location.href);
        window.history.replaceState(window.history.state, '', '/');
        finishOidc(callback);
      });
    }
    return () => { disposed = true; unlisten?.(); };
  }, []);

  useEffect(() => {
    if (!phonePath) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      void Promise.resolve().then(() => createSyncClient({ serverUrl: url }).getPhoneAuthConfig(phonePath)).then((value) => {
        if (!stale) setPhoneConfig({ url, retry, value });
      }).catch((reason: unknown) => {
        if (!stale) setPhoneConfig({ url, retry, error: errorMessage(reason) });
      });
    }, 200);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [phonePath, retry, url]);

  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!resendAt) return;
    const timer = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
      setSeconds(remaining);
      if (remaining === 0) window.clearInterval(timer);
    }, 250);
    return () => window.clearInterval(timer);
  }, [resendAt]);

  async function perform(action: 'send' | 'submit' | 'oidc', run: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(action);
    setError('');
    try { await run(controller.signal); }
    catch (reason) { if (!controller.signal.aborted) setError(errorMessage(reason)); }
    finally {
      if (!controller.signal.aborted) setBusy(undefined);
      active.current = undefined;
    }
  }

  function sendCode() {
    if (!phonePath || !smsEnabled || resendAt > Date.now()) return;
    void perform('send', async (signal) => {
      const normalized = normalizePhone(phone);
      const captcha = remote?.captcha;
      const sendSms = async (captchaVerifyParam?: string) => {
        const result = await createSyncClient({ serverUrl: url }).sendPhoneCode(
          phonePath,
          captchaVerifyParam ? { phone: normalized, captcha_verify_param: captchaVerifyParam } : { phone: normalized },
        );
        if (result?.ok === false) throw new Error('验证码发送失败，请重试');
        if (!signal.aborted) {
          setSeconds(60);
          setResendAt(Date.now() + 60_000);
        }
      };
      if (captcha?.enabled) {
        const mount = captchaMount.current;
        if (!mount) return;
        await runAliyunCaptcha(captcha, mount, signal, async (captchaVerifyParam) => {
          try {
            await sendSms(captchaVerifyParam);
            setError('');
            return { captchaResult: true, bizResult: true };
          } catch (reason) {
            const rejected = reason instanceof SyncHttpError &&
              (reason.status === 400 || (reason.status === 403 && /captcha|人机|滑块/i.test(reason.detail ?? '')));
            setError(errorMessage(reason));
            return rejected ? { captchaResult: false, bizResult: false } : { captchaResult: true, bizResult: false };
          }
        });
        return;
      }
      if (signal.aborted) return;
      await sendSms();
    });
  }

  function beginOidc() {
    void perform('oidc', async (signal) => {
      const { authorizeUrl } = await startOidcAuthorize(url, resolveOidcRedirectUri(runtimeAdapter.platform), signal);
      if (signal.aborted) return;
      if (runtimeAdapter.platform === 'tauri') window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
      else window.location.assign(authorizeUrl);
    });
  }

  function finishOidc(callback: URL) {
    void perform('oidc', async (signal) => {
      const { serverUrl, payload } = consumeOidcRedirect(callback, runtimeAdapter.platform);
      setServerUrl(serverUrl);
      const result = await completeOidcCallback(serverUrl, payload, signal);
      await acceptSession(serverUrl, result, signal);
    });
  }

  async function acceptSession(serverUrl: string, result: AuthSession, signal: AbortSignal) {
    const token = (result.token ?? result.authToken ?? result.accessToken ?? result.access_token)?.trim();
    if (!token) throw new Error('服务器未返回访问令牌');
    if (signal.aborted) return;
    const { accountId, username: accountName } = await createSyncClient({ serverUrl, authToken: token }).getMe();
    if (typeof accountId !== 'string' || !accountId.trim()) throw new Error('服务器未返回有效账号');
    await assertWorkspaceSyncAccount({ serverUrl, authToken: token, accountId });
    if (signal.aborted) return;
    const profile = parseSuiteProfile(result.profile ?? result.user ?? result);
    useInkStore.getState().setWorkspaceSettings({ syncEnabled: true, serverUrl, authToken: token, accountId });
    setActiveSuiteProfile({ ...profile, accountId, name: profile?.name || result.username || accountName }, token);
    void refreshActiveSuiteProfile(suiteConfig, token);
    onSuccess();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void perform('submit', async (signal) => {
      const serverUrl = normalizeSyncUrl(url);
      const client = createSyncClient({ serverUrl });
      const device = { device_name: 'InkOS Web', platform: 'web' };
      let result: AuthSession;
      if (visibleTab === 'sms' && phonePath && smsEnabled) {
        result = await client.verifyPhoneCode(phonePath, { phone: normalizePhone(phone), code: code.trim(), ...device });
      } else if (visibleTab === 'credentials' && visibleCredential === 'token' && phonePath && tokenEnabled) {
        result = await client.tokenLogin(phonePath, { token: pat.trim() });
      } else if (visibleTab === 'credentials' && passwordEnabled) {
        if (fallbackLogin && phonePath) result = await client.fallbackPasswordLogin(phonePath, { phone: normalizePhone(username), password, ...device });
        else if (registering && canRegister) result = await client.registerPassword(username.trim(), password);
        else result = await client.loginPassword(username.trim(), password);
      } else return;

      await acceptSession(serverUrl, result, signal);
    });
  }

  function chooseTab(next: 'sms' | 'credentials') {
    setTab(next);
    setError('');
  }

  const close = () => { active.current?.abort(); onClose(); };
  const canSubmit = visibleTab === 'sms' ? smsEnabled && phone.trim() && code.trim()
    : visibleCredential === 'token' ? tokenEnabled && pat.trim() : passwordEnabled && username.trim() && password;

  return <Dialog title="登录云端" onClose={close} className="ink-compact-dialog ink-cloud-auth-dialog">
    <form onSubmit={submit}>
      <div className="ink-cloud-auth-fields">
        <div className="apple-inset-card ink-cloud-auth-card">
          <label className="ink-cloud-auth-field">
            <span className="apple-row-title">同步服务器</span>
            <input className="ink-glass-input" type="text" inputMode="url" placeholder="/" autoComplete="off" value={serverUrl} disabled={Boolean(busy)}
              onChange={(event) => {
                if ((event.currentTarget.value.trim() || '/') !== url) setOidcServer(undefined);
                setServerUrl(event.currentTarget.value);
                setError('');
              }} />
          </label>
        </div>
        {oidcServer === url && <LiquidPillButton variant="subtle" bucket="lg-refract-pill-sm" onClick={beginOidc} disabled={Boolean(busy)}>
          {busy === 'oidc' ? <LoaderCircle size={15} aria-hidden="true" className="animate-spin" /> : <KeyRound size={15} aria-hidden="true" />}
          使用统一身份登录 (OIDC)
        </LiquidPillButton>}
        {smsMode && showCredentials && <LiquidSegmented<'sms' | 'credentials'> stretch compact ariaLabel="登录方式" value={visibleTab} onChange={chooseTab}
          options={[
            { value: 'sms', label: '短信验证码', disabled: Boolean(busy || smsUnavailable) },
            { value: 'credentials', label: '账号密码', disabled: Boolean(busy) },
          ]} />}
        {configError && <div className="ink-cloud-auth-message" role="status">
          <span>{configError}</span>
          <LiquidPillButton variant="subtle" size="sm" bucket="lg-refract-pill-sm" onClick={() => setRetry((value) => value + 1)}>重试</LiquidPillButton>
        </div>}
        <div className="apple-inset-card ink-cloud-auth-card">
          {visibleTab === 'sms' && <>
            <label className="ink-cloud-auth-field">
              <span className="apple-row-title">手机号</span>
              <input className="ink-glass-input" type="tel" autoComplete="tel" value={phone} disabled={Boolean(busy)} onChange={(event) => setPhone(event.currentTarget.value)} />
            </label>
            <div className="ink-cloud-auth-code">
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">短信验证码</span>
                <input className="ink-glass-input" inputMode="numeric" autoComplete="one-time-code" value={code} disabled={Boolean(busy)} onChange={(event) => setCode(event.currentTarget.value)} />
              </label>
              <LiquidPillButton variant="subtle" bucket="lg-refract-pill-sm" disabled={!smsEnabled || !phone.trim() || seconds > 0 || Boolean(busy)} onClick={sendCode}>
                {seconds > 0 ? `${seconds} 秒后重发` : busy === 'send' ? '正在请求…' : '获取验证码'}
              </LiquidPillButton>
            </div>
            {phonePath && !remote && !configError && <div className="ink-cloud-auth-message" role="status">正在加载登录方式…</div>}
            {smsUnavailable && <div className="ink-cloud-auth-message" role="status">服务器尚未启用短信登录</div>}
          </>}
          {visibleTab === 'credentials' && <>
            {passwordEnabled && tokenEnabled && <LiquidSegmented<'password' | 'token'> stretch compact ariaLabel="账号凭据" value={visibleCredential}
              onChange={(value) => { setCredential(value); setRegistering(false); setError(''); }}
              options={[
                { value: 'password', label: '密码登录', disabled: Boolean(busy) },
                { value: 'token', label: '访问令牌', disabled: Boolean(busy) },
              ]} />}
            {visibleCredential === 'token' ? <label className="ink-cloud-auth-field">
              <span className="apple-row-title">个人访问令牌</span>
              <input className="ink-glass-input" type="password" autoComplete="off" value={pat} disabled={Boolean(busy)} onChange={(event) => setPat(event.currentTarget.value)} />
            </label> : passwordEnabled ? <>
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">{mode === 'phone-sms' ? '手机号' : fallbackEnabled && !registering ? '用户名或手机号' : '用户名'}</span>
                <input className="ink-glass-input" type={mode === 'phone-sms' ? 'tel' : 'text'} autoComplete="username" value={username} disabled={Boolean(busy)}
                  onChange={(event) => setUsername(event.currentTarget.value)} />
              </label>
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">密码</span>
                <input className="ink-glass-input" type="password" autoComplete={registering ? 'new-password' : 'current-password'} value={password} disabled={Boolean(busy)}
                  onChange={(event) => setPassword(event.currentTarget.value)} />
              </label>
              {canRegister && <LiquidPillButton variant="subtle" size="sm" bucket="lg-refract-pill-sm" className="ink-cloud-auth-register" disabled={Boolean(busy)}
                onClick={() => { setRegistering(!registering); setError(''); }}>{registering ? '已有账号，返回登录' : '注册账号'}</LiquidPillButton>}
            </> : <div className="ink-cloud-auth-message" role="status">当前服务器无可用的登录方式</div>}
          </>}
        </div>
        {error && <div role="alert" className="ink-cloud-auth-message">{error}</div>}
        <div className="ink-cloud-auth-actions">
          <LiquidPillButton variant="subtle" bucket="lg-refract-pill-sm" onClick={close}>取消</LiquidPillButton>
          <LiquidPillButton variant="prominent" bucket="lg-refract-pill-sm" type="submit" disabled={!canSubmit || Boolean(busy)}>
            {busy === 'submit' ? <LoaderCircle size={15} strokeWidth={1.5} aria-hidden="true" className="animate-spin" /> : <LogIn size={15} strokeWidth={1.5} aria-hidden="true" />}
            {registering && visibleTab === 'credentials' && visibleCredential === 'password' ? '注册' : '登录'}
          </LiquidPillButton>
        </div>
      </div>
      <div id={captchaId} ref={captchaMount} />
      <button id={`${captchaId}-trigger`} type="button" hidden tabIndex={-1} aria-hidden="true" />
    </form>
  </Dialog>;
}
