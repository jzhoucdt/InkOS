// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAliyunCaptcha } from '../useAliyunCaptcha';

type InitOptions = {
  button: string;
  captchaVerifyCallback: (param: string) => Promise<{ captchaResult: boolean; bizResult: boolean }>;
  getInstance: (instance: { destroy?: () => void }) => void;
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
});
