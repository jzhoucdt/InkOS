// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { createStudyWorkspace, flushLibrary } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { LibraryView } from '../LibraryView';
import { WorkspaceInitMorphCard } from '../WorkspaceInitMorphCard';
import { WorkspaceExpandOverlay } from '../WorkspaceExpandOverlay';
import {
  clearWorkspaceExpandTransition, computeFlipTransform, getWorkspaceExpandTransition, prefersReducedMotion,
  subscribeWorkspaceExpandTransition, triggerWorkspaceExpandTransition, WORKSPACE_EXPAND_SAFETY_TIMEOUT_MS,
} from '../workspaceTransitionMotion';

const noop = () => undefined;

describe('workspace initialization and card expansion', () => {
  let root: Root;
  let mount: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ documents: [], folders: [], libraryReady: true });
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    clearWorkspaceExpandTransition();
    await act(() => root.unmount());
    await flushLibrary();
    mount.remove();
    vi.unstubAllGlobals();
  });

  async function renderLibrary() {
    await act(() => root.render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop} />
      </CanvasInteractionProvider>,
    ));
  }

  function newWorkspaceButton() {
    return [...mount.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('新建工作区'))!;
  }

  it('opens the initialization card without creating a document and focuses the default name', async () => {
    await renderLibrary();
    await act(() => newWorkspaceButton().click());
    const dialog = mount.querySelector('[role="dialog"]')!;
    const input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(input.value).toBe('未命名工作区');
    expect(document.activeElement).toBe(input);
    expect(dialog.hasAttribute('data-no-drag')).toBe(true);
    expect(dialog.querySelector('[data-no-drag]')).toBeTruthy();
    expect(useInkStore.getState().documents).toHaveLength(0);
  });

  it('cancels on Escape without creating a document', async () => {
    await renderLibrary();
    await act(() => newWorkspaceButton().click());
    const input = mount.querySelector<HTMLInputElement>('[role="dialog"] input[type="text"]')!;
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(mount.querySelector('[role="dialog"]')).toBeNull();
    expect(useInkStore.getState().documents).toHaveLength(0);
  });

  it('creates and opens the default workspace from Enter', async () => {
    await renderLibrary();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    await act(() => newWorkspaceButton().click());
    const name = mount.querySelector<HTMLInputElement>('[role="dialog"] input[type="text"]')!;
    await act(async () => {
      name.focus();
      name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await flushLibrary();
    });
    expect(useInkStore.getState().documents).toHaveLength(1);
    expect(useInkStore.getState().documents[0].title).toBe('未命名工作区');
    expect(useInkStore.getState().activeTabId).toBe(useInkStore.getState().documents[0].id);
  });

  it('cancels on Cancel button and backdrop click without creating a document', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await renderLibrary();
    await act(() => newWorkspaceButton().click());
    const cancelBtn = [...mount.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((button) => button.textContent?.trim() === '取消')!;
    await act(() => cancelBtn.click());
    expect(mount.querySelector('[role="dialog"]')).toBeNull();
    expect(useInkStore.getState().documents).toHaveLength(0);

    await act(() => newWorkspaceButton().click());
    const backdrop = mount.querySelector<HTMLElement>('.ink-workspace-init-backdrop')!;
    await act(() => backdrop.click());
    expect(mount.querySelector('[role="dialog"]')).toBeNull();
    expect(useInkStore.getState().documents).toHaveLength(0);
  });

  it('computes safe FLIP transforms and skips reduced-motion transitions', () => {
    expect(computeFlipTransform({ left: 10, top: 20, width: 100, height: 50 }, { left: 0, top: 0, width: 500, height: 250 }))
      .toMatchObject({ translateX: 10, translateY: 20, scaleX: 0.2, scaleY: 0.2 });
    expect(computeFlipTransform({ left: 0, top: 0, width: 0, height: 4 }, { left: 0, top: 0, width: 1, height: 1 })).toBeNull();
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(prefersReducedMotion()).toBe(true);
    expect(triggerWorkspaceExpandTransition({ rect: { left: 0, top: 0, width: 10, height: 10 } })).toBe(false);
    expect(getWorkspaceExpandTransition()).toBeNull();
  });

  it('persists description and paper choice and forwards initial files', async () => {
    const onClose = vi.fn();
    const onAttachFiles = vi.fn(async () => undefined);
    await act(() => root.render(<WorkspaceInitMorphCard onClose={onClose} onAttachFiles={onAttachFiles} reportError={noop} />));
    const dialog = mount.querySelector('[role="dialog"]')!;
    const inputs = dialog.querySelectorAll<HTMLInputElement>('input[type="text"]');
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(inputs[0], '物理复习');
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(inputs[1], '期末重点整理');
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      [...dialog.querySelectorAll<HTMLButtonElement>('[aria-pressed]')]
        .find((button) => button.textContent?.includes('方格'))?.click();
    });
    const file = new File(['pdf'], '讲义.pdf', { type: 'application/pdf', lastModified: 7 });
    const picker = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(picker, 'files', { configurable: true, value: [file] });
    await act(() => picker.dispatchEvent(new Event('change', { bubbles: true })));
    await act(() => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await flushLibrary();
    const doc = useInkStore.getState().documents[0];
    expect(doc.title).toBe('物理复习');
    expect(doc.description).toBe('期末重点整理');
    expect(doc.paperOverride?.pattern).toBe('grid');
    expect(doc.workspace?.resources.find(({ kind }) => kind === 'canvas')?.paperOverride?.pattern).toBe('grid');
    expect(onAttachFiles).toHaveBeenCalledWith(doc.id, [file]);
    expect(onClose).toHaveBeenCalled();
  });

  it('cleans an active transition after its safety timeout', () => {
    vi.useFakeTimers();
    expect(triggerWorkspaceExpandTransition({ rect: { left: 10, top: 10, width: 20, height: 20 } })).toBe(true);
    expect(getWorkspaceExpandTransition()).not.toBeNull();
    vi.advanceTimersByTime(WORKSPACE_EXPAND_SAFETY_TIMEOUT_MS + 1);
    expect(getWorkspaceExpandTransition()).toBeNull();
    vi.useRealTimers();
  });

  it('opens a bookshelf card immediately, shows description, and renders a non-interactive overlay', async () => {
    const doc = await createStudyWorkspace('已有工作区', null, { description: '量子力学导论笔记', open: false });
    useInkStore.setState({ activeTabId: null });
    await renderLibrary();
    expect(mount.textContent).toContain('量子力学导论笔记');
    const cardButton = mount.querySelector<HTMLButtonElement>(`[aria-label="打开 ${doc.title}"]`)!;
    await act(() => cardButton.click());
    expect(useInkStore.getState().activeTabId).toBe(doc.id);
    await act(() => root.render(<WorkspaceExpandOverlay />));
    await act(() => { triggerWorkspaceExpandTransition({ rect: { left: 1, top: 2, width: 30, height: 40 } }); });
    expect(mount.querySelector<HTMLElement>('.ink-workspace-expand-overlay')?.style.pointerEvents).toBe('none');
  });

  it('publishes transition updates to subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeWorkspaceExpandTransition(listener);
    triggerWorkspaceExpandTransition({ rect: { left: 1, top: 2, width: 3, height: 4 }, sourceKind: 'card' });
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });
});
