import { KeyRound, LoaderCircle, LogIn } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { completeOidcCallback, consumeOidcRedirect, fetchOidcConfig, oidcCallbackPath, resolveOidcRedirectUri, startOidcAuthorize } from '../auth/oidcClient';
import { AliyunCaptchaSdkError, useAliyunCaptcha, type AliyunCaptchaConfig } from '../auth/useAliyunCaptcha';
import { suiteConfig } from '../config/suiteConfig';
import { healTauriServerUrl } from '../config/tauriOrigin';
import { runtimeAdapter } from '../runtime/adapter';
import { openExternalUrl } from '../runtime/externalUrl';
import { useInkStore } from '../store/useInkStore';
import {
  applyVerifiedAccount, fallbackLifeosIdConfig, fetchInkAuthCaptchaConfig, fetchLifeosIdConfig, fetchLifeosMe, loginLifeosId, refreshActiveSuiteProfile,
  registerLifeosId, sendLifeosSmsCode, validateInviteCode, type LifeosIdConfig,
} from '../sync/ssoClient';
import { createSyncClient, normalizeSyncUrl, SyncHttpError, type AuthSession, type PhoneAuthConfig, type StandaloneAuthConfig } from '../sync/syncClient';
import { formatCanvasError } from '../sync/formatCanvasError';
import { assertWorkspaceSyncAccount } from '../sync/workspaceSync';
import { ensurePreCloudMergeSafetySnapshot } from '../sync/localSafetySnapshot';
import { applyCanonicalOriginMigration, isHostedCloudMode } from '../sync/canonicalOrigin';
import { classifyNetworkError, formatNetworkError, parseApiJsonResponse, validateIdConfigResponse } from '../sync/networkGuard';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { BrandMark } from './BrandMark';
import { Dialog } from './Dialog';
import './cloudAuthModal.css';
import '@folven/auth/aliyun-shield.css';

const dialString = (value: string) => value.trim().replace(/[\s()-]/g, '');
const mainlandPhone = /^1\d{10}$/;

function normalizePhone(value: string): string {
  const phone = dialString(value);
  if (mainlandPhone.test(phone)) return `+86${phone}`;
  if (/^\+[1-9]\d{1,14}$/.test(phone)) return phone;
  throw new Error('请输入有效的手机号或带国际区号的号码');
}

function lifeosLink(value: unknown, fallback: string, serverUrl: string): string {
  const candidate = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  if (candidate.startsWith('//') || candidate.includes('\\')) return fallback;
  try {
    const url = new URL(candidate, normalizeSyncUrl(serverUrl));
    const base = new URL(normalizeSyncUrl(serverUrl));
    if (!url.username && !url.password && (url.protocol === 'https:' || (url.origin === base.origin && url.protocol === base.protocol))) return url.href;
  } catch { /* Ignore malformed links from the ID service. */ }
  return fallback;
}

function errorMessage(error: unknown): string {
  if (classifyNetworkError(error)) return formatNetworkError(error);
  return formatCanvasError(error, '请求失败，请重试');
}

function captchaRequired(reason: unknown): boolean {
  return reason instanceof SyncHttpError && (reason.status === 400 || reason.status === 403)
    && /captcha|人机|滑块/i.test(`${reason.code ?? ''} ${reason.detail ?? ''} ${reason.message}`);
}

const requiresInvite = (config: LifeosIdConfig) => ['invite', 'invite-only', 'invite_only', 'invite-required', 'invite_required']
  .includes(config.signup_mode.trim().toLowerCase());

const defaultInviteApplyUrl = 'https://lcnixm01o0ez.feishu.cn/share/base/shrcn5lSmYj5lI6uV4ov9tAeMop';

function inviteApplyUrl(value: unknown, serverUrl: string, officialServerUrl?: string): string | undefined {
  const configured = typeof value === 'string' && value.trim() ? value.trim() : undefined;
  if (!configured) {
    try {
      if (officialServerUrl && new URL(normalizeSyncUrl(serverUrl)).origin === new URL(normalizeSyncUrl(officialServerUrl)).origin) {
        return defaultInviteApplyUrl;
      }
    } catch { /* A missing server URL cannot select the official application page. */ }
    return undefined;
  }
  if (!/^https:\/\//i.test(configured) || /[\u0000-\u0020\u007f]/.test(configured)) return undefined;
  try {
    const parsed = new URL(configured);
    return parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password ? parsed.href : undefined;
  } catch { return undefined; }
}

export function CloudAuthModal({ onClose, onSuccess, serverUrl: suppliedServerUrl }: { onClose(): void; onSuccess(): void; serverUrl?: string }) {
  const cloud = suiteConfig.cloud?.enabled ? suiteConfig.cloud : undefined;
  const configuredMode = cloud?.authMode ?? 'password';
  const phonePath = cloud?.phoneAuthBasePath?.trim();
  const smsMode = Boolean(configuredMode !== 'password' && phonePath);
  const settings = useInkStore((state) => state.workspaceSettings);
  const defaultServerUrl = suiteConfig.cloud?.defaultServerUrl;
  const cachedServerUrl = (() => {
    try { return typeof window !== 'undefined' ? window.localStorage.getItem('inkos-last-server-url')?.trim() : undefined; }
    catch { return undefined; }
  })();
  const url: string = suppliedServerUrl?.trim() || import.meta.env.VITE_SYNC_SERVER_URL?.trim() || (runtimeAdapter.platform === 'tauri'
    ? healTauriServerUrl(settings.serverUrl, defaultServerUrl) || cachedServerUrl || defaultServerUrl || ''
    : settings.serverUrl.trim() || cachedServerUrl || defaultServerUrl?.trim() || globalThis.location?.origin || '/');
  const [tab, setTab] = useState<'login' | 'register'>('login');
  const [loginMode, setLoginMode] = useState<'phone-sms' | 'phone-password' | 'email-password'>('phone-sms');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [code, setCode] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [pat, setPat] = useState('');
  const [showTokenLogin, setShowTokenLogin] = useState(false);
  const [busy, setBusy] = useState<'send' | 'submit' | 'oidc'>();
  const [oidcServer, setOidcServer] = useState<string>();
  const [error, setError] = useState('');
  const [sendNotice, setSendNotice] = useState('');
  const [resendAt, setResendAt] = useState(0);
  const [phoneConfig, setPhoneConfig] = useState<{ url: string; value?: PhoneAuthConfig; error?: string }>();
  const [retryingPhoneConfig, setRetryingPhoneConfig] = useState(false);
  const [lifeosConfigState, setLifeosConfigState] = useState<{ url: string; value: LifeosIdConfig }>();
  const [standaloneConfigState, setStandaloneConfigState] = useState<{ url: string; value?: StandaloneAuthConfig; checked: boolean }>();
  const [idConfigProbe, setIdConfigProbe] = useState<{ url: string; available: boolean; missing: boolean }>();
  const [identifier, setIdentifier] = useState('');
  const active = useRef<AbortController | undefined>(undefined);
  const lifeosRequest = useRef<{ url: string; controller: AbortController; promise: Promise<LifeosIdConfig> }>(undefined);
  const phoneRequest = useRef<{ url: string; path: string; promise: Promise<PhoneAuthConfig> }>(undefined);
  const captcha = useAliyunCaptcha();
  const lifeosConfig = lifeosConfigState?.url === url ? lifeosConfigState.value : fallbackLifeosIdConfig;
  const standaloneConfig = standaloneConfigState?.url === url ? standaloneConfigState.value : undefined;
  const standaloneMode = standaloneConfigState?.url === url && standaloneConfigState.checked && idConfigProbe?.url === url && !idConfigProbe.available &&
    (settings.syncMode === 'self-hosted' || (idConfigProbe.missing && standaloneConfig?.auth_mode === 'password'));
  const standaloneRegistrationEnabled = standaloneConfig?.needs_setup === true || standaloneConfig?.signup_mode !== 'closed';
  const resetPasswordUrl = lifeosLink(lifeosConfig.reset_password_url, '/reset-password', url);
  const accountManagerUrl = lifeosLink(lifeosConfig.account_url, '/account', url);
  const remote = phoneConfig?.url === url ? phoneConfig.value : undefined;
  const configError = phoneConfig?.url === url ? phoneConfig.error : undefined;
  const fallbackEnabled = Boolean(phonePath && (remote?.fallbackPasswordEnabled ?? cloud?.fallbackPasswordEnabled));
  const tokenEnabled = Boolean(phonePath && (cloud?.tokenLoginEnabled || remote?.patEnabled));
  const signupMode = lifeosConfig.signup_mode.trim().toLowerCase();
  const inviteRequired = requiresInvite(lifeosConfig);
  const inviteApplicationUrl = inviteApplyUrl(lifeosConfig.apply_url, url, defaultServerUrl);
  const registrationEnabled = standaloneMode ? standaloneRegistrationEnabled : !['disabled', 'closed', 'off', 'none'].includes(signupMode);

  useEffect(() => () => active.current?.abort(), []);
  const loadLifeosConfig = useCallback((refresh = false) => {
    if (!url.trim()) return Promise.reject(new Error('请先在设置中配置同步服务器地址'));
    if (!refresh && lifeosRequest.current?.url === url) return lifeosRequest.current.promise;
    lifeosRequest.current?.controller.abort();
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => fetchLifeosIdConfig(url, controller.signal)).then((config) => {
      controller.signal.throwIfAborted();
      setLifeosConfigState({ url, value: config });
      return config;
    }).catch((reason: unknown) => {
      if (lifeosRequest.current?.controller === controller) lifeosRequest.current = undefined;
      throw reason;
    });
    lifeosRequest.current = { url, controller, promise };
    return promise;
  }, [url]);

  useEffect(() => {
    if (url.trim()) void loadLifeosConfig().catch(() => undefined);
    return () => {
      if (lifeosRequest.current?.url !== url) return;
      lifeosRequest.current.controller.abort();
      lifeosRequest.current = undefined;
    };
  }, [loadLifeosConfig, url]);

  useEffect(() => {
    if (!url.trim()) return;
    let disposed = false;
    const controller = new AbortController();
    const probeUrl = `${normalizeSyncUrl(url)}/api/id/config`;
    void fetch(probeUrl, { credentials: 'omit', cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          if (!disposed) setIdConfigProbe({ url, available: false, missing: response.status === 404 });
          return;
        }
        try {
          validateIdConfigResponse(await parseApiJsonResponse<unknown>(response.clone(), probeUrl));
          if (!disposed) setIdConfigProbe({ url, available: true, missing: false });
        } catch {
          if (!disposed) setIdConfigProbe({ url, available: false, missing: false });
        }
      })
      .catch(() => { if (!disposed) setIdConfigProbe({ url, available: false, missing: false }); });
    return () => { disposed = true; controller.abort(); };
  }, [url]);

  useEffect(() => {
    if (!url.trim()) return;
    let disposed = false;
    const client = createSyncClient({ serverUrl: url });
    void client.getAuthConfig().then((value) => {
      if (value.canonical_origin && isHostedCloudMode(settings, suiteConfig.cloud?.defaultServerUrl)) {
        applyCanonicalOriginMigration(value.canonical_origin, { syncMode: settings.syncMode, currentServerUrl: url, officialServerUrl: suiteConfig.cloud?.defaultServerUrl });
      }
      if (!disposed) setStandaloneConfigState({ url, value, checked: true });
    }).catch(() => {
      if (!disposed) setStandaloneConfigState({ url, checked: true });
    });
    return () => { disposed = true; };
  }, [settings, url]);

  useEffect(() => {
    if (!url.trim()) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchOidcConfig(url, controller.signal).then((config) => {
        if (config.canonical_origin && isHostedCloudMode(settings, suiteConfig.cloud?.defaultServerUrl)) {
          applyCanonicalOriginMigration(config.canonical_origin, { syncMode: settings.syncMode, currentServerUrl: url, officialServerUrl: suiteConfig.cloud?.defaultServerUrl });
        }
        if (!controller.signal.aborted) setOidcServer(config.enabled === true ? url : undefined);
      }).catch(() => {
        if (!controller.signal.aborted) setOidcServer(undefined);
      });
    }, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [settings, url]);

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

  const loadPhoneConfig = useCallback((refresh = false) => {
    if (!phonePath || !url.trim()) return Promise.reject(new Error('短信登录暂不可用'));
    if (!refresh && phoneRequest.current?.url === url && phoneRequest.current.path === phonePath) return phoneRequest.current.promise;
    const promise = Promise.resolve().then(() => createSyncClient({ serverUrl: url }).getPhoneAuthConfig(phonePath)).then((value) => {
      if (phoneRequest.current?.promise === promise) setPhoneConfig({ url, value });
      return value;
    }).catch((reason: unknown) => {
      if (phoneRequest.current?.promise === promise) {
        phoneRequest.current = undefined;
        setPhoneConfig({ url, error: errorMessage(reason) });
      }
      throw reason;
    });
    phoneRequest.current = { url, path: phonePath, promise };
    return promise;
  }, [phonePath, url]);

  useEffect(() => {
    if (phonePath && url.trim()) void loadPhoneConfig().catch(() => undefined);
    return () => { phoneRequest.current = undefined; };
  }, [loadPhoneConfig, phonePath, url]);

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
    setSendNotice('');
    try { await run(controller.signal); }
    catch (reason) {
      if (!controller.signal.aborted) {
        const showMessage = action === 'send' && !(reason instanceof AliyunCaptchaSdkError) ? setSendNotice : setError;
        showMessage(errorMessage(reason));
      }
    }
    finally {
      if (!controller.signal.aborted) setBusy(undefined);
      active.current = undefined;
    }
  }

  async function sendWithCaptcha(
    config: AliyunCaptchaConfig, refreshConfig: () => Promise<AliyunCaptchaConfig>,
    sendSms: (captchaVerifyParam?: string) => Promise<void>, signal: AbortSignal,
  ): Promise<boolean> {
    signal.throwIfAborted();
    if (!config.captcha_enabled) {
      try { await sendSms(); return true; }
      catch (reason) {
        if (!captchaRequired(reason)) throw reason;
        config = await refreshConfig();
        signal.throwIfAborted();
        if (!config.captcha_enabled) throw new Error('暂时无法获取人机验证配置，请稍后重试');
      }
    }
    return captcha.open(config, signal, async (param) => {
      setError('');
      try { await sendSms(param); return true; }
      catch (reason) { if (captchaRequired(reason)) return false; throw reason; }
    }, () => setError('人机验证未通过，请重试'));
  }

  async function sendFallbackCode(normalizedPhone: string, signal: AbortSignal) {
    if (!phonePath) throw new Error('短信登录暂不可用');
    const resolveCaptcha = async (refresh = false): Promise<AliyunCaptchaConfig> => {
      const { smsEnabled, captcha } = await loadPhoneConfig(refresh);
      if (!smsEnabled) throw new Error('短信登录暂不可用');
      if (captcha?.enabled) return {
        captcha_enabled: true, captcha_prefix: captcha.prefix, captcha_region: captcha.region,
        captcha_scene_id: captcha.sceneId || captcha.SceneId || (typeof captcha.scene_id === 'string' ? captcha.scene_id : undefined),
      };
      if (!refresh && captcha?.enabled === false) return { captcha_enabled: false };
      return fetchInkAuthCaptchaConfig(url, signal);
    };
    const sendSms = async (captchaVerifyParam?: string) => {
      const result = await createSyncClient({ serverUrl: url }).sendPhoneCode(
        phonePath,
        captchaVerifyParam ? { phone: normalizedPhone, captcha_verify_param: captchaVerifyParam } : { phone: normalizedPhone },
      );
      if (result?.ok === false) throw new Error('验证码发送失败，请重试');
    };
    return sendWithCaptcha(await resolveCaptcha(), () => resolveCaptcha(true), sendSms, signal);
  }

  function sendCode() {
    if (resendAt > Date.now() || !phone.trim()) return;
    void perform('send', async (signal) => {
      const normalized = normalizePhone(phone);
      const purpose = tab === 'register' ? 'register' : 'login';
      const config = await loadLifeosConfig();
      signal.throwIfAborted();
      if (purpose === 'register' && requiresInvite(config)) {
        if (!inviteCode.trim()) throw new Error('请输入邀请码');
        const result = await validateInviteCode(url, inviteCode, signal);
        if (result.valid !== true) throw new Error(result.message || '邀请码无效或已过期');
      }
      const sendSms = async (captchaVerifyParam?: string) => {
        const result = await sendLifeosSmsCode(url, {
          phone: normalized, purpose,
          ...(purpose === 'register' && inviteCode.trim() ? { invite_code: inviteCode.trim() } : {}),
          ...(captchaVerifyParam && { captcha_verify_param: captchaVerifyParam }),
        }, signal);
        if (result?.ok === false) throw new Error(result.message || '验证码发送失败，请重试');
      };
      let sent: boolean;
      try {
        sent = await sendWithCaptcha(config, async () => {
          const updated = await loadLifeosConfig(true);
          return updated.captcha_enabled ? updated : fetchInkAuthCaptchaConfig(url, signal);
        }, sendSms, signal);
      } catch (reason) {
        if (!(purpose === 'login' && phonePath && smsMode && reason instanceof SyncHttpError && reason.status === 404)) throw reason;
        sent = await sendFallbackCode(normalized, signal);
      }
      if (sent && !signal.aborted) {
        setSeconds(60);
        setResendAt(Date.now() + 60_000);
      }
    });
  }

  function beginOidc() {
    void perform('oidc', async (signal) => {
      const { authorizeUrl } = await startOidcAuthorize(url, resolveOidcRedirectUri(runtimeAdapter.platform), signal);
      if (signal.aborted) return;
      if (runtimeAdapter.platform === 'tauri') {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          signal.throwIfAborted();
          await invoke('open_external_url', { url: authorizeUrl });
        } catch (reason) {
          signal.throwIfAborted();
          const native = window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } };
          if (typeof native.__TAURI_INTERNALS__?.invoke === 'function' &&
              !/command .*not found|unknown command/i.test(String(reason))) throw reason;
          const externalUrl = new URL(authorizeUrl);
          if (externalUrl.protocol !== 'https:' || externalUrl.username || externalUrl.password) {
            throw new Error('统一身份认证地址须为 HTTPS URL');
          }
          window.open(externalUrl.href, '_blank', 'noopener,noreferrer');
        }
      } else window.location.assign(authorizeUrl);
    });
  }

  function finishOidc(callback: URL) {
    void perform('oidc', async (signal) => {
      const { serverUrl, payload } = consumeOidcRedirect(callback, runtimeAdapter.platform);
      const result = await completeOidcCallback(serverUrl, payload, signal);
      await acceptSession(serverUrl, result, signal);
    });
  }

  async function acceptSession(serverUrl: string, result: AuthSession, signal: AbortSignal, lifeosId = false, sessionMode?: 'cloud' | 'self-hosted') {
    const token = (result.token ?? result.authToken ?? result.accessToken ?? result.access_token)?.trim();
    if (!token) throw new Error('服务器未返回访问令牌');
    if (signal.aborted) return;
    let account: { accountId?: string; account_id?: string; id?: string; username?: string; [key: string]: unknown };
    if (lifeosId && typeof fetchLifeosMe === 'function') {
      try { account = await fetchLifeosMe(serverUrl, token, signal); }
      catch (reason) {
        if (!(reason instanceof SyncHttpError && reason.status === 404)) throw reason;
        account = await createSyncClient({ serverUrl, authToken: token, trustedServerUrl: serverUrl }).getMe();
      }
    } else {
      account = await createSyncClient({ serverUrl, authToken: token, trustedServerUrl: serverUrl }).getMe();
    }
    const accountId = account.accountId ?? account.account_id ?? account.id;
    if (typeof accountId !== 'string' || !accountId.trim()) throw new Error('服务器未返回有效账号');
    await assertWorkspaceSyncAccount({ serverUrl, authToken: token, accountId });
    if (signal.aborted) return;
    await ensurePreCloudMergeSafetySnapshot({ serverUrl, authToken: token, accountId });
    if (signal.aborted) return;
    const refreshToken = (
      (result as { refresh_token?: string; refreshToken?: string }).refresh_token
      ?? (result as { refreshToken?: string }).refreshToken
    )?.trim();
    useInkStore.getState().setWorkspaceSettings({
      syncEnabled: true, serverUrl, authToken: token, accountId,
      ...(refreshToken ? { refreshToken } : { refreshToken: undefined }),
      syncMode: sessionMode ?? (settings.syncMode === 'self-hosted' ? 'self-hosted' : 'cloud'),
    });
    try { window.localStorage.setItem('inkos-last-server-url', serverUrl); } catch { /* Optional cache */ }
    applyVerifiedAccount({ ...account, accountId }, token, result);
    void refreshActiveSuiteProfile(suiteConfig, token);
    onSuccess();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void perform('submit', async (signal) => {
      if (!url.trim()) throw new Error('请先在设置中配置同步服务器地址');
      const serverUrl = normalizeSyncUrl(url);
      const client = createSyncClient({ serverUrl });
      const device = { device_name: 'Folven Canvas Web', platform: 'web' };
      let result: AuthSession;
      if (standaloneMode) {
        if (tab === 'register') {
          if (!standaloneRegistrationEnabled) throw new Error('当前服务器已关闭公开注册，请联系管理员。');
          if (password.length < 8) throw new Error('密码至少需要 8 位');
          if (password !== passwordConfirm) throw new Error('两次输入的密码不一致');
          result = await client.registerPassword(identifier.trim(), password);
        } else {
          result = await client.loginPassword(identifier.trim(), password);
        }
        await acceptSession(serverUrl, result, signal, false, 'self-hosted');
        return;
      }
      if (tab === 'register') {
        if (!registrationEnabled) throw new Error('当前暂不开放注册');
        if (inviteRequired && !inviteCode.trim()) throw new Error('请输入邀请码');
        if (!termsAccepted) throw new Error('请先同意服务条款和隐私政策');
        if (password !== passwordConfirm) throw new Error('两次输入的密码不一致');
        const payload = {
          phone: normalizePhone(phone), sms_code: code.trim(),
          ...(inviteCode.trim() ? { invite_code: inviteCode.trim() } : {}),
          password, ...(displayName.trim() ? { display_name: displayName.trim() } : {}),
          ...(email.trim() ? { email: email.trim() } : {}), terms_accepted: true as const,
          terms_version: lifeosConfig.terms_version, privacy_version: lifeosConfig.privacy_version,
        };
        result = await registerLifeosId(serverUrl, payload, signal);
        await acceptSession(serverUrl, result, signal, true);
        return;
      }
      if (showTokenLogin) {
        if (!phonePath || !tokenEnabled) throw new Error('访问令牌登录暂不可用');
        result = await client.tokenLogin(phonePath, { token: pat.trim() });
        await acceptSession(serverUrl, result, signal);
        return;
      }
      if (loginMode === 'phone-sms') {
        const normalized = normalizePhone(phone);
        try { result = await loginLifeosId(serverUrl, { phone: normalized, sms_code: code.trim() }, signal); }
        catch (reason) {
          if (!(reason instanceof SyncHttpError && reason.status === 404 && phonePath && smsMode)) throw reason;
          if (!(await loadPhoneConfig()).smsEnabled) throw reason;
          result = await client.verifyPhoneCode(phonePath, { phone: normalized, code: code.trim(), ...device });
        }
      } else if (loginMode === 'phone-password') {
        const normalized = normalizePhone(phone);
        try { result = await loginLifeosId(serverUrl, { phone: normalized, password }, signal); }
        catch (reason) {
          if (!(reason instanceof SyncHttpError && reason.status === 404)) throw reason;
          result = fallbackEnabled && phonePath
            ? await client.fallbackPasswordLogin(phonePath, { phone: normalized, password, ...device })
            : await client.loginPassword(normalized, password);
        }
      } else {
        const normalizedEmail = email.trim();
        try { result = await loginLifeosId(serverUrl, { email: normalizedEmail, password }, signal); }
        catch (reason) {
          if (!(reason instanceof SyncHttpError && reason.status === 404)) throw reason;
          result = await client.loginPassword(normalizedEmail, password);
        }
      }
      await acceptSession(serverUrl, result, signal, true);
    });
  }

  function chooseTab(next: 'login' | 'register') {
    setTab(next);
    setShowTokenLogin(false);
    setError('');
    setSendNotice('');
  }

  const close = () => { active.current?.abort(); onClose(); };
  const canSubmit = standaloneMode ? Boolean(identifier.trim() && password && (tab === 'login' || (registrationEnabled && passwordConfirm && password.length >= 8 && password === passwordConfirm)))
    : showTokenLogin ? tokenEnabled && pat.trim()
    : tab === 'register' ? registrationEnabled && phone.trim() && code.trim() && password && passwordConfirm && termsAccepted && (!inviteRequired || inviteCode.trim())
      : loginMode === 'phone-sms' ? phone.trim() && code.trim()
        : loginMode === 'phone-password' ? phone.trim() && password
          : email.trim() && password;

  const dialogTitle = standaloneMode ? (tab === 'register' ? '注册服务器账号' : '登录服务器账号')
    : settings.syncMode === 'self-hosted' ? '服务器账号' : '织野账号 · Folven ID';
  return <Dialog title={dialogTitle} onClose={close} className="ink-compact-dialog ink-cloud-auth-dialog">
    <form onSubmit={submit}>
      <div className="ink-cloud-auth-fields">
        {!standaloneMode && <div className="ink-cloud-auth-emblem"><BrandMark variant="folven" size={48} /></div>}
        {oidcServer === url && <LiquidPillButton variant="subtle" bucket="lg-refract-pill-sm" onClick={beginOidc} disabled={Boolean(busy)}>
          {busy === 'oidc' ? <LoaderCircle size={15} aria-hidden="true" className="animate-spin" /> : <KeyRound size={15} aria-hidden="true" />}
          使用统一身份登录 (OIDC)
        </LiquidPillButton>}
        <LiquidSegmented<'login' | 'register'> stretch compact className="ink-cloud-auth-tabs" ariaLabel="账号操作" value={tab} onChange={chooseTab}
          options={[
            { value: 'login', label: '登录', disabled: Boolean(busy) },
            { value: 'register', label: '注册', disabled: Boolean(busy || !registrationEnabled) },
          ]} />
        {configError && <div className="ink-cloud-auth-message" role="alert">
          <span>{configError}</span>
          <LiquidPillButton variant="subtle" size="sm" bucket="lg-refract-pill-sm" disabled={retryingPhoneConfig}
            onClick={() => {
              if (retryingPhoneConfig) return;
              setRetryingPhoneConfig(true);
              void loadPhoneConfig(true)
                .catch((reason: unknown) => {
                  setPhoneConfig({ url, error: errorMessage(reason) });
                })
                .finally(() => setRetryingPhoneConfig(false));
            }}>
            {retryingPhoneConfig ? '重试中…' : '重试'}
          </LiquidPillButton>
        </div>}
        <div className="apple-inset-card ink-cloud-auth-card">
          {standaloneMode && <>
            {tab === 'register' && standaloneConfig?.needs_setup && <div className="ink-cloud-auth-message" role="status">首次初始化：请创建第一个账号。</div>}
            {!registrationEnabled && <div className="ink-cloud-auth-message" role="status">当前服务器已关闭公开注册，请联系管理员。</div>}
            <label className="ink-cloud-auth-field">
              <span className="apple-row-title">用户名或邮箱</span>
              <input className="ink-glass-input" type="text" autoComplete="username" value={identifier} disabled={Boolean(busy) || (tab === 'register' && !registrationEnabled)} onChange={(event) => setIdentifier(event.currentTarget.value)} />
            </label>
            <label className="ink-cloud-auth-field">
              <span className="apple-row-title">{tab === 'register' ? '密码（至少 8 位）' : '密码'}</span>
              <input className="ink-glass-input" type="password" autoComplete={tab === 'register' ? 'new-password' : 'current-password'} value={password} disabled={Boolean(busy) || (tab === 'register' && !registrationEnabled)} onChange={(event) => setPassword(event.currentTarget.value)} />
            </label>
            {tab === 'register' && <label className="ink-cloud-auth-field">
              <span className="apple-row-title">确认密码</span>
              <input className="ink-glass-input" type="password" autoComplete="new-password" value={passwordConfirm} disabled={Boolean(busy) || !registrationEnabled} onChange={(event) => setPasswordConfirm(event.currentTarget.value)} />
            </label>}
          </>}
          {!standaloneMode && <>
          {tab === 'login' && <>
            {!showTokenLogin && <LiquidSegmented<'phone-sms' | 'phone-password' | 'email-password'> stretch compact className="ink-cloud-auth-login-modes" ariaLabel="登录方式" value={loginMode}
              onChange={(value) => { setLoginMode(value); setError(''); setSendNotice(''); }}
              options={[
                { value: 'phone-sms', label: '手机短信', disabled: Boolean(busy) },
                { value: 'phone-password', label: '手机密码', disabled: Boolean(busy) },
                { value: 'email-password', label: '邮箱密码', disabled: Boolean(busy) },
              ]} />}
            {showTokenLogin ? <label className="ink-cloud-auth-field">
              <span className="apple-row-title">个人访问令牌</span>
              <input className="ink-glass-input" type="password" autoComplete="off" value={pat} disabled={Boolean(busy)} onChange={(event) => setPat(event.currentTarget.value)} />
            </label> : loginMode === 'phone-sms' ? <>
            <label className="ink-cloud-auth-field">
              <span className="apple-row-title">手机号</span>
              <input className="ink-glass-input" type="tel" autoComplete="tel" value={phone} disabled={Boolean(busy)} onChange={(event) => setPhone(event.currentTarget.value)} />
            </label>
            <div className="ink-cloud-auth-code">
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">短信验证码</span>
                <input className="ink-glass-input" inputMode="numeric" autoComplete="one-time-code" value={code} disabled={Boolean(busy)} onChange={(event) => setCode(event.currentTarget.value)} />
              </label>
              <LiquidPillButton variant="subtle" bucket="lg-refract-pill-sm" disabled={!phone.trim() || seconds > 0 || Boolean(busy)} onClick={sendCode}>
                {seconds > 0 ? `${seconds} 秒后重发` : busy === 'send' ? '正在请求…' : '获取验证码'}
              </LiquidPillButton>
            </div>
            </> : <>
              {loginMode === 'phone-password' ? <label className="ink-cloud-auth-field">
                <span className="apple-row-title">手机号</span>
                <input className="ink-glass-input" type="tel" autoComplete="tel" value={phone} disabled={Boolean(busy)} onChange={(event) => setPhone(event.currentTarget.value)} />
              </label> : <label className="ink-cloud-auth-field">
                <span className="apple-row-title">邮箱</span>
                <input className="ink-glass-input" type="email" autoComplete="username" value={email} disabled={Boolean(busy)} onChange={(event) => setEmail(event.currentTarget.value)} />
              </label>}
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">密码</span>
                <input className="ink-glass-input" type="password" autoComplete="current-password" value={password} disabled={Boolean(busy)}
                  onChange={(event) => setPassword(event.currentTarget.value)} />
              </label>
              <a className="ink-cloud-auth-link" href={resetPasswordUrl} target="_blank" rel="noreferrer">忘记密码？</a>
            </>}
            {!showTokenLogin && tokenEnabled && <button className="ink-cloud-auth-text-button" type="button" disabled={Boolean(busy)} onClick={() => { setShowTokenLogin(true); setError(''); }}>使用个人访问令牌</button>}
            {showTokenLogin && <button className="ink-cloud-auth-text-button" type="button" disabled={Boolean(busy)} onClick={() => { setShowTokenLogin(false); setError(''); }}>返回账号登录</button>}
          </>}
          {tab === 'register' && <>
            {registrationEnabled ? <>
              {inviteRequired && <label className="ink-cloud-auth-field">
                <span className="apple-row-title">邀请码</span>
                <input className="ink-glass-input" type="text" autoComplete="off" value={inviteCode} disabled={Boolean(busy)} onChange={(event) => setInviteCode(event.currentTarget.value)} />
                {inviteApplicationUrl && <button className="ink-cloud-auth-text-button ink-cloud-auth-apply-link" type="button" onClick={() => { void openExternalUrl(inviteApplicationUrl).catch(() => undefined); }}>没有邀请码？前往申请 ↗</button>}
              </label>}
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">手机号</span>
                <input className="ink-glass-input" type="tel" autoComplete="tel" value={phone} disabled={Boolean(busy)} onChange={(event) => setPhone(event.currentTarget.value)} />
              </label>
              <div className="ink-cloud-auth-code">
                <label className="ink-cloud-auth-field">
                  <span className="apple-row-title">短信验证码</span>
                  <input className="ink-glass-input" inputMode="numeric" autoComplete="one-time-code" value={code} disabled={Boolean(busy)} onChange={(event) => setCode(event.currentTarget.value)} />
                </label>
                <LiquidPillButton variant="subtle" bucket="lg-refract-pill-sm" disabled={!phone.trim() || (inviteRequired && !inviteCode.trim()) || seconds > 0 || Boolean(busy)} onClick={sendCode}>
                  {seconds > 0 ? `${seconds} 秒后重发` : busy === 'send' ? '正在请求…' : '获取验证码'}
                </LiquidPillButton>
              </div>
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">邮箱（可选）</span>
                <input className="ink-glass-input" type="email" autoComplete="email" value={email} disabled={Boolean(busy)} onChange={(event) => setEmail(event.currentTarget.value)} />
              </label>
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">显示名称（可选）</span>
                <input className="ink-glass-input" type="text" autoComplete="name" value={displayName} disabled={Boolean(busy)} onChange={(event) => setDisplayName(event.currentTarget.value)} />
              </label>
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">密码</span>
                <input className="ink-glass-input" type="password" autoComplete="new-password" value={password} disabled={Boolean(busy)} onChange={(event) => setPassword(event.currentTarget.value)} />
              </label>
              <label className="ink-cloud-auth-field">
                <span className="apple-row-title">确认密码</span>
                <input className="ink-glass-input" type="password" autoComplete="new-password" value={passwordConfirm} disabled={Boolean(busy)} onChange={(event) => setPasswordConfirm(event.currentTarget.value)} />
              </label>
              <label className="ink-cloud-auth-terms">
                <input type="checkbox" checked={termsAccepted} disabled={Boolean(busy)} onChange={(event) => setTermsAccepted(event.currentTarget.checked)} />
                <span>我已同意服务条款（{lifeosConfig.terms_version}）和隐私政策（{lifeosConfig.privacy_version}）</span>
              </label>
            </> : <div className="ink-cloud-auth-message" role="status">当前暂不开放注册</div>}
          </>}
          </>}
        </div>
        {error && <div role="alert" className="ink-cloud-auth-message">{error}</div>}
        {sendNotice && <div role="status" className="ink-cloud-auth-message">{sendNotice}</div>}
        <div className="ink-cloud-auth-actions">
          <LiquidPillButton variant="subtle" bucket="lg-refract-pill-sm" onClick={close}>取消</LiquidPillButton>
          <LiquidPillButton variant="prominent" bucket="lg-refract-pill-sm" type="submit" disabled={!canSubmit || Boolean(busy)}>
            {busy === 'submit' ? <LoaderCircle size={15} strokeWidth={1.5} aria-hidden="true" className="animate-spin" /> : <LogIn size={15} strokeWidth={1.5} aria-hidden="true" />}
            {tab === 'register' ? '注册账号' : '登录'}
          </LiquidPillButton>
        </div>
        {!standaloneMode && <a className="ink-cloud-auth-account-link" href={accountManagerUrl} target="_blank" rel="noreferrer">管理织野账号 · Folven ID <span aria-hidden="true">↗</span></a>}
      </div>
      <div {...captcha.mountProps} />
      <button id={captcha.triggerId} type="button" hidden tabIndex={-1} aria-hidden="true" />
    </form>
  </Dialog>;
}
