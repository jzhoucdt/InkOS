// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBlock, createMediaRefBlock } from '../../blocknote/blockModel';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { MobileReaderCapture, useMobileReader } from '../MobileReaderCapture';

function ResponsiveReader() {
  const [mobile, onDesktop] = useMobileReader();
  return <CanvasInteractionProvider onOpenPdf={() => undefined}>
    {mobile ? <MobileReaderCapture onDesktop={onDesktop} /> : <div>桌面版</div>}
  </CanvasInteractionProvider>;
}

const workspaceId = 'lectures';
const movie = { id: 'lesson', kind: 'video', label: '力学.mp4', blobId: 'e'.repeat(64), createdAt: 1 } as const;
const switchResource = (value: string) => fireEvent.change(screen.getByLabelText('切换资料'), { target: { value } });

beforeEach(async () => {
  // Node structuredClone drops jsdom File internals. Clone the immutable Blob in
  // fake-indexeddb rows as a browser would and exercise the real image reader.
  const clone = globalThis.structuredClone;
  vi.stubGlobal('structuredClone', (value: { blob?: Blob }) => {
    if (value?.blob instanceof Blob) {
      const { blob, ...fields } = value;
      return { ...clone(fields), blob: blob.slice(0, blob.size, blob.type) };
    }
    return clone(value);
  });
  vi.stubGlobal('innerWidth', 390);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:local';
    static revokeObjectURL = vi.fn();
  });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const root = newDocument('board', '物理', workspaceId);
  const other = newDocument('board', '英语', 'language');
  root.workspace = resolveStudyWorkspace(root, []);
  root.workspace.resources.push(movie, {
    kind: 'blockdoc', id: 'formulas', label: '公式', createdAt: 1,
    blockDoc: { quoteCards: [], blocks: [createBlock('math', 'F=ma'), createMediaRefBlock({
      kind: 'video', resourceId: movie.id, title: '讲解', timestampSec: 72.5,
    })] },
  });
  await inkDb.open();
  await inkDb.documents.bulkPut([root, other]);
  await inkDb.blobs.put({ sha256: movie.blobId, blob: new Blob(['lesson'], { type: 'video/mp4' }) });
  const note = { id: 'note', x: 1, y: 1, width: 10, height: 10, collapsed: false, createdAt: 1, updatedAt: 1 };
  useInkStore.setState({ ...useInkStore.getInitialState(), documents: [root, other], activeTabId: root.id,
    hydrated: true, libraryReady: true, notesByTarget: {
      'board:lectures': [{ ...note, targetId: 'board:lectures', content: '**牛顿第二定律**' }],
      'board:language': [{ ...note, targetId: 'board:language', content: 'Grammar' }],
    } }, true);
});

afterEach(async () => {
  cleanup();
  history.replaceState({}, '', '/');
  await flushLibrary();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('activates at 640px, responds to resizing and respects the mobile query and desktop control', () => {
  vi.stubGlobal('innerWidth', 640);
  render(<ResponsiveReader />);
  expect(screen.getByRole('main', { name: '移动阅读' })).toBeTruthy();
  const desktopButton = screen.getByRole('button', { name: '切换到桌面版' });
  expect(desktopButton.textContent).toContain('桌面版');
  vi.stubGlobal('innerWidth', 641);
  fireEvent.resize(window);
  expect(screen.getByText('桌面版')).toBeTruthy();
  history.replaceState({}, '', '/?mobile=1');
  fireEvent.popState(window);
  fireEvent.click(screen.getByRole('button', { name: '切换到桌面版' }));
  expect(screen.getByText('桌面版')).toBeTruthy();
});

it('defaults to the focused interactive canvas with a compact mobile tool strip and undo support', async () => {
  const { container } = render(<ResponsiveReader />);
  const content = container.querySelector('.mobile-reader-content');
  expect(content?.getAttribute('data-canvas-active')).toBe('true');
  expect(container.querySelector('.ink-canvas')).toBeTruthy();
  expect(screen.queryByText('暂无文字笔记')).toBeNull();

  // Compact tool strip renders pen, highlighter, eraser, text note, and undo controls.
  const toolbar = screen.getByRole('toolbar', { name: '画布工具' });
  expect(toolbar.querySelectorAll('button')).toHaveLength(5);
  expect(screen.getByRole('button', { name: '画笔' }).getAttribute('aria-pressed')).toBe('true');

  fireEvent.click(screen.getByRole('button', { name: '橡皮擦' }));
  expect(useInkStore.getState().activeTool).toBe('eraser');
  expect(screen.getByRole('button', { name: '橡皮擦' }).getAttribute('aria-pressed')).toBe('true');

  fireEvent.click(screen.getByRole('button', { name: '文本便签' }));
  expect(useInkStore.getState().activeTool).toBe('note');

  fireEvent.click(screen.getByRole('button', { name: '荧光笔' }));
  expect(useInkStore.getState().activeTool).toBe('highlighter');

  fireEvent.click(screen.getByRole('button', { name: '画笔' }));
  expect(useInkStore.getState().activeTool).toBe('gel');

  // Verify undo button activates when a stroke is recorded on the canvas target and undoes it.
  const undoButton = screen.getByRole('button', { name: '撤销' }) as HTMLButtonElement;
  expect(undoButton.disabled).toBe(true);
  useInkStore.getState().addStroke({
    id: 'stroke-1', targetId: 'board:lectures', layerId: 'tool:gel', brush: useInkStore.getState().activeBrushPreset,
    points: [
      { x: 10, y: 10, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 1 },
      { x: 40, y: 40, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: 2 },
    ],
    bbox: { minX: 10, minY: 10, maxX: 40, maxY: 40 },
    cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
  });
  await waitFor(() => expect(undoButton.disabled).toBe(false));
  fireEvent.click(undoButton);
  expect(useInkStore.getState().strokesByTarget['board:lectures'] ?? []).toHaveLength(0);
});

it('toggles read-only mode from the top bar for canvas and block documents and persists block edits', async () => {
  const { container } = render(<ResponsiveReader />);
  const readOnlyToggle = screen.getByRole('button', { name: '开启只读模式' });
  expect(readOnlyToggle.textContent).toContain('只读');
  expect(screen.getByRole('toolbar', { name: '画布工具' })).toBeTruthy();

  // Enabling read-only hides the mobile canvas tool strip.
  fireEvent.click(readOnlyToggle);
  expect(screen.queryByRole('toolbar', { name: '画布工具' })).toBeNull();

  // Disable read-only and switch to block document: editable by default.
  fireEvent.click(screen.getByRole('button', { name: '关闭只读模式' }));
  switchResource('formulas');
  expect(screen.getAllByLabelText('插入块').length).toBeGreaterThan(0);

  // Edit the math block and verify persistence to inkDb.
  const mathInput = container.querySelector<HTMLTextAreaElement>('.block-row textarea');
  expect(mathInput).toBeTruthy();
  fireEvent.change(mathInput!, { target: { value: 'E=mc^2' } });
  await flushLibrary();
  const saved = await inkDb.documents.get(workspaceId);
  const blockText = saved?.workspace?.resources.find(({ id }) => id === 'formulas')?.blockDoc?.blocks[0]?.text;
  expect(blockText).toBe('E=mc^2');

  // Toggling read-only hides editing controls on the block document.
  fireEvent.click(screen.getByRole('button', { name: '开启只读模式' }));
  expect(screen.queryByLabelText('插入块')).toBeNull();
});

it('navigates back to the bookshelf with the dedicated top-left button instead of a select option', () => {
  render(<ResponsiveReader />);
  const workspaceSelect = screen.getByLabelText('切换工作区') as HTMLSelectElement;
  expect(Array.from(workspaceSelect.options).some((opt) => opt.text === '书架')).toBe(false);

  const bookshelfButton = screen.getByRole('button', { name: '书架' });
  fireEvent.click(bookshelfButton);
  expect(useInkStore.getState().activeTabId).toBeNull();
  expect(screen.getByRole('heading', { name: '书架' })).toBeTruthy();
});

it('renders empty notes actions to open the canvas or create a new block document', async () => {
  useInkStore.setState({ notesByTarget: {} });
  const { container } = render(<ResponsiveReader />);
  switchResource('');
  expect(screen.getByText('暂无文字笔记')).toBeTruthy();

  // Open canvas directly from empty notes view.
  fireEvent.click(screen.getByRole('button', { name: '打开画布' }));
  expect(container.querySelector('.ink-canvas')).toBeTruthy();

  // Return to empty notes and create a new block document.
  switchResource('');
  fireEvent.click(screen.getByRole('button', { name: '新建块文档' }));
  await waitFor(() => expect(screen.getAllByLabelText('插入块').length).toBeGreaterThan(0));
  await flushLibrary();
  const saved = await inkDb.documents.get(workspaceId);
  expect(saved?.workspace?.resources.filter(({ kind }) => kind === 'blockdoc')).toHaveLength(2);
});

it('renders scoped Markdown notes and KaTeX, then follows a timestamp into the video resource', async () => {
  const { container } = render(<ResponsiveReader />);
  switchResource('');
  expect(screen.getByText('牛顿第二定律').tagName).toBe('STRONG');
  expect(screen.queryByText('Grammar')).toBeNull();
  switchResource('formulas');
  expect(container.querySelector('.katex')).toBeTruthy();
  fireEvent.click(screen.getByText('▶ 01:12'));
  await waitFor(() => expect(container.querySelector('video')).toBeTruthy());
  const player = container.querySelector('video')!;
  Object.defineProperty(player, 'readyState', { value: HTMLMediaElement.HAVE_METADATA });
  fireEvent.loadedMetadata(player);
  expect(player.currentTime).toBe(72.5);
  expect(player.play).toHaveBeenCalledOnce();
});

it('opens the rear camera and persists the photo as a workspace resource backed by a blob', async () => {
  render(<ResponsiveReader />);
  const input = screen.getByLabelText('拍摄照片') as HTMLInputElement;
  expect(input.accept).toBe('image/*');
  expect(input.getAttribute('capture')).toBe('environment');
  const click = vi.spyOn(input, 'click');
  fireEvent.click(screen.getByRole('button', { name: '拍照' }));
  expect(click).toHaveBeenCalledOnce();
  fireEvent.change(input, { target: { files: [new File(['photo'], '黑板.jpg', { type: 'image/jpeg' })] } });
  expect(await screen.findByAltText('黑板.jpg')).toBeTruthy();
  const saved = await inkDb.documents.get(workspaceId);
  const image = saved?.workspace?.resources.find(({ kind }) => kind === 'image');
  expect(image).toMatchObject({ label: '黑板.jpg', mimeType: 'image/jpeg' });
  expect((await inkDb.blobs.get(image!.blobId!))!.blob).toMatchObject({ size: 5, type: 'image/jpeg' });
  expect(await inkDb.documents.count()).toBe(2);
  expect(await inkDb.syncOps.count()).toBeGreaterThan(0);
});

it('rejects non-images and lets the user attach an album photo to the selected block document', async () => {
  render(<ResponsiveReader />);
  switchResource('formulas');
  const album = screen.getByLabelText('选择照片文件');
  fireEvent.change(album, { target: { files: [new File(['text'], 'notes.txt', { type: 'text/plain' })] } });
  expect(screen.getByRole('alert').textContent).toContain('有效的照片');
  expect(await inkDb.blobs.count()).toBe(1);
  fireEvent.click(screen.getByLabelText('将照片插入当前块文档'));
  fireEvent.change(album, { target: { files: [new File(['album'], '错题.png', { type: 'image/png' })] } });
  expect(await screen.findByRole('button', { name: '错题.png' })).toBeTruthy();
  await flushLibrary();
  const saved = (await inkDb.documents.get(workspaceId))!.workspace!;
  const image = saved.resources.find(({ kind }) => kind === 'image');
  const last = saved.resources.find(({ id }) => id === 'formulas')?.blockDoc?.blocks.at(-1);
  expect(last?.mediaRef).toMatchObject({ kind: 'image', resourceId: image?.id, title: '错题.png' });
  fireEvent.click(screen.getByRole('button', { name: '错题.png' }));
  expect(await screen.findByAltText('错题.png')).toBeTruthy();
});
