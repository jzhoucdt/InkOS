// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

const id = 'study';
const movie = { kind: 'video', id: 'movie', label: '课程.mp4', createdAt: 1, blobId: 'a'.repeat(64) } as const;
const photo = { kind: 'image', id: 'photo', label: '笔记.png', createdAt: 1, blobId: 'b'.repeat(64) } as const;

function Editor() {
  const documents = useInkStore((state) => state.documents);
  return <CanvasInteractionProvider onOpenPdf={() => undefined}>
    <StudyWorkspaceView doc={documents[0]} documents={documents} />
  </CanvasInteractionProvider>;
}

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:local';
    static revokeObjectURL = vi.fn();
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(620);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const doc = newDocument('board', '课程', id);
  doc.workspace = resolveStudyWorkspace(doc, []);
  doc.workspace.resources.push(movie, photo);
  await inkDb.open();
  await inkDb.documents.put(doc);
  await inkDb.blobs.bulkPut([movie, photo].map(({ blobId }) => ({ sha256: blobId, blob: new Blob(['local']) })));
  useInkStore.setState({ documents: [doc], activeTabId: id, hydrated: true });
});

afterEach(async () => {
  cleanup();
  await flushLibrary();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('opens attachment tabs through the explorer and follows a canvas timestamp badge into a remounted video', async () => {
  const { container } = render(<Editor />);
  const open = (resourceId: string) => fireEvent.click(container.querySelector(
    `[data-workspace-resource="${resourceId}"] .workspace-explorer-row-main`)!);
  open(photo.id);
  expect(await screen.findByAltText(photo.label)).toBeTruthy();
  open(movie.id);
  await waitFor(() => expect(container.querySelector('video')).toBeTruthy());
  const first = container.querySelector('video')!;
  first.currentTime = 68.125;
  const capture = screen.getByLabelText('截帧到画布') as HTMLButtonElement;
  await waitFor(() => expect(capture.disabled).toBe(false));
  fireEvent.click(capture);
  await waitFor(() => expect(useInkStore.getState().spatialLinks).toHaveLength(1));
  open(id);
  first.currentTime = 3;
  fireEvent.click(await screen.findByLabelText('跳转到关联 ▶ 01:08'));
  await waitFor(() => expect(container.querySelector('video')).toBeTruthy());
  const reopened = container.querySelector('video')!;
  Object.defineProperty(reopened, 'readyState', { value: HTMLMediaElement.HAVE_METADATA });
  fireEvent.loadedMetadata(reopened);
  await waitFor(() => expect(reopened.currentTime).toBe(68.125));
  await waitFor(() => expect(reopened.play).toHaveBeenCalledOnce());
  expect(container.querySelector('.study-dock-frame')?.getAttribute('data-resource-id')).toBe(movie.id);
});

it('creates a web resource from the explorer and opens its official player in the active group', async () => {
  const { container } = render(<Editor />);
  fireEvent.click(screen.getByRole('button', { name: '更多资料操作' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '浏览器' }));
  const url = screen.getByLabelText('网页地址');
  fireEvent.change(url, { target: { value: 'https://youtu.be/dQw4w9WgXcQ' } });
  fireEvent.keyDown(url, { key: 'Enter' });
  await waitFor(() => expect(container.querySelector('iframe')?.src).toBe('https://www.youtube.com/embed/dQw4w9WgXcQ'));
  expect(container.querySelector('[data-dock-tab-kind="web"] [aria-selected="true"]')).toBeTruthy();
  expect(await inkDb.documents.count()).toBe(1);
});
