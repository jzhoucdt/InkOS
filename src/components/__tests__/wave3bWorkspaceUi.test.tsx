// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { loadPdf } from '../../pdf/pdfLoader';
import { DOC_REF_MIME } from '../../store/docRefCards';
import { createDockGroup } from '../../store/dockLayout';
import { createStudyWorkspace, flushLibrary, initializeLibrary, newDocument, showLibrary, updateDocument, updateReadingState } from '../../store/library';
import { listWorkspaceSnapshots, loadWorkspaceSnapshot } from '../../store/timeMachine';
import { buildToolWheelFromStore } from '../../store/toolSets';
import { useInkStore } from '../../store/useInkStore';
import { addResourceToConfig, createNamedCanvasResource, resolveCanvasTargetId, resolveDefaultWorkspaceCanvas, resolveStudyWorkspace, switchLayoutPreset } from '../../store/workspaceModel';
import * as sessionHandoff from '../../sync/sessionHandoff';
import { WorkspacePullPreview } from '../../sync/workspaceSyncUiState';
import type { InkDocument, MultiPaneRatios } from '../../types/ink';
import { AboutModal, libraries } from '../AboutModal';
import { CommandPalette } from '../CommandPalette';
import { LibraryView } from '../LibraryView';
import { RadialPenWheel } from '../RadialPenWheel';
import { StudyWorkspaceView } from '../StudyWorkspaceView';
import { TopBar } from '../TopBar';
import { WORKSPACE_RESOURCE_MIME } from '../WorkspaceExplorer';

vi.mock('../../pdf/pdfLoader', () => ({ loadPdf: vi.fn() }));

const noop = () => undefined;
const readerId = 'study-reader';
const readerSource = { id: readerId, name: '讲义.pdf', bytes: new Uint8Array() };
const topicTarget = `workspace-canvas:${readerId}:derivation` as const;
const workspaceRatios: MultiPaneRatios = {
  'split-2': [0.6, 0.4], 'split-3-t': { leftWidth: 0.55, leftTopHeight: 0.65 }, 'split-3-col': [0.5, 0.25, 0.25],
};

function readerWorkspace(patch: Partial<InkDocument> = {}, children: InkDocument[] = []): InkDocument {
  const doc = { ...newDocument('pdf', readerSource.name, readerId), sourceSha256: 'reader-fixture', pageCount: 3, ...patch };
  const canvas = createNamedCanvasResource(doc.id, '公式推导', 1, 'derivation');
  const workspace = addResourceToConfig(resolveStudyWorkspace(doc, children), canvas);
  return { ...doc, workspace: { ...workspace, ratios: workspaceRatios } };
}

function WorkspaceEditor({ withTopBar, onAttachFiles }: {
  withTopBar?: boolean;
  onAttachFiles?: React.ComponentProps<typeof StudyWorkspaceView>['onAttachFiles'];
}) {
  const documents = useInkStore((state) => state.documents);
  const doc = documents.find(({ id }) => id === readerId)!;
  return <>
    {withTopBar && <TopBar document={doc} zoom={1} historyTarget={topicTarget} onZoomChange={noop}
      onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop}
      onAbout={noop} onExport={noop} onCommand={noop} onScratchpad={noop} />}
    <StudyWorkspaceView doc={doc} documents={documents} preloadedSource={readerSource} onAttachFiles={onAttachFiles} />
  </>;
}

function dragEvent(type: 'dragstart' | 'dragover' | 'drop', dataTransfer: Partial<DataTransfer>, x = 0, y = 0, altKey = false) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, altKey });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  return event;
}

function folderTransfer(...folders: [name: string, file: File][]) {
  const captures = folders.map(([name, file]) => vi.fn(() => ({
    name, isDirectory: true, isFile: false,
    createReader() {
      const readEntries = vi.fn<(resolve: (entries: unknown[]) => void) => void>()
        .mockImplementationOnce((resolve) => resolve([{ name: file.name, isFile: true, file: (receive: (value: File) => void) => receive(file) }]))
        .mockImplementation((resolve) => resolve([]));
      return { readEntries };
    },
  })));
  return {
    captures,
    transfer: {
      types: ['Files'],
      files: folders.map(([name]) => new File([], name)) as unknown as FileList,
      items: captures.map((webkitGetAsEntry) => ({ kind: 'file', webkitGetAsEntry })) as unknown as DataTransferItemList,
    },
  };
}

function clickPoint(element: HTMLElement, x: number, y: number) {
  for (const [type, buttons] of [['pointerdown', 1], ['pointerup', 0]] as const) {
    element.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, button: 0, buttons, pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y,
    }));
  }
}

function TimeMachineWorkspace({ workspaceId }: { workspaceId: string }) {
  const documents = useInkStore((state) => state.documents);
  const doc = documents.find(({ id }) => id === workspaceId)!;
  const { status } = useCanvasInteraction();
  return <>
    <TopBar document={doc} zoom={1} historyTarget={`board:${workspaceId}`}
      onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop} onAbout={noop}
      onExport={noop} onCommand={noop} onScratchpad={noop} />
    <StudyWorkspaceView doc={doc} documents={documents} />
    <output>{status}</output>
  </>;
}

function ReaderToolbar({ id }: { id: string }) {
  const documents = useInkStore((state) => state.documents);
  const doc = documents.find((entry) => entry.id === readerId)!;
  return <TopBar document={doc} activeReader={documents.find((entry) => entry.id === id)} zoom={1} historyTarget={topicTarget}
    onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop}
    onAbout={noop} onExport={noop} onCommand={noop} onScratchpad={noop} />;
}

describe('Wave 3B workspace UI', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let addedDialogMethods: string[];

  beforeEach(async () => {
    document.documentElement.lang = 'zh-CN';
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    addedDialogMethods = [];
    const dialogPrototype = HTMLDialogElement.prototype;
    for (const [method, open] of [['showModal', true], ['close', false]] as const) {
      if (method in dialogPrototype) continue;
      Object.defineProperty(dialogPrototype, method, { configurable: true, value(this: HTMLDialogElement) { this.open = open; } });
      addedDialogMethods.push(method);
    }
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,AA==');
    const pdf = {
      numPages: 3,
      getPage: async () => ({
        getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
        render: () => ({ promise: Promise.resolve(), cancel: noop }),
        cleanup: noop,
      }),
    } as unknown as PDFDocumentProxy;
    vi.mocked(loadPdf).mockReturnValue({ promise: Promise.resolve(pdf), destroy: async () => undefined } as ReturnType<typeof loadPdf>);
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    mount.remove();
    for (const method of addedDialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(children: ReactNode) {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>{children}</CanvasInteractionProvider>));
  }

  async function seedWorkspace(doc: InkDocument, children: InkDocument[] = []) {
    const documents = [doc, ...children];
    await inkDb.documents.bulkPut(documents);
    useInkStore.setState({ documents });
  }

  function button(label: string, scope: ParentNode = mount) {
    const match = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((element) =>
      (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label);
    expect(match, `button ${label}`).toBeDefined();
    return match!;
  }

  function layout() { return mount.querySelector<HTMLElement>('.study-pane-grid')!; }

  async function typeInput(input: HTMLInputElement, value: string) {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('keeps pen input active during local hydration and cloud catch-up', async () => {
    const board = newDocument('board', '云端笔记', 'pen-preview');
    await seedWorkspace(board);
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ activeTabId: board.id, hydratingWorkspaceIds: [board.id], activeTool: 'gel',
      activeBrushPreset: initial.brushSlots.find(({ kind }) => kind === 'gel')! });
    await render(<StudyWorkspaceView doc={board} documents={[board]} />);
    const canvas = mount.querySelector<HTMLElement>('.ink-canvas')!;
    Object.assign(canvas, { setPointerCapture: noop, hasPointerCapture: () => true, releasePointerCapture: noop });
    const point = (type: string, x: number) => canvas.dispatchEvent(new PointerEvent(type, {
      pointerType: 'pen', pointerId: 7, clientX: x, clientY: 40, button: 0, buttons: type === 'pointerup' ? 0 : 1,
      pressure: .65, bubbles: true, cancelable: true,
    }));
    const pill = () => mount.querySelector('.study-stage-overlays .study-sync-pill[role="status"]');
    const strokes = () => Object.values(useInkStore.getState().strokesByTarget).flat();
    const preview = new WorkspacePullPreview();
    await act(() => { point('pointerdown', 32); });
    const pending = preview.begin(new Set([board.id]));
    await act(() => { point('pointermove', 75); });
    expect(pill()).toBeNull();
    await act(async () => {
      point('pointerup', 93);
      await pending;
    });
    expect(strokes()).toHaveLength(1);
    expect(pill()?.textContent).toContain('正在同步云端更新');
    expect(pill()?.getAttribute('data-phase')).toBe('CATCHING_UP');
    expect(canvas.classList.contains('ink-pan')).toBe(false);
    await act(() => { point('pointerdown', 100); point('pointermove', 120); point('pointerup', 140); });
    expect(strokes()).toHaveLength(2);
    expect(canvas.classList.contains('ink-pan')).toBe(false);
    const local = strokes()[1];
    act(() => useInkStore.setState((state) => ({ strokesByTarget: {
      ...state.strokesByTarget,
      [local.targetId]: [...(state.strokesByTarget[local.targetId] ?? []), { ...local, id: 'remote-incoming' }],
    } })));
    await act(() => preview.finish());
    expect(pill()?.getAttribute('data-phase')).toBe('FADE_IN_NEW');
    await act(() => { point('pointerdown', 150); point('pointermove', 170); point('pointerup', 190); });
    expect(strokes()).toHaveLength(4);
    expect(canvas.classList.contains('ink-pan')).toBe(false);
  });

  it('keeps the new workspace action outside the scrolling quick PDF tab list', async () => {
    const pdf = newDocument('pdf', '讲义.pdf', readerId);
    const board = newDocument('board', '几何复习', 'board');
    await seedWorkspace(pdf, [board]);
    useInkStore.setState({ openTabIds: [board.id, pdf.id], activeTabId: pdf.id });
    await render(<TopBar document={pdf} activeReader={pdf} zoom={1} historyTarget={topicTarget}
      onConvertQuickPdf={noop} onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop}
      onCloudAuth={noop} onAbout={noop} onExport={noop} onCommand={noop} onScratchpad={noop} />);

    const tabs = mount.querySelector('[role="tablist"][aria-label="工作区标签页"]')!;
    expect(tabs.querySelector('[aria-selected="true"]')?.textContent).toContain(pdf.title);
    expect(button('新建工作区').parentElement).toBe(tabs.parentElement);
  });

  it('edits the active reader margin and uses the shelf control for the default', async () => {
    const pdf = readerWorkspace();
    const docx = newDocument('docx', '讲义.docx', 'docx-reader');
    await seedWorkspace(pdf, [docx]);
    useInkStore.setState({ pdfMarginPx: 80 });
    const renderReader = (id: string) => render(<ReaderToolbar id={id} />);
    const slider = () => mount.querySelector<HTMLInputElement>('input[aria-label="页边距宽度"]')!;

    await renderReader(pdf.id);
    await act(() => button('页边距').click());
    expect(slider().value).toBe('80');
    await act(() => button('关闭 0').click());
    expect(slider().value).toBe('0');
    expect(useInkStore.getState().pdfMarginPx).toBe(80);

    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop}
      onExport={noop} onSync={noop} onCloudAuth={noop} />);
    await act(() => button('默认页边距').click());
    await act(() => button('宽敞 220').click());
    expect(useInkStore.getState().pdfMarginPx).toBe(220);

    await renderReader(docx.id);
    await act(() => button('页边距').click());
    expect(slider().value).toBe('220');
    await typeInput(slider(), '150');
    expect(slider().value).toBe('150');
    await renderReader(pdf.id);
    expect(slider().value).toBe('0');

    await flushLibrary();
    expect((await inkDb.documents.get(pdf.id))?.readingState.marginPx).toBe(0);
    expect((await inkDb.documents.get(docx.id))?.readingState.marginPx).toBe(150);
    expect(useInkStore.getState().pdfMarginPx).toBe(220);
  });

  it('starts with the first-workspace empty state and creates a workspace only on request', async () => {
    await initializeLibrary();
    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop}
      onExport={noop} onSync={noop} onCloudAuth={noop} />);

    expect(mount.textContent).toContain('欢迎。你的数据存在本地');
    expect(mount.textContent).not.toContain('无限白板');
    expect(useInkStore.getState().documents).toEqual([]);
    expect(await inkDb.documents.count()).toBe(0);
    await act(() => button('新建工作区').click());
    const initCard = document.querySelector('[role="dialog"]')!;
    expect(initCard).not.toBeNull();
    expect(await inkDb.documents.count()).toBe(0);
    await act(async () => { button('创建并进入', initCard).click(); await flushLibrary(); });
    expect(mount.textContent).toContain('未命名工作区');
    expect(await inkDb.documents.count()).toBe(1);
  });

  it('shows one card for a workspace with three documents and two canvases', async () => {
    const children = [
      { ...newDocument('pdf', '课件.pdf', 'slides'), parentWorkspaceId: readerId },
      { ...newDocument('docx', '习题.docx', 'exercises'), parentWorkspaceId: readerId },
    ];
    await seedWorkspace(readerWorkspace({}, children), children);
    const importResource = vi.fn();
    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={importResource}
      onExport={noop} onSync={noop} onCloudAuth={noop} />);

    expect(mount.textContent).toContain('3 资料 · 2 画布');
    expect(mount.querySelectorAll('button[aria-label^="打开 "]')).toHaveLength(1);
    expect(button('打开 讲义.pdf')).toBeDefined();
    expect(button('新建工作区')).toBeDefined();
    await act(() => button('导入资料').click());
    expect(importResource).toHaveBeenCalledTimes(1);
  });

  it('shows the workspace pane count without document type labels in grid and list cards', async () => {
    const lecture = { ...newDocument('pdf', '课程讲义', readerId), pageCount: 3 };
    const notes = newDocument('docx', '实验笔记', 'notes');
    const canvas = newDocument('board', '公式推导', 'canvas');
    const overview = newDocument('board', '复习提纲', 'overview');
    await seedWorkspace({ ...lecture, workspace: switchLayoutPreset(resolveStudyWorkspace(lecture, []), 'split-2') }, [
      { ...notes, workspace: resolveStudyWorkspace(notes, []) }, canvas,
      { ...overview, workspace: switchLayoutPreset(resolveStudyWorkspace(overview, []), 'split-3-t') },
    ]);
    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop}
      onExport={noop} onSync={noop} onCloudAuth={noop} />);

    const counts = [[lecture, 2], [notes, 1], [canvas, 1], [overview, 3]] as const;
    function expectCardSubtitles() {
      for (const [doc, count] of counts) {
        const card = button(`打开 ${doc.title}`).closest('.ink-library-workspace-card');
        expect(card).not.toBeNull();
        expect(card?.textContent).not.toMatch(/白板|PDF|DOCX/);
        expect([...card!.querySelectorAll('span')].map((span) => span.textContent)).toContain(`工作区 · ${count} 栏`);
      }
    }

    expectCardSubtitles();
    await act(() => button('列表视图').click());
    expectCardSubtitles();
  });

  it('filters workspace types, previews attached resources, and accepts local files on a bookshelf card', async () => {
    const children = [
      { ...newDocument('pdf', '实验讲义.pdf', 'lab'), parentWorkspaceId: readerId },
      { ...newDocument('docx', '实验记录.docx', 'record'), parentWorkspaceId: readerId },
    ];
    const doc = readerWorkspace({}, children);
    await seedWorkspace(doc, [...children, newDocument('board', '推导画布', 'board')]);
    const attachFiles = vi.fn(async () => undefined);
    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop}
      onExport={noop} onSync={noop} onCloudAuth={noop} onAttachFiles={attachFiles} />);

    const cards = () => [...mount.querySelectorAll<HTMLElement>('.ink-library-workspace-card')];
    expect(cards()).toHaveLength(2);
    await act(() => button('工作区').click());
    expect(cards()).toHaveLength(1);
    const [card] = cards();
    expect(card.querySelector('.ink-library-resource-preview')?.textContent).toContain('实验讲义');
    expect(card.querySelector('.ink-library-resource-preview')?.textContent).toContain('实验记录');

    const files = [new File(['pdf'], '新增讲义.pdf', { type: 'application/pdf' }), new File(['ppt'], '补充课件.ppt')];
    const transfer = { types: ['Files'], files: files as unknown as FileList };
    await act(() => card.dispatchEvent(dragEvent('dragover', transfer)));
    expect(card.dataset.fileDropActive).toBe('true');
    expect(card.textContent).toContain('松手追加资料到此专题');
    await act(() => card.dispatchEvent(dragEvent('drop', transfer)));
    expect(attachFiles).toHaveBeenCalledExactlyOnceWith(readerId, files);
    expect(card.dataset.fileDropActive).toBeUndefined();
    expect(useInkStore.getState().activeTabId).toBeNull();

    await act(() => button('纯画布').click());
    expect(cards()).toHaveLength(1);
    expect(cards()[0].textContent).toContain('推导画布');
    const all = mount.querySelector('[aria-label="专题类型"]')!;
    await act(() => button('全部', all).click());
    expect(cards()).toHaveLength(2);
  });

  it('inserts a reference on the destination shelf canvas with Alt drag', async () => {
    const source = newDocument('pdf', '引用资料', 'ref-source');
    const board = newDocument('board', '目标画布', 'ref-board');
    await seedWorkspace(source, [board]);
    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop} />);

    const sourceCard = button(`打开 ${source.title}`).closest('.ink-library-workspace-card')!;
    const targetCard = button(`打开 ${board.title}`).closest('.ink-library-workspace-card')!;
    const payload = new Map<string, string>();
    const transfer = {
      get types() { return [...payload.keys()]; },
      setData: (type: string, value: string) => { payload.set(type, value); },
      getData: (type: string) => payload.get(type) ?? '',
    };
    await act(() => sourceCard.dispatchEvent(dragEvent('dragstart', transfer)));
    expect(transfer.getData('application/x-inkos-documents')).toBe(JSON.stringify([source.id]));
    await act(() => sourceCard.dispatchEvent(new Event('dragend', { bubbles: true })));
    payload.clear();

    await act(() => sourceCard.dispatchEvent(dragEvent('dragstart', transfer, 0, 0, true)));
    expect([...payload]).toEqual([[DOC_REF_MIME, source.id]]);
    await act(() => targetCard.dispatchEvent(dragEvent('dragover', transfer)));
    expect(targetCard.getAttribute('data-doc-ref-drop-active')).toBe('true');
    await act(async () => {
      targetCard.dispatchEvent(dragEvent('drop', transfer));
      await vi.waitFor(() => expect(useInkStore.getState().activeTabId).toBe(board.id));
    });
    expect(useInkStore.getState().docRefsByTarget[`board:${board.id}`]).toEqual([expect.objectContaining({ docId: source.id })]);
  });

  it('searches documents by title in the insert reference command', async () => {
    const source = newDocument('pdf', '引用资料', 'ref-source');
    const board = newDocument('board', '目标画布', 'ref-board');
    await seedWorkspace(source, [board]);
    const insert = vi.fn();
    const close = vi.fn();
    await render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={close} onInsertDocRef={insert} />);

    await act(() => mount.querySelector<HTMLButtonElement>('[role="option"] button')!.click());
    expect(close).not.toHaveBeenCalled();
    const search = mount.querySelector<HTMLInputElement>('input[aria-label="搜索要引用的文档"]')!;
    await typeInput(search, source.title);
    expect(mount.querySelectorAll('[role="option"]')).toHaveLength(1);
    await act(() => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(insert).toHaveBeenCalledExactlyOnceWith(source.id);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('inserts a shelf card through the document menu and canvas picker', async () => {
    const source = newDocument('pdf', '引用资料', 'ref-source');
    const board = newDocument('board', '目标画布', 'ref-board');
    await seedWorkspace(source, [board]);
    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop} onExport={noop} onSync={noop} onCloudAuth={noop} />);

    await act(() => button(`文档操作 ${source.title}`).click());
    await act(() => button('插入文档引用卡').click());
    const dialog = mount.querySelector('dialog[open]')!;
    const target = dialog.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="目标画布"]')!;
    await act(() => target.click());
    const option = document.querySelector<HTMLButtonElement>(`[role="option"][data-value="board:${board.id}"]`)!;
    await act(() => option.click());
    await act(async () => {
      button('插入', dialog).click();
      await vi.waitFor(() => expect(useInkStore.getState().activeTabId).toBe(board.id));
    });
    expect(useInkStore.getState().docRefsByTarget[`board:${board.id}`]).toEqual([expect.objectContaining({ docId: source.id })]);
    expect(mount.querySelector('dialog[open]')).toBeNull();
  });

  it('previews all five pane zones and opens internal or attached resources in the dropped slot', async () => {
    const doc = readerWorkspace();
    await seedWorkspace(doc);
    const attachFiles = vi.fn(async () => [doc.workspace!.resources.find(({ id }) => id === 'derivation')!]);
    await render(<WorkspaceEditor onAttachFiles={attachFiles} />);
    const pane = layout().querySelector<HTMLElement>('[data-dock-group-id]')!;
    const body = pane.querySelector<HTMLElement>('.study-dock-body')!;
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 400));
    const resourceTransfer = { types: [WORKSPACE_RESOURCE_MIME], getData: () => 'derivation' };
    for (const [zone, x, y] of [['center', 200, 200], ['top', 200, 10], ['bottom', 200, 390], ['right', 390, 200], ['left', 10, 200]] as const) {
      await act(() => body.dispatchEvent(dragEvent('dragover', resourceTransfer, x, y)));
      expect(pane.querySelector('[data-dock-zone]')?.getAttribute('data-dock-zone')).toBe(zone);
      expect(pane.querySelector('[data-dock-zone]')?.textContent).toContain('公式推导');
    }
    await act(async () => {
      body.dispatchEvent(dragEvent('drop', resourceTransfer, 10, 200));
      await flushLibrary();
    });
    expect(layout().dataset.layout).toBe('split-2');
    const panes = [...layout().querySelectorAll<HTMLElement>('[data-dock-group-id]')];
    expect(panes).toHaveLength(2);
    expect(panes[0].querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('公式推导');

    const rightBody = panes[1].querySelector<HTMLElement>('.study-dock-body')!;
    vi.spyOn(rightBody, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 400));
    const file = new File(['docx'], '练习.docx');
    const fileTransfer = { types: ['Files'], files: [file] as unknown as FileList };
    await act(() => rightBody.dispatchEvent(dragEvent('dragover', fileTransfer, 200, 200)));
    expect(panes[1].querySelector('[data-dock-zone="center"]')?.textContent).toContain(file.name);
    await act(async () => {
      rightBody.dispatchEvent(dragEvent('drop', fileTransfer, 200, 200));
      await vi.waitFor(() => expect(panes[1].querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('公式推导'));
    });
    expect(attachFiles).toHaveBeenCalledExactlyOnceWith([file]);
    expect(panes[1].querySelectorAll('[role="tab"]')).toHaveLength(3);
  });

  it('switches all five layout presets and opens a peer tab without changing split sizes', async () => {
    await seedWorkspace(readerWorkspace());
    await render(<WorkspaceEditor withTopBar />);
    await act(() => button('布局').click());

    for (const [label, preset, count] of [
      ['双格', 'split-2', 2], ['T型三格', 't-3', 3], ['三栏', 'cols-3', 3], ['2×2 四格', 'grid-2x2', 4], ['单格', 'single', 1],
      ['双格', 'split-2', 2],
    ] as const) {
      await act(async () => { button(label).click(); await flushLibrary(); });
      expect(layout().dataset.layout).toBe(preset);
      expect(layout().querySelectorAll('[data-dock-group-id]')).toHaveLength(count);
      expect(button(label).getAttribute('aria-pressed')).toBe('true');
    }

    const [firstPane, secondPane] = layout().querySelectorAll<HTMLElement>('[data-dock-group-id]');
    const before = (await inkDb.documents.get(readerId))?.workspace?.dockRoot;
    expect(before?.type).toBe('split');
    await act(() => button('打开标签', secondPane).click());
    const switcher = document.querySelector('[role="menu"][aria-label="打开标签"]')!;
    const resource = switcher.querySelector<HTMLElement>('[data-dock-resource-id="derivation"]');
    expect(resource).toBeDefined();
    await act(async () => { resource!.click(); await flushLibrary(); });

    expect(secondPane.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('公式推导');
    expect(firstPane.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('讲义');
    expect((await inkDb.documents.get(readerId))?.workspace).toMatchObject({
      dockRoot: { type: 'split', sizes: before?.type === 'split' ? before.sizes : [] },
      panes: [expect.objectContaining({ resourceId: readerId }), expect.objectContaining({ resourceId: 'derivation' })],
    });
  });

  it('follows user interaction in another PDF pane and resumes there after unpinning', async () => {
    const other = { ...newDocument('pdf', 'Other.pdf', 'other'), parentWorkspaceId: readerId, pageCount: 3 };
    const doc = readerWorkspace({}, [other]);
    await seedWorkspace({ ...doc, workspace: { ...doc.workspace!, activeGroupId: 'other-pane', dockRoot: {
      type: 'split', id: 'split', direction: 'horizontal', sizes: [30, 30, 40], children: [
        createDockGroup('reader', [{ id: readerId, kind: 'pdf', docId: readerId }]),
        createDockGroup('other-pane', [{ id: other.id, kind: 'pdf', docId: other.id }]),
        createDockGroup('writing', [{ id: 'notes', kind: 'companion-notes', docId: other.id, followMode: 'follow' }]),
      ],
    } } }, [other]);
    await render(<WorkspaceEditor />);
    await act(async () => { await Promise.all([import('../../pdf/PdfWorkspace'), import('../../canvas/InkCanvas')]); });
    const viewport = mount.querySelector<HTMLElement>('.pdf-viewport')!;
    const target = () => mount.querySelector<HTMLElement>('[data-dock-group-id=writing] .ink-canvas')?.dataset.targetId;
    const pin = () => mount.querySelector<HTMLButtonElement>('.scratchpad-page-pin')!;
    expect(target()).toBe('pdf-scratch-page:other:1');
    await act(() => pin().click());
    await act(() => viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 100 })));
    await act(() => useInkStore.getState().requestPdfJump(2, undefined, readerId));
    expect(target()).toBe('pdf-scratch-page:other:1');
    await act(() => pin().click());
    expect(target()).toBe(`pdf-scratch-page:${readerId}:2`);
    expect(pin().textContent).toContain('P.2');
    await act(() => mount.querySelector<HTMLElement>('[data-dock-group-id=other-pane] [role=tab]')!.click());
    expect(target()).toBe('pdf-scratch-page:other:1');
    await act(() => clickPoint(viewport, 10, 10));
    expect(target()).toBe(`pdf-scratch-page:${readerId}:2`);
  });

  it('pins the displayed virtual PDF page while the reader moves and resumes following it', async () => {
    const doc = readerWorkspace({ virtualPages: [{ id: 100, afterPage: 1, paper: 'blank' }] });
    await seedWorkspace({ ...doc, workspace: { ...doc.workspace!, dockRoot: undefined, layout: 'split-2' } });
    await render(<WorkspaceEditor />);
    await act(async () => {
      await Promise.all([import('../../pdf/PdfWorkspace'), import('../../canvas/InkCanvas')]);
    });
    const companion = layout().querySelectorAll<HTMLElement>('.study-pane')[1];
    const target = () => companion.querySelector<HTMLElement>('.ink-canvas')?.dataset.targetId;
    expect(companion.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('随页笔记');
    expect(target()).toBe(`pdf-scratch-page:${readerId}:1`);

    await act(() => useInkStore.getState().requestPdfJump(2, undefined, readerId));
    expect(target()).toBe(`pdf-scratch-page:${readerId}:100`);
    const pin = () => [...companion.querySelectorAll<HTMLButtonElement>('button')].find((element) => /(?:跟随|固定) P\./.test(element.textContent ?? ''))!;
    await act(async () => { pin().click(); await flushLibrary(); });
    expect(pin().textContent).toContain('固定 P.2');
    expect((await inkDb.documents.get(readerId))?.workspace?.panes[1].pinnedPage).toEqual({ docId: readerId, pageId: 100, pageNumber: 2 });

    await act(() => useInkStore.getState().requestPdfJump(3, undefined, readerId));
    expect(mount.querySelector('[data-page="3"][aria-current="page"]')).not.toBeNull();
    expect(target()).toBe(`pdf-scratch-page:${readerId}:100`);
    await act(async () => { pin().click(); await flushLibrary(); });
    expect(pin().textContent).toContain('跟随 P.3');
    expect(target()).toBe(`pdf-scratch-page:${readerId}:2`);
  });

  it('opens the workspace canvas for a batch and centers the original PDF pages in its viewport', async () => {
    const doc = readerWorkspace({ virtualPages: [{ id: 100, afterPage: 1, paper: 'blank' }] });
    const target = resolveCanvasTargetId(resolveDefaultWorkspaceCanvas(doc.workspace!.resources, doc.id))!;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.targetId === target ? new DOMRect(100, 40, 800, 300) : new DOMRect();
    });
    await seedWorkspace(doc);
    await render(<WorkspaceEditor />);
    await vi.waitFor(() => expect(mount.querySelector('[aria-label="PDF 阅读区"]')).not.toBeNull());
    expect(mount.querySelector(`[data-target-id="${target}"]`)).toBeNull();
    await act(() => button('页面管理').click());
    await act(() => button('把 PDF 页插入画布').click());
    const drawer = mount.querySelector('[aria-label="导入到画布"]')!;
    await typeInput(drawer.querySelector<HTMLInputElement>('input[placeholder]')!, '2-3');
    await act(() => button('导入选中页（2）', drawer).click());
    await act(() => flushLibrary());
    const frames = () => useInkStore.getState().pageFramesByTarget[target];
    expect(frames()).toEqual([
      expect.objectContaining({ docId: doc.id, page: 2, x: -206, y: -246, w: 594, h: 792 }),
      expect.objectContaining({ docId: doc.id, page: 3, x: 412, y: -246, w: 594, h: 792 }),
    ]);
    expect(mount.querySelector(`[data-target-id="${target}"]`)).not.toBeNull();
    await act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true })));
    expect(frames()).toEqual([]);
  });

  it('opens a canvas beside the PDF and drops one thumbnail at the canvas world point', async () => {
    const doc = readerWorkspace();
    const target = resolveCanvasTargetId(resolveDefaultWorkspaceCanvas(doc.workspace!.resources, doc.id))!;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.targetId === target ? new DOMRect(100, 50, 800, 300) : new DOMRect();
    });
    await seedWorkspace(doc);
    await render(<WorkspaceEditor />);
    await vi.waitFor(() => expect(mount.querySelector('[aria-label="PDF 阅读区"]')).not.toBeNull());
    await act(() => button('页面管理').click());
    await act(() => button('把 PDF 页插入画布').click());
    await act(async () => { button('并排打开画布').click(); await flushLibrary(); });
    const payload = new Map<string, string>();
    const transfer = {
      get types() { return [...payload.keys()]; },
      setData: (type: string, value: string) => { payload.set(type, value); },
      getData: (type: string) => payload.get(type) ?? '',
    };
    const thumbnail = button('切换第 2 页的选择');
    const canvas = mount.querySelector<HTMLElement>(`.ink-canvas[data-target-id="${target}"]`)!;
    expect(canvas).not.toBeNull();
    await act(() => thumbnail.dispatchEvent(dragEvent('dragstart', transfer)));
    const over = dragEvent('dragover', transfer);
    await act(() => canvas.dispatchEvent(over));
    expect(over.defaultPrevented).toBe(true);
    await act(() => canvas.dispatchEvent(dragEvent('drop', transfer, 241, 125)));
    expect(useInkStore.getState().pageFramesByTarget[target]).toEqual([
      expect.objectContaining({ docId: doc.id, page: 2, x: 141, y: 75, w: 594, h: 792 }),
    ]);
  });

  it('links a canvas selection to a PDF through the guidance flow and jumps via badge or references popover', async () => {
    const doc = readerWorkspace();
    await seedWorkspace({ ...doc, workspace: { ...doc.workspace!, dockRoot: undefined, layout: 'split-2',
      panes: [doc.workspace!.panes[0], { paneId: 'p1', resourceId: 'derivation' }] } });
    useInkStore.setState({ activeTool: 'select-rect', notesByTarget: { [topicTarget]: [{
      id: 'link-note', targetId: topicTarget, x: 20, y: 50, width: 100, height: 80, content: '推导', collapsed: false,
      createdAt: 1, updatedAt: 1,
    }] } });
    const start = vi.spyOn(useInkStore.getState(), 'startLinkingDraft');
    await render(<WorkspaceEditor withTopBar />);
    await act(async () => {
      await Promise.all([import('../../pdf/PdfWorkspace'), import('../../canvas/InkCanvas')]);
    });
    const canvas = mount.querySelector<HTMLElement>(`.ink-canvas[data-target-id="${topicTarget}"]`)!;
    const startLink = async () => {
      await act(() => clickPoint(canvas, 60, 80));
      const linkButton = button('建立空间关联', canvas);
      expect(linkButton.textContent).toBe('关联');
      await act(() => linkButton.click());
    };
    await startLink();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: readerId, source: expect.objectContaining({
      targetId: topicTarget, kind: 'canvas-selection', elementIds: ['link-note'],
    }) }));
    const guidance = () => mount.querySelector('.spatial-link-guidance-bar');
    expect(guidance()?.textContent).toContain('请选择关联目标');
    await act(() => { canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(guidance()).toBeNull();
    expect(useInkStore.getState().linkingDraft).toBeNull();

    await startLink();
    const overlay = mount.querySelector<HTMLElement>('[data-page="2"] [data-link-pick]')!;
    Object.assign(overlay, { setPointerCapture: noop, getBoundingClientRect: () => new DOMRect(0, 0, 600, 800) });
    await act(() => clickPoint(overlay, 180, 120));
    expect(guidance()).toBeNull();
    expect(useInkStore.getState().spatialLinks).toEqual([expect.objectContaining({
      from: expect.objectContaining({ targetId: topicTarget }), to: expect.objectContaining({ targetId: `pdf-page:${readerId}:2` }),
    })]);

    const canvasBadge = canvas.querySelector<HTMLElement>('[data-spatial-link-badge]')!;
    expect(canvasBadge.getAttribute('aria-label')).toContain('讲义');
    // PDF pages no longer render floating edge spatial link badges; references live in the on-demand popover.
    expect(mount.querySelector('[data-page="2"] [data-spatial-link-badge]')).toBeNull();
    await act(() => canvasBadge.click());
    expect(mount.querySelector('[data-page="2"][aria-current="page"] .pdf-rect-pulse')).not.toBeNull();
    const returnPill = () => mount.querySelector<HTMLButtonElement>('button[aria-label^="返回 "]');
    expect(returnPill()?.textContent).toContain('← 返回');
    await act(() => returnPill()!.click());
    expect(returnPill()).toBeNull();

    await act(() => button('更多操作').click());
    const refTrigger = mount.querySelector<HTMLButtonElement>('[data-references-trigger]')!;
    expect(refTrigger).not.toBeNull();
    await act(() => refTrigger.click());
    const refPopover = mount.querySelector<HTMLElement>('[data-references-popover]')!;
    expect(refPopover.textContent).toContain('公式推导');
    const jumpOrigin = refPopover.querySelector<HTMLButtonElement>('button[aria-label^="跳至起点"]')!;
    await act(async () => { jumpOrigin.click(); });
    expect(canvas.querySelector('.ink-search-focus')).not.toBeNull();
    expect(returnPill()?.getAttribute('aria-label')).toContain('P.2');
  });

  it('saves a named version, previews the diff, and keeps a safety snapshot on restore', async () => {
    const workspace = await createStudyWorkspace('热学笔记');
    await render(<TimeMachineWorkspace workspaceId={workspace.id} />);

    const drawerSelector = '[role="dialog"][aria-label="版本时光机"]';
    expect(mount.querySelector(drawerSelector)).toBeNull();
    await act(() => button('更多操作').click());
    await act(() => button('时光机').click());
    expect(useInkStore.getState().timeMachineOpen).toBe(true);
    const drawer = mount.querySelector(drawerSelector)!;
    expect(drawer.textContent).toContain('尚无命名里程碑，可在重要节点手动保存');

    const label = '推完麦克斯韦速率分布';
    await typeInput(drawer.querySelector('input')!, label);
    await act(async () => {
      button('保存命名快照', drawer).click();
      await vi.waitFor(() => expect(useInkStore.getState().workspaceSnapshots).toEqual([
        expect.objectContaining({ workspaceId: workspace.id, kind: 'manual', label }),
      ]), { interval: 5 });
    });

    await act(async () => updateDocument(workspace.id, { title: '恢复前的热学笔记' }));
    const snapshotButton = drawer.querySelector<HTMLButtonElement>(`[aria-label="预览 ${label}"]`)!;
    expect(snapshotButton.textContent).toContain(label);
    await act(async () => {
      snapshotButton.click();
      await vi.waitFor(() => expect(useInkStore.getState().timeMachinePreview?.snapshot.label).toBe(label), { interval: 5 });
    });

    const previewSelector = '[role="region"][aria-label="时光机预览"]';
    const preview = mount.querySelector(previewSelector)!;
    expect(preview.textContent).toContain(`时光机预览 · ${label}`);
    expect(button('仅恢复当前这一页', preview).disabled).toBe(false);
    const scale = preview.querySelector('[aria-label="当前缩放"]');
    expect(scale?.textContent).toBe('100%');
    await act(() => button('放大', preview).click());
    expect(scale?.textContent).toBe('120%');
    await act(() => button('缩小', preview).click());
    expect(scale?.textContent).toBe('100%');
    await act(() => button('缩小', preview).click());
    await act(() => button('适合窗口', preview).click());
    expect(scale?.textContent).toBe('100%');
    const diff = button('对比差异', preview);
    expect(diff.getAttribute('aria-pressed')).toBe('false');
    await act(() => diff.click());
    expect(diff.getAttribute('aria-pressed')).toBe('true');
    expect(preview.textContent).toContain('当前新增');

    await act(async () => {
      button('恢复整个工作区到此版本', preview).click();
      await vi.waitFor(() => expect(useInkStore.getState().timeMachinePreview).toBeNull(), { interval: 5 });
    });
    expect(mount.querySelector(previewSelector)).toBeNull();
    expect(mount.querySelector('output')?.textContent).toContain('恢复前已自动保底');
    expect(drawer.textContent).toContain('恢复前自动备份');
    expect((await inkDb.documents.get(workspace.id))?.title).toBe('热学笔记');
    const snapshots = await listWorkspaceSnapshots(workspace.id);
    expect(snapshots).toEqual([
      expect.objectContaining({ kind: 'safety', label: '恢复前自动备份' }),
      expect.objectContaining({ kind: 'manual', label }),
    ]);
    const safety = await loadWorkspaceSnapshot(snapshots[0]);
    expect(safety.payload.rootDoc.title).toBe('恢复前的热学笔记');
  });

  it('zooms and fits the focused PDF from the snapshot banner through the reader controls', async () => {
    const doc = readerWorkspace();
    await seedWorkspace(doc);
    await render(<WorkspaceEditor />);
    await act(async () => {
      await import('../../pdf/PdfWorkspace');
      await vi.waitFor(() => expect(mount.querySelector('[aria-label="PDF 阅读区"]')).not.toBeNull());
    });
    await act(() => useInkStore.setState({ timeMachinePreview: { workspaceId: doc.id, showDiff: false, snapshot: {
      id: 'reader-preview', createdAt: 1, kind: 'manual', label: '讲义版本', workspaceId: doc.id,
      summary: { strokesDelta: 0, notesDelta: 0, clipsDelta: 0, linksDelta: 0, totalStrokes: 0, totalNotes: 0, totalClips: 0, totalLinks: 0 },
      payload: { rootDoc: { id: doc.id }, childDocs: [], strokesByTarget: {}, notesByTarget: {}, clipsByTarget: {}, imagesByTarget: {}, spatialLinks: [] },
    } } }));
    const preview = mount.querySelector('[aria-label="时光机预览"]')!;
    const scale = preview.querySelector('[aria-label="当前缩放"]');
    expect(scale?.textContent).toBe('100%');
    await act(() => button('缩小', preview).click());
    expect(scale?.textContent).toBe('83%');
    await act(() => button('适合窗口', preview).click());
    expect(scale?.textContent).not.toBe('83%');
  });

  it('opens the wheel utility menu, applies a preset, and saves a custom tool set', async () => {
    const workspace = await createStudyWorkspace('推导工作区');
    const initialWheel = buildToolWheelFromStore(useInkStore.getState());
    await render(<RadialPenWheel historyTarget={`board:${workspace.id}`} />);

    const utility = '更多工具与笔盒设置';
    await act(() => button(utility).click());
    const menu = document.querySelector(`[role="menu"][aria-label="${utility}"]`)!;
    expect(Array.from(menu.querySelectorAll('[data-tool-set]'), (entry) => entry.textContent)).toEqual([
      expect.stringContaining('数理推导'), expect.stringContaining('论文精读'), expect.stringContaining('深色黑板'),
    ]);

    const chalkboard = menu.querySelector<HTMLButtonElement>('[data-tool-set="dark-chalkboard"]')!;
    await act(() => chalkboard.click());
    expect(chalkboard.getAttribute('aria-checked')).toBe('true');
    expect(useInkStore.getState().documents.find(({ id }) => id === workspace.id)?.toolWheel).toMatchObject({
      activeToolSetId: 'dark-chalkboard', activeBrushId: 'chalk-pencil-white',
    });
    const undo = button('撤销换装', menu);

    const name = '热学课笔袋';
    await act(() => button('将当前轮盘存为新笔袋', menu).click());
    await typeInput(menu.querySelector('input[aria-label="新笔袋名称"]')!, name);
    await act(() => button('确认保存笔袋', menu).click());
    const custom = useInkStore.getState().toolSets.find((set) => set.name === name)!;
    const customEntry = Array.from(menu.querySelectorAll('[role="menuitemradio"]')).find((entry) =>
      entry.getAttribute('data-tool-set') === custom.id);
    expect(customEntry?.textContent).toContain(name);
    expect(custom.brushSlots[0].id).toBe('chalk-pencil-white');

    await act(() => undo.click());
    expect(buildToolWheelFromStore(useInkStore.getState())).toEqual(initialWheel);
    expect(chalkboard.getAttribute('aria-checked')).toBe('false');
  });

  it('lists the Wave 3 server and local tool dependencies in the About dialog', async () => {
    await act(async () => root.render(<AboutModal onClose={noop} />));
    const dialog = mount.querySelector('dialog[open]')!;
    const entries = ['PostgreSQL', 'FastAPI', 'Pix2Text', 'SymPy', 'Model Context Protocol SDK'];
    expect(libraries.map(([name]) => name)).toEqual(expect.arrayContaining(entries));
    expect(Array.from(dialog.querySelectorAll('th[scope="row"]'), (cell) => cell.textContent)).toEqual(
      expect.arrayContaining(entries));
  });

  it('preserves the focused resource and page when publishing a local session after handoff', async () => {
    const publish = vi.spyOn(sessionHandoff, 'scheduleSessionStatePush').mockImplementation(() => undefined);
    const workspace = newDocument('board', '热学笔记', 'thermodynamics');
    const child = { ...newDocument('pdf', '课堂资料', 'lecture'), parentWorkspaceId: workspace.id, pageCount: 6 };
    await inkDb.documents.bulkPut([workspace, child]);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true), { interval: 5 });
      await sessionHandoff.applyRemoteSessionState({ id: sessionHandoff.SESSION_STATE_ENTITY_ID, kind: 'session-state',
        view: 'workspace', activeWorkspaceId: workspace.id, openWorkspaceIds: [workspace.id],
        activeDocId: child.id, activePage: 3, updatedAt: 1, deviceId: 'other-device' });
    });
    expect(publish).not.toHaveBeenCalled();

    await act(() => updateReadingState(child.id, { page: 4 }));
    expect(publish).toHaveBeenCalledExactlyOnceWith({ view: 'workspace', activeWorkspaceId: workspace.id,
      openWorkspaceIds: [workspace.id], activeDocId: child.id, activePage: 4,
      dockLayouts: { [workspace.id]: expect.objectContaining({ activeGroupId: 'p0', dockRoot: expect.objectContaining({
        type: 'group', tabs: expect.arrayContaining([expect.objectContaining({ docId: child.id, kind: 'pdf' })]),
      }) }) },
    });
  });

  it('imports folders on the shelf, a workspace card, and the dock without adding tabs in bulk', async () => {
    await act(() => root.render(<App />));
    await act(() => vi.waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true), { interval: 5 }));
    expect(mount.textContent).toContain('欢迎。你的数据存在本地');
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const waitForSummary = (message: string) => vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      expect(mount.querySelector('.ink-folder-import-pill')?.textContent).toContain(message);
    }, { interval: 5, timeout: 5000 });
    const first = new File(['first'], '入门.pdf');
    const second = new File(['second'], '进阶.pdf');
    const folderDrop = folderTransfer(['精读核心', first], ['第三批', second]);
    await act(() => {
      mount.querySelector('.ink-app main main')!.dispatchEvent(dragEvent('drop', folderDrop.transfer));
      for (const capture of folderDrop.captures) expect(capture).toHaveBeenCalledOnce();
    });
    await waitForSummary('已导入 2 份资料至 2 个文件夹');
    const { activeTabId, documents } = useInkStore.getState();
    const workspace = documents.find(({ id }) => id === activeTabId)!;
    expect(workspace.title).toBe('导入文献');
    expect(workspace.workspace?.groups?.map(({ name }) => name)).toEqual(['精读核心', '第三批']);

    const canvasTab = mount.querySelector<HTMLButtonElement>('[data-dock-tab-kind="canvas"] [role="tab"]')!;
    expect(canvasTab).toBeDefined();
    await act(() => canvasTab.click());
    const dock = mount.querySelector('.study-dock-body .ink-canvas')!;
    const tabsBefore = mount.querySelectorAll('[data-dock-tab-id]').length;
    const dockDrop = folderTransfer(['补录', new File(['third'], '补录.pdf')]);
    await act(() => dock.dispatchEvent(dragEvent('drop', dockDrop.transfer)));
    await waitForSummary('已导入 1 份资料至 1 个文件夹');
    expect(mount.querySelectorAll('[data-dock-tab-id]')).toHaveLength(tabsBefore);

    const header = mount.querySelector('.workspace-explorer-header')!;
    await act(() => button('更多资料操作', header).click());
    const folderInput = header.querySelector<HTMLInputElement>('input[webkitdirectory][multiple]')!;
    const pickFolder = vi.spyOn(folderInput, 'click');
    await act(() => button('导入文件夹', header).click());
    expect(pickFolder).toHaveBeenCalledOnce();
    expect(header.querySelector('[role="menu"]')).toBeNull();
    expect(folderInput.isConnected).toBe(true);
    const picked = new File(['fourth'], '选取.pdf');
    const note = new File(['notes'], '说明.txt');
    Object.defineProperty(picked, 'webkitRelativePath', { value: '文件夹选择/子目录/选取.pdf' });
    Object.defineProperty(note, 'webkitRelativePath', { value: '文件夹选择/说明.txt' });
    Object.defineProperty(folderInput, 'files', { value: [picked, note] });
    await act(() => folderInput.dispatchEvent(new Event('change', { bubbles: true })));
    await waitForSummary('已导入 1 份资料至 1 个文件夹（跳过 1 个不支持的文件）');
    expect(mount.querySelector('.workspace-explorer [aria-label="文件夹选择"]')).not.toBeNull();
    expect(mount.querySelector('.workspace-explorer [aria-label="文件夹选择"] [aria-label="子目录"]')).not.toBeNull();

    await act(() => showLibrary());
    const card = mount.querySelector('.ink-library-workspace-card')!;
    const cardDrop = folderTransfer(['精读核心', first]);
    await act(() => card.dispatchEvent(dragEvent('drop', cardDrop.transfer)));
    await waitForSummary('未导入新资料（跳过 1 份重复资料）');
    expect(useInkStore.getState().documents.filter(({ parentWorkspaceId }) => !parentWorkspaceId)).toHaveLength(1);
    expect(useInkStore.getState().activeTabId).toBeNull();
    await act(() => button('关闭导入结果').click());
    expect(mount.querySelector('.ink-folder-import-pill')).toBeNull();
  });
});
