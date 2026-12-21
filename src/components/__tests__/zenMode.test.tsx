// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { TopBar } from '../TopBar';

const noop = () => undefined;
const enterLabel = '\u7985\u6a21\u5f0f';
const exitLabel = '\u9000\u51fa\u7985\u6a21\u5f0f';

describe('zen mode', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await inkDb.open();
    vi.useFakeTimers({ toFake: ['performance'] });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const doc = newDocument('board', 'Zen workspace', 'zen-workspace');
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ documents: [doc], openTabIds: [doc.id], activeTabId: doc.id });
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <TopBar document={doc} zoom={1} historyTarget={`board:${doc.id}`} onZoomChange={noop}
        onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop} onAbout={noop}
        onExport={noop} onCommand={noop} onScratchpad={noop} />
    </CanvasInteractionProvider>));
  });

  afterEach(async () => {
    await act(() => root.unmount());
    mount.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
  });

  function enterButton() {
    return [...mount.querySelectorAll<HTMLButtonElement>('button[data-menu-item]')]
      .find((button) => button.textContent?.includes(enterLabel)) ?? null;
  }

  async function enterZen() {
    const more = mount.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!;
    await act(() => more.click());
    await act(() => enterButton()!.click());
    expect(useInkStore.getState().zenMode).toBe(true);
    const pill = [...mount.querySelectorAll('button')].find((button) => button.textContent?.startsWith(exitLabel));
    expect(pill).toBeDefined();
    return pill!;
  }

  function movePointer(pill: HTMLButtonElement, type: 'pointerover' | 'pointerout', pointerType = 'mouse') {
    // React derives pointer enter and leave from these bubbling events.
    return act(() => {
      pill.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, relatedTarget: document.body }));
    });
  }

  function press(key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, cancelable: true, ...init });
    return act(() => { window.dispatchEvent(event); return event; });
  }

  it('ignores the initial mouse enter until 700 ms elapse and the pointer leaves', async () => {
    const pill = await enterZen();
    await movePointer(pill, 'pointerover');
    expect(useInkStore.getState().zenMode).toBe(true);
    expect(enterButton()).toBeNull();

    vi.advanceTimersByTime(699);
    await movePointer(pill, 'pointerout');
    await movePointer(pill, 'pointerover');
    expect(useInkStore.getState().zenMode).toBe(true);

    vi.advanceTimersByTime(1);
    expect(useInkStore.getState().zenMode).toBe(true);
    await movePointer(pill, 'pointerout');
    await movePointer(pill, 'pointerover');
    expect(useInkStore.getState().zenMode).toBe(false);
    expect(mount.querySelector('button[aria-label="更多操作"]')).not.toBeNull();
  });

  it('exits on a first mouse enter at 700 ms', async () => {
    const pill = await enterZen();
    vi.advanceTimersByTime(700);
    await movePointer(pill, 'pointerover');
    expect(useInkStore.getState().zenMode).toBe(false);
  });

  it('ignores touch pointer enter after 700 ms', async () => {
    const pill = await enterZen();
    vi.advanceTimersByTime(700);
    await movePointer(pill, 'pointerover', 'touch');
    expect(useInkStore.getState().zenMode).toBe(true);
  });

  it('exits on pill click during the grace period', async () => {
    const pill = await enterZen();
    await act(() => pill.click());
    expect(useInkStore.getState().zenMode).toBe(false);
  });

  it('exits on Escape during the grace period', async () => {
    await enterZen();
    await press('Escape');
    expect(useInkStore.getState().zenMode).toBe(false);
  });

  it('toggles with Ctrl+Shift+\\ and Cmd+Shift+\\, leaving Tab for native focus traversal', async () => {
    const tabEvent = await press('Tab');
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(useInkStore.getState().zenMode).toBe(false);

    const shiftTabEvent = await press('Tab', { shiftKey: true });
    expect(shiftTabEvent.defaultPrevented).toBe(false);
    expect(useInkStore.getState().zenMode).toBe(false);

    const ctrlShiftBackslash = await press('|', { code: 'Backslash', ctrlKey: true, shiftKey: true });
    expect(ctrlShiftBackslash.defaultPrevented).toBe(true);
    expect(useInkStore.getState().zenMode).toBe(true);

    const metaShiftBackslash = await press('\\', { code: 'Backslash', metaKey: true, shiftKey: true });
    expect(metaShiftBackslash.defaultPrevented).toBe(true);
    expect(useInkStore.getState().zenMode).toBe(false);
  });
});
