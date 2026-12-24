// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAliyunCaptcha } from '../useAliyunCaptcha';

type InitOptions = {
  button: string;
  captchaVerifyCallback: (param: string) => Promise<{ captchaResult: boolean; bizResult: boolean }>;
  getInstance: (instance: { destroy?: () => void }) => void;
  onFail: () => void;
  onClose: () => void;
};

const captchaConfig = {
  captcha_enabled: true,
  captcha_prefix: 'guf4ze',
  captcha_scene_id: '1kxu2hfs',
  captcha_region: 'cn',
};

function mountHook() {
  let api!: ReturnType<typeof useAliyunCaptcha>;
  function Harness() {
    api = useAliyunCaptcha();
    return (
      <>
        <div {...api.mountProps} />
        <button id={api.triggerId} type="button" hidden tabIndex={-1} aria-hidden="true" />
      </>
    );
  }
  const view = render(<Harness />);
  return { api, view };
}

beforeEach(() => {
  document.getElementById('aliyunCaptcha-mask')?.remove();
  document.getElementById('aliyunCaptcha-window-popup')?.remove();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.getElementById('aliyunCaptcha-mask')?.remove();
  document.getElementById('aliyunCaptcha-window-popup')?.remove();
});

describe('useAliyunCaptcha', () => {
  it('clicks #triggerId after initAliyunCaptcha resolves when popup is not auto-opened', async () => {
    let triggerClicks = 0;
    let verifyCb!: InitOptions['captchaVerifyCallback'];
    let resolveInit!: () => void;
    const initReady = new Promise<void>((resolve) => { resolveInit = resolve; });

    const initMock = vi.fn((options: InitOptions) => {
      verifyCb = options.captchaVerifyCallback;
      const trigger = document.querySelector<HTMLButtonElement>(options.button);
      expect(trigger).not.toBeNull();
      trigger!.addEventListener('click', () => {
        triggerClicks += 1;
        const popup = document.createElement('div');
        popup.id = 'aliyunCaptcha-window-popup';
        document.body.append(popup);
      });
      options.getInstance({ destroy: vi.fn() });
      return initReady;
    });
    vi.stubGlobal('initAliyunCaptcha', initMock);

    const { api } = mountHook();
    const controller = new AbortController();
    const verify = vi.fn().mockResolvedValue(true);
    const onFailure = vi.fn();

    const openPromise = api.open(captchaConfig, controller.signal, verify, onFailure);
    await waitFor(() => expect(initMock).toHaveBeenCalledOnce());
    // Must not click before initAliyunCaptcha resolves.
    expect(triggerClicks).toBe(0);
    expect(document.getElementById('aliyunCaptcha-window-popup')).toBeNull();

    await act(async () => {
      resolveInit();
      await Promise.resolve();
    });
    await waitFor(() => expect(triggerClicks).toBe(1));
    expect(document.getElementById('aliyunCaptcha-window-popup')).not.toBeNull();

    await act(async () => {
      await expect(verifyCb('valid-captcha-token')).resolves.toEqual({ captchaResult: true, bizResult: true });
    });
    await expect(openPromise).resolves.toBe(true);
    expect(verify).toHaveBeenCalledWith('valid-captcha-token');
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('does not double-click #triggerId when initAliyunCaptcha already rendered the popup visibly', async () => {
    const clickSpy = vi.spyOn(HTMLButtonElement.prototype, 'click');
    let verifyCb!: InitOptions['captchaVerifyCallback'];
    const initMock = vi.fn((options: InitOptions) => {
      verifyCb = options.captchaVerifyCallback;
      const popup = document.createElement('div');
      popup.id = 'aliyunCaptcha-window-popup';
      document.body.append(popup);
      options.getInstance({ destroy: vi.fn() });
    });
    vi.stubGlobal('initAliyunCaptcha', initMock);

    const { api } = mountHook();
    const controller = new AbortController();
    const openPromise = api.open(captchaConfig, controller.signal, vi.fn().mockResolvedValue(true), vi.fn());
    await waitFor(() => expect(initMock).toHaveBeenCalledOnce());
    await act(async () => { await Promise.resolve(); });
    expect(clickSpy).not.toHaveBeenCalled();

    await act(async () => {
      await expect(verifyCb('already-visible-token')).resolves.toEqual({ captchaResult: true, bizResult: true });
    });
    await expect(openPromise).resolves.toBe(true);
  });

  it('silences the first invisible failure and reports a failed interactive retry', async () => {
    let options!: InitOptions;
    const initMock = vi.fn((value: InitOptions) => {
      options = value;
      value.getInstance({ destroy: vi.fn() });
      const popup = document.createElement('div');
      popup.id = 'aliyunCaptcha-window-popup';
      document.body.append(popup);
    });
    vi.stubGlobal('initAliyunCaptcha', initMock);
    const { api } = mountHook();
    const onFailure = vi.fn();
    const openPromise = api.open(captchaConfig, new AbortController().signal, vi.fn().mockResolvedValue(false), onFailure);
    await waitFor(() => expect(initMock).toHaveBeenCalledOnce());

    await expect(options.captchaVerifyCallback('first-failure')).resolves.toEqual({ captchaResult: false, bizResult: false });
    expect(onFailure).not.toHaveBeenCalled();
    await expect(options.captchaVerifyCallback('second-failure')).resolves.toEqual({ captchaResult: false, bizResult: false });
    expect(onFailure).toHaveBeenCalledOnce();
    options.onClose();
    await expect(openPromise).resolves.toBe(false);
  });

  it('reports a first failed attempt when the popup is closed', async () => {
    let options!: InitOptions;
    const initMock = vi.fn((value: InitOptions) => {
      options = value;
      value.getInstance({ destroy: vi.fn() });
      const popup = document.createElement('div');
      popup.id = 'aliyunCaptcha-window-popup';
      document.body.append(popup);
    });
    vi.stubGlobal('initAliyunCaptcha', initMock);
    const { api } = mountHook();
    const onFailure = vi.fn();
    const openPromise = api.open(captchaConfig, new AbortController().signal, vi.fn().mockResolvedValue(false), onFailure);
    await waitFor(() => expect(initMock).toHaveBeenCalledOnce());

    await expect(options.captchaVerifyCallback('first-failure')).resolves.toEqual({ captchaResult: false, bizResult: false });
    options.onClose();
    expect(onFailure).toHaveBeenCalledOnce();
    await expect(openPromise).resolves.toBe(false);
  });

  it('does not report the silent first failure when the retry succeeds', async () => {
    let options!: InitOptions;
    const verify = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const initMock = vi.fn((value: InitOptions) => {
      options = value;
      value.getInstance({ destroy: vi.fn() });
      const popup = document.createElement('div');
      popup.id = 'aliyunCaptcha-window-popup';
      document.body.append(popup);
    });
    vi.stubGlobal('initAliyunCaptcha', initMock);
    const { api } = mountHook();
    const onFailure = vi.fn();
    const openPromise = api.open(captchaConfig, new AbortController().signal, verify, onFailure);
    await waitFor(() => expect(initMock).toHaveBeenCalledOnce());

    await expect(options.captchaVerifyCallback('first-failure')).resolves.toEqual({ captchaResult: false, bizResult: false });
    await expect(options.captchaVerifyCallback('retry-success')).resolves.toEqual({ captchaResult: true, bizResult: true });
    await expect(openPromise).resolves.toBe(true);
    options.onClose();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('reports hard SDK failures and rejects business errors without close misreporting', async () => {
    let options!: InitOptions;
    const initMock = vi.fn((value: InitOptions) => {
      options = value;
      value.getInstance({ destroy: vi.fn() });
      const popup = document.createElement('div');
      popup.id = 'aliyunCaptcha-window-popup';
      document.body.append(popup);
    });
    vi.stubGlobal('initAliyunCaptcha', initMock);

    const { api } = mountHook();
    const onFailure = vi.fn();
    const openPromise = api.open(captchaConfig, new AbortController().signal, vi.fn().mockResolvedValue(true), onFailure);
    await waitFor(() => expect(initMock).toHaveBeenCalledOnce());
    await expect(options.captchaVerifyCallback('')).resolves.toEqual({ captchaResult: false, bizResult: false });
    expect(onFailure).toHaveBeenCalledOnce();
    options.onClose();
    await expect(openPromise).resolves.toBe(false);

    cleanup();
    vi.unstubAllGlobals();
    vi.stubGlobal('initAliyunCaptcha', initMock);
    initMock.mockClear();
    const second = mountHook();
    const secondFailure = vi.fn();
    const secondOpen = second.api.open(captchaConfig, new AbortController().signal, vi.fn().mockResolvedValue(true), secondFailure);
    await waitFor(() => expect(initMock).toHaveBeenCalledOnce());
    options.onFail();
    expect(secondFailure).toHaveBeenCalledOnce();
    options.onClose();
    await expect(secondOpen).resolves.toBe(false);

    cleanup();
    vi.unstubAllGlobals();
    vi.stubGlobal('initAliyunCaptcha', initMock);
    initMock.mockClear();
    const third = mountHook();
    const thirdFailure = vi.fn();
    const reason = new Error('business failure');
    const thirdOpen = third.api.open(captchaConfig, new AbortController().signal, vi.fn().mockRejectedValue(reason), thirdFailure);
    await waitFor(() => expect(initMock).toHaveBeenCalledOnce());
    await expect(options.captchaVerifyCallback('business-error')).resolves.toEqual({ captchaResult: true, bizResult: false });
    await expect(thirdOpen).rejects.toBe(reason);
    options.onClose();
    expect(thirdFailure).not.toHaveBeenCalled();
  });
});
