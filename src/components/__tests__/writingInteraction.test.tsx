// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { CanvasInteractionProvider, useCanvasInteraction, useCanvasTargetInteraction, useWritingState } from '../../canvas/canvasInteraction';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import * as library from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { CanvasTargetId } from '../../types/ink';
import { RadialPenWheel } from '../RadialPenWheel';

const board = library.newDocument('board', 'Writing', 'writing-board');
const capture = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../../export/exportEngine', () => ({ captureBoardCover: capture }));
vi.mock('../../canvas/InkCanvas', () => ({
  InkCanvas({ targetId }: { targetId: CanvasTargetId }) {
    const { setWriting } = useCanvasTargetInteraction(targetId);
    return <div className='ink-canvas' onPointerDown={() => setWriting(true)} onPointerUp={() => setWriting(false)} />;
  },
}));

describe('writing interaction isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.querySelector('.ink-canvas') });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(library, 'initializeLibrary').mockResolvedValue();
    vi.spyOn(library, 'updateDocument').mockResolvedValue();
    capture.mockClear();
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      hydratedWorkspaceIds: [board.id] }, true);
  });

  afterEach(async () => {
    cleanup();
    Reflect.deleteProperty(document, 'elementFromPoint');
    await vi.advanceTimersByTimeAsync(550);
    resetWritingFreezeForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([['wheel', 'is-writing'], ['capsule', 'pointer-events-none']] as const)(
    'updates the %s without a React commit in App or CanvasInteractionProvider', (penBoxStyle, writingClass) => {
      useInkStore.setState({ penBoxStyle });
      const commits = vi.fn();
      const { container } = render(<Profiler id='App' onRender={commits}><App /></Profiler>);
      const surface = container.querySelector('.ink-canvas')!;
      const pen = container.querySelector(`[data-ink-pen-ui=${penBoxStyle}]`)!;
      const changes = vi.fn();
      const unsubscribe = useInkStore.subscribe(changes);
      const removeListener = vi.spyOn(window, 'removeEventListener');
      commits.mockClear();
      try {
        fireEvent.pointerDown(surface, { pointerType: 'pen', buttons: 1 });
        expect(pen.classList.contains(writingClass)).toBe(true);
        fireEvent.pointerMove(surface, { pointerType: 'pen', buttons: 1, clientX: 30 });
        fireEvent.pointerUp(surface, { pointerType: 'pen' });
        expect(pen.classList.contains(writingClass)).toBe(false);
        expect(commits).not.toHaveBeenCalled();
        expect(changes).not.toHaveBeenCalled();
        expect(removeListener.mock.calls.map(([type]) => type)).not.toContain('pointermove');
      } finally {
        unsubscribe();
      }
    },
  );

  it('closes the wheel popover on writing even without an outside pointer event', () => {
    function Controls() {
      const { setWriting } = useCanvasInteraction();
      return <button onClick={() => setWriting(true)}>Write</button>;
    }
    const view = render(<CanvasInteractionProvider onOpenPdf={vi.fn()}>
      <div className='ink-workspace'><RadialPenWheel /><Controls /></div>
    </CanvasInteractionProvider>);
    fireEvent.contextMenu(view.container.querySelector('[data-wheel-slot="0"]')!);
    expect(document.querySelector('[data-ink-pen-ui=wheel-detail]')).not.toBeNull();
    fireEvent.click(view.getByText('Write'));
    expect(document.querySelector('[data-ink-pen-ui=wheel-detail]')).toBeNull();
    expect(view.container.querySelector('.rpw-root.is-writing')).not.toBeNull();
  });

  it('only rerenders the opt-in writing consumer on transitions', () => {
    const renders = vi.fn();
    const writing = vi.fn();
    function Controls() {
      const { setWriting } = useCanvasInteraction();
      renders();
      return <button onPointerDown={() => setWriting(true)} onPointerUp={() => setWriting(false)} />;
    }
    function Observer() {
      writing(useWritingState());
      return null;
    }
    const view = render(<CanvasInteractionProvider onOpenPdf={vi.fn()}><Controls /><Observer /></CanvasInteractionProvider>);
    const control = view.getByRole('button');
    fireEvent.pointerDown(control);
    fireEvent.pointerDown(control);
    fireEvent.pointerUp(control);
    expect(writing.mock.calls).toEqual([[false], [true], [false]]);
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('defers a board cover through cooldown and respects unmount=%s', async (unmount) => {
    const view = render(<App />);
    enterWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(5100));
    if (unmount) view.unmount();
    exitWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(499));
    await vi.dynamicImportSettled();
    expect(capture).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(10));
    await vi.dynamicImportSettled();
    expect(capture).toHaveBeenCalledTimes(unmount ? 0 : 1);
  });
});
