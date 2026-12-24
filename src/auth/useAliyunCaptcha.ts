import { useId, useRef } from 'react';

export interface AliyunCaptchaConfig {
  captcha_enabled: boolean;
  captcha_prefix?: string;
  captcha_scene_id?: string;
  captcha_region?: string;
}

type CaptchaResult = { captchaResult: boolean; bizResult: boolean };
type CaptchaInstance = { destroy?(): void; __isFailoverStub?: boolean };
type CaptchaWindow = Window & {
  AliyunCaptchaConfig?: { region: string; prefix: string };
  initAliyunCaptcha?: (options: Record<string, unknown>) => void | Promise<unknown>;
  destroyCaptcha?: () => void;
};

const sdkUrl = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
const maskId = 'aliyunCaptcha-mask';
const popupId = 'aliyunCaptcha-window-popup';
const failed = { captchaResult: false, bizResult: false };
let sdkLoading: Promise<void> | undefined;

export class AliyunCaptchaSdkError extends Error {
  constructor() { super('人机验证暂时无法加载，请重试'); }
}

function loadSdk(browser: CaptchaWindow): Promise<void> {
  if (typeof browser.initAliyunCaptcha === 'function') return Promise.resolve();
  sdkLoading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    const finish = () => {
      window.clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
    };
    const fail = () => {
      finish();
      script.remove();
      sdkLoading = undefined;
      reject(new AliyunCaptchaSdkError());
    };
    const timer = window.setTimeout(fail, 15_000);
    script.src = sdkUrl;
    script.async = true;
    script.onload = () => {
      if (typeof browser.initAliyunCaptcha !== 'function') { fail(); return; }
      finish();
      sdkLoading = undefined;
      resolve();
    };
    script.onerror = fail;
    document.head.append(script);
  });
  return sdkLoading;
}

function destroyInstance(instance?: CaptchaInstance) {
  try { instance?.destroy?.(); } catch { /* The SDK may have torn down the popup. */ }
}

function isDialogOpen(dialog: HTMLDialogElement): boolean {
  return Boolean(dialog.open || dialog.hasAttribute('open'));
}

function closeDialog(dialog: HTMLDialogElement) {
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

function showDialog(dialog: HTMLDialogElement) {
  if (typeof dialog.show === 'function') dialog.show();
  else dialog.setAttribute('open', '');
}

function showModalDialog(dialog: HTMLDialogElement) {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function suspendDialog(dialog: HTMLDialogElement | null) {
  if (!dialog || !isDialogOpen(dialog)) return () => undefined;
  const activeElement = document.activeElement;
  // The SDK mounts its popup in the document body, outside the native dialog's top layer.
  closeDialog(dialog);
  dialog.dataset.cloudCaptcha = '';
  showDialog(dialog);
  return () => {
    delete dialog.dataset.cloudCaptcha;
    if (!dialog.isConnected || !isDialogOpen(dialog)) return;
    closeDialog(dialog);
    showModalDialog(dialog);
    if (activeElement instanceof HTMLElement && dialog.contains(activeElement)) activeElement.focus();
  };
}

function openPopup(
  browser: CaptchaWindow, mount: HTMLElement, triggerId: string, sceneId: string, signal: AbortSignal,
  verify: (param: string) => Promise<boolean>, onFailure: () => void,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    let instance: CaptchaInstance | undefined;
    let settled = false;
    let verifying = false;
    let attempts = 0;
    let completed = false;
    let bizError = false;
    let failureReported = false;
    let wasVisible = false;
    let dismissed = false;
    let initResolved = false;
    let resultTimer: number | undefined;
    const restoreDialog = suspendDialog(mount.closest('dialog'));
    const isPopupVisible = () => {
      const popup = document.getElementById(popupId);
      const style = popup && getComputedStyle(popup);
      return Boolean(style && style.display !== 'none' && style.visibility !== 'hidden');
    };
    const triggerPopupIfNeeded = () => {
      if (settled || wasVisible) return;
      if (isPopupVisible()) {
        wasVisible = true;
        window.clearTimeout(openTimer);
        return;
      }
      document.getElementById(triggerId)?.click();
    };
    const reportPendingFailure = () => {
      if (failureReported || completed || bizError || attempts < 1) return;
      failureReported = true;
      onFailure();
    };
    const dismiss = () => {
      dismissed = true;
      if (!verifying) {
        reportPendingFailure();
        cancel();
      }
    };
    const observer = new MutationObserver(() => {
      const visible = isPopupVisible();
      if (visible) {
        wasVisible = true;
        window.clearTimeout(openTimer);
      } else if (wasVisible) {
        dismiss();
      }
    });
    const openTimer = window.setTimeout(() => finish(false, new AliyunCaptchaSdkError()), 15_000);
    const cancel = () => finish(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!verifying) cancel();
    };

    function finish(verified: boolean, error?: unknown) {
      if (settled) return;
      settled = true;
      window.clearTimeout(openTimer);
      window.clearTimeout(resultTimer);
      observer.disconnect();
      signal.removeEventListener('abort', cancel);
      window.removeEventListener('keydown', escape, true);
      destroyInstance(instance);
      try { browser.destroyCaptcha?.(); } catch { /* The SDK may have torn down the popup. */ }
      document.getElementById(maskId)?.remove();
      document.getElementById(popupId)?.remove();
      restoreDialog();
      if (error !== undefined) reject(error);
      else resolve(verified);
    }

    signal.addEventListener('abort', cancel, { once: true });
    window.addEventListener('keydown', escape, true);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });

    void Promise.resolve().then(() => {
      if (settled) return;
      const init = browser.initAliyunCaptcha;
      if (!init) throw new AliyunCaptchaSdkError();
      return init.call(browser, {
        ...browser.AliyunCaptchaConfig,
        SceneId: sceneId,
        mode: 'popup',
        element: `#${mount.id}`,
        button: `#${triggerId}`,
        immediate: true,
        language: 'cn',
        slideStyle: { width: Math.min(320, window.innerWidth - 48), height: 40 },
        captchaVerifyCallback: async (param: string): Promise<CaptchaResult> => {
          if (settled || verifying) return failed;
          if (typeof param !== 'string' || !param.trim()) {
            if (!failureReported) { failureReported = true; onFailure(); }
            return failed;
          }
          attempts += 1;
          window.clearTimeout(openTimer);
          verifying = true;
          try {
            if (await verify(param)) {
              completed = true;
              if (!settled) resultTimer = window.setTimeout(() => finish(true), 100);
              return { captchaResult: true, bizResult: true };
            }
            verifying = false;
            if (!settled && attempts >= 2) reportPendingFailure();
            if (dismissed) { reportPendingFailure(); cancel(); }
            return failed;
          } catch (reason) {
            bizError = true;
            completed = true;
            if (!settled) resultTimer = window.setTimeout(() => finish(false, reason), 0);
            return { captchaResult: true, bizResult: false };
          }
        },
        onBizResultCallback: () => undefined,
        onFail: () => {
          if (!settled && !failureReported) { failureReported = true; onFailure(); }
        },
        onClose: dismiss,
        getInstance: (value: CaptchaInstance) => {
          if (settled) { destroyInstance(value); return; }
          instance = value;
          if (value.__isFailoverStub) {
            finish(false, new AliyunCaptchaSdkError());
            return;
          }
          if (initResolved) triggerPopupIfNeeded();
        },
      });
    }).then(() => {
      initResolved = true;
      triggerPopupIfNeeded();
    }).catch(() => finish(false, new AliyunCaptchaSdkError()));
  });
}

export function useAliyunCaptcha() {
  const mount = useRef<HTMLDivElement>(null);
  const id = `ink-captcha-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const triggerId = `${id}-trigger`;

  async function open(config: AliyunCaptchaConfig, signal: AbortSignal, verify: (param: string) => Promise<boolean>, onFailure: () => void) {
    const target = mount.current;
    if (!target || !config.captcha_enabled || !config.captcha_scene_id || !config.captcha_prefix) {
      throw new Error('服务器人机验证配置不完整，请稍后重试');
    }
    const browser = window as CaptchaWindow;
    const sdkConfig = { region: config.captcha_region || 'cn', prefix: config.captcha_prefix };
    browser.AliyunCaptchaConfig = sdkConfig;
    await loadSdk(browser);
    if (signal.aborted) return false;
    browser.AliyunCaptchaConfig = sdkConfig;
    return openPopup(browser, target, triggerId, config.captcha_scene_id, signal, verify, onFailure);
  }

  return { mountProps: { id, ref: mount }, triggerId, open };
}
