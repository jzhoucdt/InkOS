// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { clearPersonalGlyphBank, getCachedPersonalGlyphBank, loadPersonalGlyphBank } from '../../engine/personalGlyphBank';
import { computePointsBBox } from '../../engine/spatialIndex';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { Stroke } from '../../types/ink';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';

vi.mock('../../engine/localOcr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../engine/localOcr')>();
  return { ...actual, getWorkspaceOcrBackend: () => ({}) };
});

const targetId = 'board:math-learning';
const board = newDocument('board', 'Math Learning', 'math-learning');
const noop = () => undefined;

function leftStroke(id: string, coords: [number, number][]): Stroke {
  const brush = { ...useInkStore.getInitialState().activeBrushPreset, size: 1.4 };
  const points = coords.map(([x, y], timestamp) => ({ x, y, pressure: .22, timestamp, tiltX: 0, tiltY: 0 }));
  return { id, targetId, layerId: 'tool:gel', brush, points, bbox: computePointsBBox(points),
    pointerType: 'pen', cluster_id: null, createdAt: 0, updatedAt: 0, dirty: true };
}

describe('learning from a mounted Math Notes answer', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    await inkDb.open();
    await loadPersonalGlyphBank();
    await clearPersonalGlyphBank();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const input = [
      leftStroke('first-one', [[12, 1], [10, 24]]),
      leftStroke('plus-bar', [[20, 12], [35, 12]]),
      leftStroke('plus-stem', [[27, 4], [27, 20]]),
      leftStroke('second-one', [[47, 1], [45, 24]]),
      leftStroke('upper-equals', [[54, 8], [72, 8]]),
    ];
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      strokesByTarget: { [targetId]: input },
    }, true);
    mount = document.createElement('div');
    document.body.appendChild(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    vi.useRealTimers();
    await useInkStore.getState().flushPersistence();
    await clearPersonalGlyphBank();
    await inkDb.delete();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ['confirm', true, true], ['tap away', true, false], ['confirm', false, false],
  ] as const)('handles %s with automatic learning %s', async (action, enabled, learns) => {
    const { workspaceSettings } = useInkStore.getState();
    useInkStore.setState({ workspaceSettings: { ...workspaceSettings, autoLearnHandwriting: enabled } });
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>
      <InkCanvas targetId={targetId} zoom={1} />
    </CanvasInteractionProvider>));
    await act(() => useInkStore.getState().setWorkspaceSettings({ autoLearnHandwriting: enabled }));
    expect(useInkStore.getState().workspaceSettings.autoLearnHandwriting).toBe(enabled);
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    let timestamp = 0;
    const pointer = (type: string, x: number, y: number) => {
      const event = new PointerEvent(type, {
        pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        pressure: .5, bubbles: true, cancelable: true,
      });
      Object.defineProperty(event, 'timeStamp', { value: timestamp += 16 });
      canvas.dispatchEvent(event);
    };
    await act(() => {
      pointer('pointerdown', 54, 16);
      pointer('pointermove', 72, 16);
      pointer('pointerup', 72, 16);
    });
    await act(() => vi.advanceTimersByTimeAsync(450));
    const accept = mount.querySelector<HTMLButtonElement>('.ink-math-accept');
    expect(accept).toBeTruthy();
    expect(getCachedPersonalGlyphBank()).toEqual({});
    await act(() => {
      if (action === 'confirm') accept!.click();
      else {
        pointer('pointerdown', 150, 38);
        pointer('pointerup', 150, 38);
      }
    });
    await act(() => vi.advanceTimersByTimeAsync(1));
    const bank = await loadPersonalGlyphBank();
    expect(mount.querySelector('.ink-math-accept')).toBeNull();
    expect(useInkStore.getState().strokesByTarget[targetId][6].brush.size).toBe(1.4);
    expect(bank['1']?.length ?? 0).toBe(learns ? 2 : 0);
    expect(bank['+']?.length ?? 0).toBe(learns ? 1 : 0);
    expect(bank['2']).toBeUndefined();
  });
});
