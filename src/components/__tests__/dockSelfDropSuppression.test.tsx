// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startSelectionNativeDrag, resetNativeSelectionDragStateForTests } from '../../canvas/selectionNativeDrag';
import { createDockGroup } from '../../store/dockLayout';
import { DockGroup } from '../DockGroup';

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock, isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fileDrag(type: string) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files: [], items: [], getData: () => '', dropEffect: 'none' },
  });
  return event;
}

describe('DockGroup native self-drop suppression', () => {
  let mount: HTMLDivElement;
  let root: Root;
  const onAttachFiles = vi.fn(async () => []);

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    invokeMock.mockReset();
    onAttachFiles.mockClear();
    resetNativeSelectionDragStateForTests();
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
    act(() => root.render(<DockGroup group={createDockGroup('test-dock')} workspaceId="workspace" resources={[]}
      tabDetails={[]} focused={true} browseOnly={false} onError={() => undefined} onAttachFiles={onAttachFiles}>
      <div data-testid="dock-child" />
    </DockGroup>));
    if (!mount.querySelector('.study-dock-body')) throw new Error(`DockGroup render failed: ${mount.innerHTML}`);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    resetNativeSelectionDragStateForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function body() { return mount.querySelector<HTMLElement>('.study-dock-body')!; }
  function dragOver() { act(() => body().dispatchEvent(fileDrag('dragover'))); }
  function drop() { act(() => body().dispatchEvent(fileDrag('drop'))); }

  it('suppresses file previews and drops during native drag and its 300ms grace period', async () => {
    const nativeCall = deferred<{ status: 'cancelled' }>();
    invokeMock.mockReturnValue(nativeCall.promise);
    let started!: Promise<unknown>;
    const blob = new Blob(['png'], { type: 'image/png' });
    Object.defineProperty(blob, 'arrayBuffer', { value: async () => new ArrayBuffer(0) });
    vi.useFakeTimers();
    await act(async () => {
      started = startSelectionNativeDrag({ blob });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalled();

    dragOver();
    expect(body().querySelector('[data-dock-zone]')).toBeNull();
    drop();
    expect(onAttachFiles).not.toHaveBeenCalled();

    await act(async () => {
      nativeCall.resolve({ status: 'cancelled' });
      await started;
    });
    dragOver();
    expect(body().querySelector('[data-dock-zone]')).toBeNull();
    drop();
    expect(onAttachFiles).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(299); });
    dragOver();
    expect(body().querySelector('[data-dock-zone]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    dragOver();
    expect(body().querySelector('[data-dock-zone]')).not.toBeNull();
  });

  it.each([
    ['window capture drop after child stopPropagation', (child: HTMLElement) => {
      child.addEventListener('drop', (event) => event.stopPropagation());
      child.dispatchEvent(fileDrag('drop'));
    }],
    ['Escape', (_child?: HTMLElement) => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))],
    ['pointerup', (_child?: HTMLElement) => window.dispatchEvent(new Event('pointerup'))],
    ['pointerdown', (_child?: HTMLElement) => window.dispatchEvent(new Event('pointerdown'))],
    ['window blur', (_child?: HTMLElement) => window.dispatchEvent(new Event('blur'))],
    ['document dragleave with null relatedTarget', (_child?: HTMLElement) => {
      const event = new Event('dragleave');
      Object.defineProperty(event, 'relatedTarget', { value: null });
      document.dispatchEvent(event);
    }],
  ])('clears the dock preview on %s', (_name, trigger) => {
    dragOver();
    expect(body().querySelector('[data-dock-zone]')).not.toBeNull();
    act(() => {
      trigger(mount.querySelector('[data-testid="dock-child"]')!);
    });
    expect(body().querySelector('[data-dock-zone]')).toBeNull();
  });
});
