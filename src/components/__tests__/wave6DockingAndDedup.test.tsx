// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { act, memo, Profiler, StrictMode, useContext, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { CanvasPaneOffscreenContext } from '../../canvas/canvasPaneVisibility';
import { inkDb } from '../../db/inkDb';
import { loadPdf } from '../../pdf/pdfLoader';
import { listAllGroups } from '../../store/dockLayout';
import { useCollabStore } from '../../store/collabStore';
import * as library from '../../store/library';
import { dropDockResource, dropDockTab, flushLibrary, focusDockGroup, initializeLibrary, newDocument, openDockTarget } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { addResourceToConfig, createNamedCanvasResource, resolveStudyWorkspace } from '../../store/workspaceModel';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

const onInkCommit = vi.hoisted(() => vi.fn());
const paneVisibility = new Map<string, boolean>();
vi.mock('../../pdf/pdfLoader', () => ({ loadPdf: vi.fn() }));
vi.mock('../../canvas/InkCanvas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../canvas/InkCanvas')>();
  const InkCanvas = memo(function ProfiledInkCanvas(props: ComponentProps<typeof actual.InkCanvas>) {
    paneVisibility.set(props.targetId, useContext(CanvasPaneOffscreenContext));
    return <Profiler id={props.targetId} onRender={onInkCommit}><actual.InkCanvas {...props} /></Profiler>;
  });
  return { ...actual, InkCanvas };
});

const workspaceId = 'wave6-reader';
const filename = `${'非常长的研究材料'.repeat(12)}.pdf`;
const topicId = 'topic';
const globalId = `canvas:${workspaceId}`;
const companionId = `companion:${workspaceId}`;
const docxId = 'practice';
const topicTarget = `workspace-canvas:${workspaceId}:${topicId}` as const;
const noteTarget = `pdf-scratch-page:${workspaceId}:18` as const;
const legacyTarget = `pdf-scratch-doc:${workspaceId}` as const;
const noop = () => undefined;

function Harness({ readOnly = false }: { readOnly?: boolean } = {}) {
  const documents = useInkStore((state) => state.documents);
  return <CanvasInteractionProvider onOpenPdf={noop}>
    <StudyWorkspaceView doc={documents.find(({ id }) => id === workspaceId)!} documents={documents} readOnly={readOnly} />
  </CanvasInteractionProvider>;
}

function drag(type: string, transfer: DataTransfer, x: number, y: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  return event;
}

function dragTransfer() {
  const data = new Map<string, string>();
  return {
    effectAllowed: 'all', dropEffect: 'move',
    get types() { return [...data.keys()]; },
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
  } as unknown as DataTransfer;
}

describe('Wave 6 docking UI', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    paneVisibility.clear();
    useInkStore.setState(useInkStore.getInitialState(), true);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const pdf = newDocument('pdf', filename, workspaceId);
    pdf.pageCount = 24;
    pdf.readingState.page = 18;
    const docx = { ...newDocument('docx', '习题.docx', docxId), parentWorkspaceId: workspaceId };
    const topic = createNamedCanvasResource(workspaceId, '专题推导', 1, topicId);
    const workspace = addResourceToConfig(resolveStudyWorkspace(pdf, [docx]), topic);
    const documents = [{ ...pdf, workspace }, docx];
    await inkDb.open();
    await inkDb.documents.bulkPut(documents);
    useInkStore.setState({ documents });
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
    await act(() => root.render(<Harness />));
  });

  afterEach(async () => {
    await act(() => root.unmount());
    useCollabStore.setState(useCollabStore.getInitialState(), true);
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const groups = () => [...mount.querySelectorAll<HTMLElement>('[data-dock-group-id]')];
  const row = (resourceId: string) => mount.querySelector<HTMLElement>(`[data-workspace-resource="${resourceId}"]`)!;
  const saved = () => useInkStore.getState().documents[0].workspace!;

  it('invalidates pending dock opens even when returning to the same presenter and target', async () => {
    const pending: Array<{ current: () => boolean; resolve: (group: string) => void }> = [];
    vi.spyOn(library, 'openDockTarget').mockImplementation((_workspace, _target, _pane, options) =>
      new Promise<string>((resolve) => pending.push({ current: options!.isCurrent!, resolve })));
    const follow = (clientId: string) => act(() => {
      useCollabStore.setState({ workspaceId, followingClientId: clientId,
        participants: [{ clientId, nickname: clientId, role: 'guest', color: '#327751' }],
        followedViewport: { type: 'viewport', activeTargetId: topicTarget, viewport: { x: 0, y: 0, zoom: 1 }, clientId, ts: 1 },
      });
    });
    await follow('a');
    const border = mount.querySelector<HTMLElement>('[data-testid="follow-border"]')!;
    expect(border.style.getPropertyValue('--collab-color')).toBe('#327751');
    await act(() => { row(topicId).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
    expect(useCollabStore.getState()).toMatchObject({ followingClientId: 'a', followPaused: false });
    await follow('b');
    await follow('a');
    expect(pending.map((request) => request.current())).toEqual([false, false, true]);
    await act(async () => { for (const request of pending.reverse()) request.resolve('group'); });
    await act(() => useCollabStore.getState().pauseFollow());
    expect(pending.every((request) => !request.current())).toBe(true);
  });

  it('keeps a view-only guest dock layout in its share-scoped session override', async () => {
    const ownerRoot = saved().dockRoot;
    await act(() => useCollabStore.setState({ mode: 'guest', workspaceId, shareToken: 'view-layout-share', permission: 'view' }));
    await act(() => root.render(<Harness readOnly />));
    expect(mount.querySelector('[aria-label="向右拆分"]')).not.toBeNull();
    expect(row(topicId).querySelector('[aria-label="重命名资料"]')).toBeNull();

    await act(async () => { row(topicId).querySelector('button')!.click(); await flushLibrary(); });
    expect(saved().dockRoot).toEqual(ownerRoot);
    const split = mount.querySelector<HTMLButtonElement>('[aria-label="向下拆分"]')!;
    await act(async () => { split.click(); await flushLibrary(); });
    expect(groups()).toHaveLength(2);
    expect(saved().dockRoot).toEqual(ownerRoot);
    const key = `inkos:guest-dock:view-layout-share:${workspaceId}`;
    expect(JSON.parse(window.sessionStorage.getItem(key) ?? 'null').dockRoot.type).toBe('split');
    const reset = [...mount.querySelectorAll<HTMLButtonElement>('button')].find(({ textContent }) => textContent === '恢复房主排版');
    expect(reset).toBeDefined();
    await act(() => reset!.click());
    expect(groups()).toHaveLength(1);
    expect(saved().dockRoot).toEqual(ownerRoot);
    expect(window.sessionStorage.getItem(key)).toBeNull();
  });

  it('pauses only out-of-view unfocused ink panes and resumes them without remounting', async () => {
    const observations = new Map<Element, (isIntersecting: boolean) => void>();
    vi.stubGlobal('IntersectionObserver', class {
      private element?: Element;

      constructor(private callback: IntersectionObserverCallback) {}

      observe(element: Element) {
        this.element = element;
        observations.set(element, (isIntersecting) => this.callback(
          [{ target: element, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver,
        ));
      }

      disconnect() {
        if (this.element) observations.delete(this.element);
      }
    });

    await openFromMenu(topicId);
    const topicGroup = groups()[0];
    await act(async () => {
      await dropDockResource(workspaceId, topicGroup.dataset.dockGroupId!, 'right', globalId);
      await flushLibrary();
    });
    const globalTarget = `workspace-canvas:${workspaceId}:${globalId}`;
    const globalGroup = groups()[1];
    const topicCanvas = topicGroup.querySelector('.ink-canvas');
    const topicIntersection = observations.get(topicGroup.querySelector('.study-pane-content')!)!;
    const globalIntersection = observations.get(globalGroup.querySelector('.study-pane-content')!)!;
    expect(globalGroup.dataset.focused).toBe('true');
    expect(paneVisibility.get(topicTarget)).toBe(false);
    expect(paneVisibility.get(globalTarget)).toBe(false);

    await act(() => { topicIntersection(false); globalIntersection(false); });
    expect(paneVisibility.get(topicTarget)).toBe(true);
    expect(paneVisibility.get(globalTarget)).toBe(false);

    await act(() => topicIntersection(true));
    expect(paneVisibility.get(topicTarget)).toBe(false);
    expect(topicGroup.querySelector('.ink-canvas')).toBe(topicCanvas);

    await act(async () => {
      await focusDockGroup(workspaceId, topicGroup.dataset.dockGroupId!);
      await flushLibrary();
    });
    expect(paneVisibility.get(globalTarget)).toBe(true);
  });

  it('reloads PDF bytes from local storage after the PDF tab becomes hidden', async () => {
    const sha256 = 'local-reader-source';
    const readBytes = vi.fn(async () => new ArrayBuffer(8));
    vi.spyOn(inkDb.blobs, 'get').mockResolvedValue({ sha256, blob: { arrayBuffer: readBytes } as unknown as Blob });
    vi.mocked(loadPdf).mockImplementation(() => ({
      promise: Promise.reject(new Error('Unreadable PDF')), destroy: async () => undefined,
    }) as ReturnType<typeof loadPdf>);
    await act(async () => {
      await import('../../pdf/PdfWorkspace');
      await inkDb.documents.update(workspaceId, { sourceSha256: sha256 });
      useInkStore.setState(({ documents: [pdf, ...rest] }) => ({ documents: [{ ...pdf, sourceSha256: sha256 }, ...rest] }));
      root.render(<StrictMode><Harness /></StrictMode>);
    });
    expect(readBytes).toHaveBeenCalledTimes(1);

    await openFromMenu(topicId);
    await act(async () => {
      groups()[0].querySelector<HTMLButtonElement>('[data-dock-tab-kind="pdf"] [data-dock-tab-button]')!.click();
      await flushLibrary();
    });
    expect(readBytes).toHaveBeenCalledTimes(2);
  });

  it('keeps the mounted PDF ink surface isolated while changing a neighboring tab and resizing', async () => {
    await openFromMenu(topicId);
    await openFromMenu(companionId);
    const group = listAllGroups(saved().dockRoot!)[0];
    const pdfTab = group.tabs.find(({ kind }) => kind === 'pdf')!;
    await act(async () => {
      await dropDockTab(workspaceId, group.id, 'right', pdfTab.id, group.id);
      await flushLibrary();
    });
    await act(async () => {
      groups()[0].querySelector<HTMLButtonElement>('[data-dock-tab-kind="companion-notes"] [data-dock-tab-button]')!.click();
      await flushLibrary();
    });
    const target = `pdf-page:${workspaceId}:1` as const;
    const source = { id: workspaceId, name: filename, bytes: new Uint8Array() };
    const pdf = {
      numPages: 1,
      getPage: async () => ({
        getViewport: ({ scale }: { scale: number }) => ({ width: 500 * scale, height: 400 * scale }),
        render: () => ({ promise: Promise.resolve(), cancel: noop }),
        cleanup: noop,
      }),
    } as unknown as PDFDocumentProxy;
    vi.mocked(loadPdf).mockReturnValue({ promise: Promise.resolve(pdf), destroy: async () => undefined } as ReturnType<typeof loadPdf>);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,AA==');
    function LoadedWorkspace() {
      const documents = useInkStore((state) => state.documents);
      return <CanvasInteractionProvider onOpenPdf={noop}>
        <StudyWorkspaceView doc={documents[0]} documents={documents} preloadedSource={source} />
      </CanvasInteractionProvider>;
    }
    await act(async () => {
      useInkStore.setState(({ documents }) => ({
        documents: documents.map((doc) => doc.id === workspaceId
          ? { ...doc, sourceSha256: 'loaded-reader', pageCount: 1, readingState: { ...doc.readingState, page: 1 } } : doc),
      }));
      await Promise.all([import('../../pdf/PdfWorkspace'), import('../../canvas/InkCanvas')]);
      root.render(<LoadedWorkspace />);
    });
    const pane = groups()[1];
    expect(pane.querySelector('.pdf-ink-lazy-placeholder')).not.toBeNull();
    const note = {
      id: 'mounted-ink', targetId: target, x: 20, y: 20, width: 60, height: 40, content: 'Ink',
      collapsed: false, createdAt: 1, updatedAt: 1,
    };
    await act(() => useInkStore.setState({ notesByTarget: { [target]: [note] } }));
    const ink = pane.querySelector('.ink-canvas');
    expect(ink).not.toBeNull();
    expect(onInkCommit.mock.calls.some(([id]) => id === target)).toBe(true);
    onInkCommit.mockClear();

    await act(async () => {
      groups()[0].querySelector<HTMLButtonElement>('[data-dock-tab-kind="canvas"] [data-dock-tab-button]')!.click();
      await flushLibrary();
    });
    const grid = mount.querySelector<HTMLElement>('.study-pane-grid')!;
    vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 400));
    const divider = grid.querySelector<HTMLElement>('[data-dock-direction="horizontal"]')!;
    const pointer = (type: string, clientX: number) => new PointerEvent(type, { bubbles: true, button: 0, pointerId: 7, clientX });
    await act(async () => {
      divider.dispatchEvent(pointer('pointerdown', 400));
      divider.dispatchEvent(pointer('pointermove', 480));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    await act(async () => {
      divider.dispatchEvent(pointer('pointerup', 480));
      await flushLibrary();
    });
    expect(groups()[1]).toBe(pane);
    expect(pane.querySelector('.ink-canvas')).toBe(ink);
    expect(onInkCommit.mock.calls.filter(([id]) => id === target)).toHaveLength(0);
  });

  async function openFromMenu(resourceId: string, group = groups()[0]) {
    await act(() => group.querySelector<HTMLButtonElement>('button[aria-label="打开标签"]')!.click());
    const menu = document.querySelector('[role="menu"][aria-label="打开标签"]')!;
    expect([...menu.querySelectorAll<HTMLElement>('[data-dock-resource-id]')].map((item) => item.dataset.dockResourceId).sort())
      .toEqual([workspaceId, docxId, companionId, topicId, globalId].sort());
    await act(async () => {
      menu.querySelector<HTMLButtonElement>(`[data-dock-resource-id="${resourceId}"]`)!.click();
      await flushLibrary();
    });
  }

  it('opens unique canvas and companion tabs with a bound filename and page follow or pin', async () => {
    expect([...mount.querySelectorAll<HTMLElement>('[data-workspace-resource]')].map((item) => item.dataset.workspaceResource).sort())
      .toEqual([workspaceId, docxId, companionId, topicId, globalId].sort());
    expect(row(companionId).dataset.dockResourceKind).toBe('companion-notes');
    expect(row(topicId).dataset.dockResourceKind).toBe('canvas');
    expect(row(globalId).querySelector('.workspace-explorer-label')?.textContent).toBe('全局画布');
    await openFromMenu(topicId);
    await openFromMenu(companionId);
    await openFromMenu(companionId);
    const group = groups()[0];
    expect(group.querySelectorAll('[data-dock-tab-button]')).toHaveLength(4);
    expect(group.querySelector('[data-dock-tab-button][aria-current="page"]')?.textContent).toContain('随页笔记');
    expect(group.querySelector('.companion-notes-header')?.querySelector('select, option')).toBeNull();
    expect(group.textContent).not.toContain('本页笔记');
    const bound = group.querySelector<HTMLElement>('.companion-notes-document')!;
    expect(bound.title).toBe(filename);
    expect(bound.classList.contains('truncate')).toBe(true);

    const pin = group.querySelector<HTMLButtonElement>('.companion-notes-header button')!;
    expect(pin.textContent).toContain('跟随 P.18');
    await act(async () => { pin.click(); await flushLibrary(); });
    expect(pin.textContent).toContain('固定 P.18');
    expect(pin.getAttribute('aria-pressed')).toBe('true');
    await act(async () => { await openDockTarget(workspaceId, noteTarget); await import('../../canvas/InkCanvas'); });
    expect(group.querySelector('.ink-canvas')?.getAttribute('data-target-id')).toBe(noteTarget);
    await act(async () => { await openDockTarget(workspaceId, topicTarget); });
    expect(group.querySelector('.ink-canvas')?.getAttribute('data-target-id')).toBe(topicTarget);
    expect(group.querySelector('[data-dock-tab-button][aria-current="page"]')?.textContent).toContain('专题推导');
  });

  it('renders a migrated document tab as a workspace canvas and writes to its original target', async () => {
    const group = listAllGroups(saved().dockRoot!)[0];
    const workspace = { ...saved(), dockRoot: { ...group, activeTabId: 'legacy-notes', tabs: [
      ...group.tabs, { id: 'legacy-notes', kind: 'companion-notes' as const, scope: 'doc' as const, docId: workspaceId },
    ] } };
    await inkDb.documents.update(workspaceId, { workspace });
    await inkDb.notes.put({ id: 'existing-note', targetId: legacyTarget, x: 0, y: 0, width: 120, height: 70,
      content: 'Existing workspace note', collapsed: false, createdAt: 1, updatedAt: 1 });
    await act(async () => {
      await initializeLibrary();
      await useInkStore.getState().hydrateWorkspace(workspaceId);
      await import('../../canvas/InkCanvas');
    });
    const active = groups()[0].querySelector('[data-dock-tab-button][aria-current="page"]')!;
    expect(active.textContent).toContain('全局画布');
    expect(groups()[0].querySelector('.companion-notes-header, .companion-notes-document, select')).toBeNull();
    const canvas = groups()[0].querySelector<HTMLElement>('.ink-canvas')!;
    expect(canvas.dataset.targetId).toBe(legacyTarget);
    expect(canvas.textContent).toContain('Existing workspace note');
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    await act(() => {
      for (const type of ['pointerdown', 'pointerup']) {
        canvas.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse',
          buttons: type === 'pointerdown' ? 1 : 0, clientX: 200, clientY: 150, pressure: .5 }));
      }
    });
    await useInkStore.getState().flushPersistence();
    expect(await inkDb.strokes.where('targetId').equals(legacyTarget).count()).toBe(1);
    expect(await inkDb.notes.get('existing-note')).toMatchObject({ targetId: legacyTarget });
  });

  it('previews each docking side, then splits and merges with an actual Explorer drag payload', async () => {
    const transfer = dragTransfer();
    await act(() => row(topicId).dispatchEvent(drag('dragstart', transfer, 0, 0)));
    const body = groups()[0].querySelector<HTMLElement>('.study-dock-body')!;
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
    for (const [zone, x, y, label] of [
      ['center', 200, 150, '合并到标签组'], ['top', 200, 20, '向上拆分'], ['bottom', 200, 280, '向下拆分'],
      ['left', 20, 150, '向左拆分'], ['right', 380, 150, '向右拆分'],
    ] as const) {
      await act(() => body.dispatchEvent(drag('dragover', transfer, x, y)));
      expect(body.querySelector(`[data-dock-zone="${zone}"]`)?.textContent).toContain(label);
    }
    await act(async () => { body.dispatchEvent(drag('drop', transfer, 380, 150)); await flushLibrary(); });
    expect(saved().dockRoot).toMatchObject({ type: 'split', direction: 'horizontal' });
    expect(groups()).toHaveLength(2);
    expect(groups()[0].querySelector('.study-dock-body')).toBe(body);
    expect(groups()[1].querySelector('[data-dock-tab-button][aria-current="page"]')?.textContent).toContain('专题推导');

    const move = dragTransfer();
    await act(() => groups()[1].querySelector('[data-dock-tab-id]')!.dispatchEvent(drag('dragstart', move, 0, 0)));
    await act(() => body.dispatchEvent(drag('dragover', move, 200, 150)));
    expect(body.querySelector('[data-dock-zone="center"]')?.textContent).toContain('合并到标签组');
    await act(async () => { body.dispatchEvent(drag('drop', move, 200, 150)); await flushLibrary(); });
    expect(groups()).toHaveLength(1);
    expect(groups()[0].querySelector('.study-dock-body')).toBe(body);
    expect(listAllGroups(saved().dockRoot!)[0].tabs.map(({ kind }) => kind)).toEqual(['pdf', 'canvas', 'canvas']);
  });

  it('inserts tabs at the indicated strip position and preserves a pane while resizing and collapsing', async () => {
    await openFromMenu(topicId);
    await openFromMenu(docxId);
    const group = groups()[0];
    const strip = group.querySelector<HTMLElement>('.study-dock-tab-list')!;
    const tabs = [...strip.querySelectorAll<HTMLElement>('[data-dock-tab-id]')];
    tabs.forEach((tab, index) => vi.spyOn(tab, 'getBoundingClientRect').mockReturnValue(new DOMRect(index * 100, 0, 100, 30)));
    const transfer = dragTransfer();
    await act(() => tabs[3].dispatchEvent(drag('dragstart', transfer, 350, 10)));
    await act(() => strip.dispatchEvent(drag('dragover', transfer, 25, 10)));
    expect(strip.dataset.dockInsertionIndex).toBe('0');
    expect(tabs[0].dataset.insertBefore).toBe('true');
    await act(async () => { strip.dispatchEvent(drag('drop', transfer, 25, 10)); await flushLibrary(); });
    expect([...strip.querySelectorAll<HTMLElement>('[data-dock-tab-kind]')].map((tab) => tab.dataset.dockTabKind)).toEqual(['docx', 'pdf', 'canvas', 'canvas']);

    const capsule = group.querySelector<HTMLElement>('.pane-tab-capsule')!;
    const tailTransfer = dragTransfer();
    await act(() => tabs[3].dispatchEvent(drag('dragstart', tailTransfer, 25, 10)));
    await act(() => capsule.dispatchEvent(drag('dragover', tailTransfer, 402, 10)));
    expect(strip.dataset.dockInsertionIndex).toBe('4');
    expect(strip.querySelector('.study-dock-tab-insert-tail')).not.toBeNull();
    await act(async () => { capsule.dispatchEvent(drag('drop', tailTransfer, 402, 10)); await flushLibrary(); });
    expect([...strip.querySelectorAll<HTMLElement>('[data-dock-tab-kind]')].map((tab) => tab.dataset.dockTabKind)).toEqual(['pdf', 'canvas', 'canvas', 'docx']);
    expect(strip.querySelector('.study-dock-tab-insert-tail')).toBeNull();

    await act(async () => { group.querySelector<HTMLButtonElement>('button[aria-label="向下拆分"]')!.click(); await flushLibrary(); });
    const grid = mount.querySelector<HTMLElement>('.study-pane-grid')!;
    vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 400));
    const divider = grid.querySelector<HTMLElement>('[data-dock-split-id][data-dock-direction="vertical"]')!;
    const capture = vi.fn();
    Object.assign(divider, { setPointerCapture: capture, hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    const pointer = (type: string, clientY: number) => new PointerEvent(type, { bubbles: true, button: 0, pointerId: 5, clientY });
    await act(async () => {
      divider.dispatchEvent(pointer('pointerdown', 200));
      divider.dispatchEvent(pointer('pointermove', 390));
      divider.dispatchEvent(pointer('pointerup', 390));
      await flushLibrary();
    });
    expect(capture).toHaveBeenCalledExactlyOnceWith(5);
    expect(saved().dockRoot).toMatchObject({ type: 'split', direction: 'vertical', sizes: [88, 12] });
    expect(groups()[0]).toBe(group);
    await act(async () => { groups()[1].querySelector<HTMLButtonElement>('.study-dock-tab-close')!.click(); await flushLibrary(); });
    expect(groups()).toEqual([group]);
    expect(saved().dockRoot?.type).toBe('group');
  });

  it('follows a SpatialLink from a topic canvas to a closed companion tab and back', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    const bbox = { minX: 20, minY: 40, maxX: 80, maxY: 100 };
    await act(() => useInkStore.setState({ spatialLinks: [{ id: 'topic-to-notes', workspaceId, kind: 'link', createdAt: 1,
      from: { docId: workspaceId, targetId: topicTarget, bbox, kind: 'canvas-selection' },
      to: { docId: workspaceId, targetId: noteTarget, bbox, kind: 'canvas-selection' },
    }] }));
    await openFromMenu(topicId);
    await act(async () => { await import('../../canvas/InkCanvas'); });
    const badge = () => groups()[0].querySelector<HTMLElement>('[data-spatial-link-badge]')!;
    expect(badge()).toBeTruthy();
    await act(async () => { badge().click(); await flushLibrary(); });
    expect(groups()[0].querySelector('.ink-canvas')?.getAttribute('data-target-id')).toBe(noteTarget);
    expect(groups()[0].querySelector('.companion-notes-header')?.textContent).toContain('固定 P.18');
    expect(groups()[0].querySelector('.ink-search-focus')).not.toBeNull();
    expect(badge()).toBeTruthy();
    await act(async () => { badge().click(); await flushLibrary(); });
    expect(groups()[0].querySelector('.ink-canvas')?.getAttribute('data-target-id')).toBe(topicTarget);
    expect(groups()[0].querySelectorAll('[data-dock-tab-button]')).toHaveLength(4);
  });
});
