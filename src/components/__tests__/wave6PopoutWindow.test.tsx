// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { subscribeMainPopoutLifecycle } from '../../runtime/popoutTabs';
import { buildPopoutUrl, parsePopoutParams } from '../../runtime/windowManager';
import { listAllTabs } from '../../store/dockLayout';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { MULTI_WINDOW_STORAGE_KEY, createMultiWindowSync, type MultiWindowMessage } from '../../sync/multiWindowSync';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

const noop = () => undefined;
const doc = newDocument('board', 'Wave 6 Board', 'wave6-popout-board');
const config = resolveStudyWorkspace(doc, [doc]);
const tab = listAllTabs(config.dockRoot)[0];
const params = { workspaceId: doc.id, tabId: tab.id, winId: 'popout-wave6-test', tab, sourceGroupId: config.activeGroupId };

function MainWorkspace() {
  const documents = useInkStore((state) => state.documents);
  return <CanvasInteractionProvider onOpenPdf={noop}>
    <StudyWorkspaceView doc={documents[0]} documents={documents} enablePopout />
  </CanvasInteractionProvider>;
}

function deliver(message: MultiWindowMessage) {
  const peer = createMultiWindowSync(window);
  peer.publish(message);
  window.dispatchEvent(new StorageEvent('storage', {
    key: MULTI_WINDOW_STORAGE_KEY, newValue: window.localStorage.getItem(MULTI_WINDOW_STORAGE_KEY),
  }));
}

function drag(eventType: string, dataTransfer: DataTransfer, clientX: number, clientY: number) {
  const event = new MouseEvent(eventType, { bubbles: true, cancelable: true, clientX, clientY });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  return event;
}

describe('Wave 6 independent windows', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    await inkDb.documents.put({ ...doc, workspace: config });
    await useInkStore.getState().hydrateFromDb();
    useInkStore.setState({ documents: [{ ...doc, workspace: config }], libraryReady: true });
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    mount.remove();
    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('detaches the final tab, focuses its existing window and restores it once', async () => {
    const focus = vi.fn();
    const open = vi.spyOn(window, 'open').mockReturnValue({ focus, closed: false } as unknown as Window);
    const unsubscribe = subscribeMainPopoutLifecycle();
    try {
      await act(() => root.render(<MainWorkspace />));
      await act(async () => {
        mount.querySelector<HTMLButtonElement>('[data-testid="dock-tab-popout"]')!.click();
        await flushLibrary();
      });
      expect(mount.querySelector('[data-dock-tab-button]')).toBeNull();
      expect(mount.textContent).toContain('收回主窗口');
      const popup = parsePopoutParams(String(open.mock.calls[0][0]))!;
      expect(popup.tab).toMatchObject({ id: tab.id, kind: 'canvas' });
      const buttons = Array.from(mount.querySelectorAll('button'));
      await act(() => buttons.find((button) => button.textContent === '聚焦独立窗口')!.click());
      expect(open).toHaveBeenCalledTimes(1);
      expect(focus).toHaveBeenCalledTimes(2);
      await act(async () => {
        const returned = { workspaceId: doc.id, winId: popup.winId, tab, sourceGroupId: config.activeGroupId };
        deliver({ type: 'tab-merge-back', ...returned });
        deliver({ type: 'popout-closed', ...returned });
        await vi.waitFor(() => expect(listAllTabs(useInkStore.getState().documents[0].workspace!.dockRoot!)).toHaveLength(1));
      });
      expect(mount.querySelectorAll('[data-dock-tab-button]')).toHaveLength(1);
      expect(mount.textContent).not.toContain('收回主窗口');
    } finally { unsubscribe(); }
  });

  it('keeps the tab on blocked popups and only tries edge drags with no drop target', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await act(() => root.render(<MainWorkspace />));
    const tabElement = mount.querySelector<HTMLElement>('[data-dock-tab-id]')!;
    const data = new Map<string, string>();
    const transfer = {
      dropEffect: 'none', effectAllowed: 'move',
      get types() { return [...data.keys()]; },
      setData: (key: string, value: string) => data.set(key, value),
      getData: (key: string) => data.get(key) ?? '',
    } as unknown as DataTransfer;
    await act(() => {
      tabElement.dispatchEvent(drag('dragstart', transfer, 2, 2));
      tabElement.dispatchEvent(drag('dragend', transfer, 2, 2));
    });
    expect(open).not.toHaveBeenCalled();
    await act(async () => {
      tabElement.dispatchEvent(drag('dragstart', transfer, 2, 2));
      tabElement.dispatchEvent(drag('dragend', transfer, window.innerWidth + 30, 2));
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(mount.querySelector('[data-dock-tab-button]')).not.toBeNull();
  });

  it('opens the standalone canvas from the URL and flushes before sending an explicit return', async () => {
    window.history.replaceState(null, '', buildPopoutUrl(params));
    const close = vi.spyOn(window, 'close').mockImplementation(noop);
    const publish = vi.spyOn((await import('../../sync/multiWindowSync')).multiWindowSync, 'publish');
    const flush = vi.fn(async () => undefined);
    const originalFlush = useInkStore.getState().flushPersistence;
    useInkStore.setState({ flushPersistence: flush });
    try {
      await act(async () => {
        await import('../../canvas/InkCanvas');
        root.render(<App />);
      });
      expect(mount.querySelector('.ink-popout-header')?.textContent).toContain('素幅');
      expect(mount.querySelector('.ink-popout-tab-title')?.textContent).toBe('全局画布');
      expect(mount.querySelector('.ink-popout-pane .ink-canvas')).not.toBeNull();
      expect(mount.querySelector('.study-dock-tab-list')).toBeNull();
      await act(async () => mount.querySelector<HTMLButtonElement>('.ink-popout-tools button.ink-popout-button')!.click());
      const mergeIndex = publish.mock.calls.findIndex(([message]) => message.type === 'tab-merge-back');
      expect(mergeIndex).toBeGreaterThanOrEqual(0);
      expect(flush.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[mergeIndex]);
      expect(close).toHaveBeenCalledOnce();
      await act(() => window.dispatchEvent(new Event('beforeunload')));
      expect(publish.mock.calls.some(([message]) => message.type === 'popout-closed')).toBe(false);
    } finally { useInkStore.setState({ flushPersistence: originalFlush }); }
  });

  it('announces a regular browser close once across beforeunload and pagehide', async () => {
    window.history.replaceState(null, '', buildPopoutUrl(params));
    const publish = vi.spyOn((await import('../../sync/multiWindowSync')).multiWindowSync, 'publish');
    await act(() => root.render(<App />));
    await act(() => {
      window.dispatchEvent(new Event('beforeunload'));
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(publish.mock.calls.filter(([message]) => message.type === 'popout-closed')).toEqual([[{
      type: 'popout-closed', workspaceId: doc.id, winId: params.winId, tab, sourceGroupId: params.sourceGroupId,
    }]]);
  });

  it('opens a legacy document notes URL as a global canvas', async () => {
    const pdf = newDocument('pdf', 'Legacy Notes.pdf', 'wave6-legacy-reader');
    const global = resolveStudyWorkspace(pdf, []);
    const tab = { id: 'legacy-notes', kind: 'companion-notes', docId: pdf.id, scope: 'doc' } as const;
    const targetId = `pdf-scratch-doc:${pdf.id}` as const;
    const workspace = { ...global, resources: global.resources.map((resource) => resource.kind === 'canvas'
      ? { ...resource, legacyTargetId: targetId } : resource) };
    window.history.replaceState(null, '', buildPopoutUrl({ ...params, workspaceId: pdf.id, tabId: tab.id, tab }));
    await act(async () => {
      await import('../../canvas/InkCanvas');
      useInkStore.setState({ documents: [{ ...pdf, workspace }] });
      root.render(<App />);
    });
    const header = mount.querySelector('.ink-popout-header')!;
    expect(header.textContent).toContain('全局画布');
    expect(header.textContent).not.toContain(pdf.title);
    expect(header.querySelector('.companion-notes-header, select')).toBeNull();
    expect(mount.querySelector('.ink-popout-pane .ink-canvas')?.getAttribute('data-target-id')).toBe(targetId);
  });

  it('switches a popped-out companion canvas on remote page changes and keeps its pinned page', async () => {
    const pdf = { ...newDocument('pdf', 'Follow.pdf', 'wave6-follow-reader'), pageCount: 12 };
    await inkDb.documents.put(pdf);
    const companion = { id: 'follow-companion', kind: 'companion-notes', docId: pdf.id, followMode: 'follow' } as const;
    window.history.replaceState(null, '', buildPopoutUrl({ ...params, workspaceId: pdf.id, tabId: companion.id, tab: companion }));
    await act(async () => {
      await import('../../canvas/InkCanvas');
      useInkStore.setState({ documents: [pdf] });
      root.render(<App />);
    });
    expect(mount.textContent).toContain('跟随 P.1');
    await act(() => deliver({ type: 'pdf-page-sync', workspaceId: pdf.id, docId: pdf.id, pageNumber: 5, sourceTabId: 'pdf-tab' }));
    expect(mount.textContent).toContain('跟随 P.5');
    expect(mount.querySelector('[data-target-id="pdf-scratch-page:wave6-follow-reader:5"]')).not.toBeNull();
    const pin = mount.querySelector<HTMLButtonElement>('button.scratchpad-page-pin')!;
    await act(() => pin.click());
    await act(() => deliver({ type: 'pdf-page-sync', workspaceId: pdf.id, docId: pdf.id, pageNumber: 9, sourceTabId: 'pdf-tab' }));
    expect(mount.textContent).toContain('固定 P.5');
    expect(mount.querySelector('[data-target-id="pdf-scratch-page:wave6-follow-reader:5"]')).not.toBeNull();
  });
});
