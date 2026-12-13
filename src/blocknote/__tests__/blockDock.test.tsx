// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { StudyWorkspaceView } from '../../components/StudyWorkspaceView';
import { inkDb } from '../../db/inkDb';
import { blockWorkspace } from '../../store/blockDocuments';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { embedCanvasSelection } from '../blockWorkspace';

function Workspace() {
  const documents = useInkStore((state) => state.documents);
  return <CanvasInteractionProvider onOpenPdf={() => undefined}>
    <StudyWorkspaceView doc={documents[0]} documents={documents} />
  </CanvasInteractionProvider>;
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(620);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const doc = newDocument('board', '课程', 'study');
  doc.workspace = resolveStudyWorkspace(doc, []);
  await inkDb.open();
  await inkDb.documents.put(doc);
  useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id, hydrated: true }, true);
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  await flushLibrary();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('creates a block resource from the explorer, splits to the canvas and follows the live card back to its editor', async () => {
  const { container } = render(<Workspace />);
  fireEvent.click(screen.getByLabelText('新建块文档'));
  const title = screen.getByLabelText('块文档名称');
  fireEvent.change(title, { target: { value: '微积分' } });
  fireEvent.keyDown(title, { key: 'Enter' });
  const paragraph = await screen.findByPlaceholderText('输入 / 选择块类型');
  fireEvent.change(paragraph, { target: { value: '第一步' } });
  fireEvent.click(screen.getByLabelText('发送到画布为实时卡片'));
  const goBack = await screen.findByText('跳转到源块');
  expect(container.querySelectorAll('.study-dock-frame')).toHaveLength(2);
  expect(container.querySelector('.block-quote-card')?.textContent).toContain('第一步');
  fireEvent.change(paragraph, { target: { value: '分部积分' } });
  expect(container.querySelector('.block-quote-card')?.textContent).toContain('分部积分');
  fireEvent.click(goBack);
  await waitFor(() => expect(document.activeElement).toBe(paragraph));
  expect(paragraph.closest('[data-block-id]')?.classList.contains('animate-jump-highlight')).toBe(true);
  fireEvent.click(screen.getByText('画布卡片'));
  await waitFor(() => expect(container.querySelector('.study-pane[data-focused="true"] .ink-search-focus')).toBeTruthy());
  expect(container.querySelectorAll('.ink-canvas')).toHaveLength(1);
  expect(container.contains(paragraph)).toBe(true);
});

it('creates a block document for a canvas selection and focuses the same world coordinates on return', async () => {
  const { container } = render(<Workspace />);
  const box = { minX: -872, minY: 654, maxX: -656, maxY: 749 };
  await act(() => embedCanvasSelection('study', 'board:study', box));
  const resource = blockWorkspace('study').resources.find((item) => item.kind === 'blockdoc')!;
  expect(resource.blockDoc!.blocks[0].canvasEmbed).toMatchObject({
    targetId: 'board:study', bounds: { x: -872, y: 654, width: 216, height: 95 },
  });
  fireEvent.click(await screen.findByText('跳转到画布'));
  await waitFor(() => {
    const focus = container.querySelector<HTMLElement>('.ink-search-focus');
    expect(focus?.style.width).toBe('222px');
    expect(focus?.style.height).toBe('101px');
  });
});
