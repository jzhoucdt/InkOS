// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../Dialog';
import { useAliyunCaptcha } from '../../auth/useAliyunCaptcha';

type Saved = { target: object; key: string; descriptor?: PropertyDescriptor };
const saved: Saved[] = [];

function hide(target: object, key: string): void {
  saved.push({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) });
  Object.defineProperty(target, key, { value: undefined, writable: true, configurable: true });
}

afterEach(() => {
  cleanup();
  delete (window as any).initAliyunCaptcha;
  delete (window as any).AliyunCaptchaConfig;
  while (saved.length > 0) {
    const { target, key, descriptor } = saved.pop()!;
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  }
  vi.restoreAllMocks();
});

describe('<dialog> fallbacks without native dialog methods', () => {
  it('Dialog opens and closes via the open attribute when showModal and close are undefined', () => {
    hide(HTMLDialogElement.prototype, 'showModal');
    hide(HTMLDialogElement.prototype, 'close');

    const onClose = vi.fn();
    const { container, unmount } = render(
      <Dialog title="Fallback Dialog" onClose={onClose}>
        <p>Body content</p>
      </Dialog>,
    );

    const dialog = container.querySelector('dialog')!;
    expect(dialog).not.toBeNull();
    expect(dialog.hasAttribute('open')).toBe(true);

    unmount();
    expect(dialog.hasAttribute('open')).toBe(false);
  });

  it('useAliyunCaptcha suspends and restores an open dialog when showModal, show, and close are undefined', async () => {
    hide(HTMLDialogElement.prototype, 'showModal');
    hide(HTMLDialogElement.prototype, 'show');
    hide(HTMLDialogElement.prototype, 'close');

    let openFn: ReturnType<typeof useAliyunCaptcha>['open'] | undefined;
    function Harness() {
      const captcha = useAliyunCaptcha();
      openFn = captcha.open;
      return (
        <Dialog title="Auth" onClose={() => undefined}>
          <div {...captcha.mountProps} />
          <button id={captcha.triggerId} type="button">trigger</button>
        </Dialog>
      );
    }

    const { container } = render(<Harness />);
    const dialog = container.querySelector('dialog')!;
    expect(dialog.hasAttribute('open')).toBe(true);

    let sawCaptchaDataset = false;
    (window as any).initAliyunCaptcha = (options: { onClose?: () => void }) => {
      sawCaptchaDataset = 'cloudCaptcha' in dialog.dataset;
      expect(dialog.hasAttribute('open')).toBe(true);
      options.onClose?.();
    };

    const controller = new AbortController();
    let result = true;
    await act(async () => {
      result = await openFn!(
        { captcha_enabled: true, captcha_prefix: 'pref', captcha_scene_id: 'scene' },
        controller.signal,
        async () => true,
        () => undefined,
      );
    });

    expect(result).toBe(false);
    expect(sawCaptchaDataset).toBe(true);
    expect('cloudCaptcha' in dialog.dataset).toBe(false);
    expect(dialog.hasAttribute('open')).toBe(true);
  });
});
