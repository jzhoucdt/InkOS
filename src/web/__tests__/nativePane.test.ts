// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebPaneNavigation } from '../../runtime/adapter';
import { mountNativePane } from '../nativePane';

describe('native pane layout scheduling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens after a hidden host becomes measurable and follows resize signals without a frame loop', async () => {
    let rect = new DOMRect(0, 0, 0, 0);
    let notifyResize: (() => void) | undefined;
    const disconnected = vi.fn();
    class TestResizeObserver {
      constructor(callback: () => void) { notifyResize = callback; }
      observe() {}
      disconnect = disconnected;
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    function advance() {
      expect(frames).toHaveLength(1);
      frames.shift()!(0);
    }
    const dock = document.createElement('div');
    const host = document.createElement('div');
    dock.append(host);
    vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => rect);
    let finishOpen!: () => void;
    const open = vi.fn((_id: string, _url: string, _bounds: unknown, _onNavigation: (state: WebPaneNavigation) => void) =>
      new Promise<void>(resolve => { finishOpen = resolve; }));
    const setBounds = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const pane = mountNativePane({
      open, navigate: vi.fn(), control: vi.fn(), openExternal: vi.fn(), setBounds, close,
      closeAll: vi.fn(async () => undefined), clearProfile: vi.fn(async () => undefined),
      getAnchor: vi.fn(), seekAnchor: vi.fn(), captureRegion: vi.fn(),
    }, host, 'https://example.test', vi.fn(), vi.fn());

    expect(open).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);

    rect = new DOMRect(10, 20, 300, 200);
    notifyResize?.();
    window.dispatchEvent(new Event('resize'));
    advance();
    notifyResize?.();
    advance();
    expect(open).toHaveBeenCalledOnce();
    expect(open.mock.calls[0][2]).toEqual({ x: 10, y: 20, width: 300, height: 200 });
    finishOpen();
    await pane.control('reload');
    advance();
    expect(frames).toHaveLength(0);

    rect = new DOMRect(12, 20, 300, 200);
    dock.style.left = '12px';
    await Promise.resolve();
    advance();
    expect(setBounds).toHaveBeenCalledWith(expect.any(String), { x: 12, y: 20, width: 300, height: 200 });
    pane.dispose();
    expect(disconnected).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(close).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('resize'));
    expect(frames).toHaveLength(0);
  });
});
