// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBlock, createMediaRefBlock } from '../../blocknote/blockModel';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { MobileReaderCapture, useMobileReader } from '../MobileReaderCapture';

function ResponsiveReader() {
  const [mobile, onDesktop] = useMobileReader();
  return mobile ? <MobileReaderCapture onDesktop={onDesktop} /> : <div>桌面版</div>;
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
  vi.stubGlobal('innerWidth', 641);
  fireEvent.resize(window);
  expect(screen.getByText('桌面版')).toBeTruthy();
  history.replaceState({}, '', '/?mobile=1');
  fireEvent.popState(window);
  fireEvent.click(screen.getByRole('button', { name: '切换到桌面版' }));
  expect(screen.getByText('桌面版')).toBeTruthy();
});

it('renders scoped Markdown notes and read-only KaTeX, then follows a timestamp into the video resource', async () => {
  const { container } = render(<ResponsiveReader />);
  expect(screen.getByText('牛顿第二定律').tagName).toBe('STRONG');
  expect(screen.queryByText('Grammar')).toBeNull();
  switchResource('formulas');
  expect(container.querySelector('.katex')).toBeTruthy();
  expect(screen.queryByLabelText('插入块')).toBeNull();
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
