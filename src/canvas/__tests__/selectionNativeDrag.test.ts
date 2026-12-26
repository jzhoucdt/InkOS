// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, isTauri } = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri, invoke }));

import { isNativeSelectionDragActive, resetNativeSelectionDragStateForTests, stageSelectionNativeDrag, startSelectionNativeDrag,
  subscribeNativeSelectionDrag } from '../selectionNativeDrag';

describe('selection native drag payload', () => {
  let clipboardDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    invoke.mockReset().mockResolvedValue({ status: 'dropped' });
    isTauri.mockReturnValue(true);
  });
  afterEach(() => {
    resetNativeSelectionDragStateForTests();
    vi.useRealTimers();
    if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
    else Reflect.deleteProperty(navigator, 'clipboard');
    vi.unstubAllGlobals();
  });

  it('publishes synchronous drag state and keeps a 300ms grace window after settlement', async () => {
    vi.useFakeTimers();
    const transitions: boolean[] = [];
    const unsubscribe = subscribeNativeSelectionDrag((active) => transitions.push(active));
    const blob = new Blob(['png'], { type: 'image/png' });
    const drag = startSelectionNativeDrag({ blob, stagedId: 'staged-1', originClientX: 42, originClientY: 24 });
    expect(isNativeSelectionDragActive()).toBe(true);
    await drag;
    expect(invoke.mock.calls[0][1].request).toEqual(expect.objectContaining({ originClientX: 42, originClientY: 24 }));
    expect(isNativeSelectionDragActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(299);
    expect(isNativeSelectionDragActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(isNativeSelectionDragActive()).toBe(false);
    expect(transitions).toEqual([false, true, false]);
    unsubscribe();
  });

  it('sends valid base64 for large PNG blobs without internal chunk padding', async () => {
    const bytes = Uint8Array.from({ length: 100_003 }, (_, index) => index % 251);
    const blob = new Blob([bytes], { type: 'image/png' });
    Object.defineProperty(blob, 'arrayBuffer', { value: async () => bytes.buffer });
    await startSelectionNativeDrag(blob);

    const pngBase64 = invoke.mock.calls[0][1].request.pngBase64 as string;
    const decoded = Uint8Array.from(atob(pngBase64), (character) => character.charCodeAt(0));
    expect([...decoded]).toEqual([...bytes]);
  });

  it('stages PNG blobs through the two-stage native command', async () => {
    invoke.mockResolvedValue({ stagedId: 'staged-1', path: 'C:\\Temp\\selection.png' });
    const blob = new Blob(['png'], { type: 'image/png' });
    Object.defineProperty(blob, 'arrayBuffer', { value: async () => new TextEncoder().encode('png').buffer });
    await expect(stageSelectionNativeDrag(blob)).resolves.toEqual({ stagedId: 'staged-1', path: 'C:\\Temp\\selection.png' });
    expect(invoke).toHaveBeenCalledWith('stage_native_selection_drag', expect.objectContaining({ pngBase64: expect.any(String) }));
  });

  it('passes physical screen origin and staged metadata without copying after native release', async () => {
    invoke.mockResolvedValue({ status: 'released' });
    const write = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    const blob = new Blob(['png'], { type: 'image/png' });
    await expect(startSelectionNativeDrag({ blob, stagedId: 'staged-1', pointerType: 'pen',
      originScreenX: 3200, originScreenY: 1400, previewWidth: 120, previewHeight: 80, dpr: 2 })).resolves.toBe('released');
    expect(invoke).toHaveBeenCalledWith('start_native_selection_drag', {
      request: expect.objectContaining({
        stagedId: 'staged-1', pointerType: 'pen', originScreenX: 3200, originScreenY: 1400, dpr: 2,
      }),
    });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'outside Tauri', tauri: false, status: 'dropped' },
    { name: 'when native drag is unsupported', tauri: true, status: 'unsupported' },
  ] as const)('copies the PNG to the clipboard $name', async ({ tauri, status }) => {
    isTauri.mockReturnValue(tauri);
    invoke.mockResolvedValue({ status });
    const write = vi.fn().mockResolvedValue(undefined);
    class TestClipboardItem {
      constructor(readonly entries: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', TestClipboardItem);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });

    const png = new Blob(['selection-png'], { type: 'image/png' });
    await expect(startSelectionNativeDrag(png)).resolves.toBe('copied');
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0][0][0].entries['image/png']).toBe(png);
  });
});
