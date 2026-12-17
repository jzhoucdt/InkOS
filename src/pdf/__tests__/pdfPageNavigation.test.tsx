// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { TopBar } from '../../components/TopBar';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { PdfWorkspace } from '../PdfWorkspace';
import styles from '../pdfWorkspace.css?raw';

vi.mock('../pdfLoader', () => ({
  loadPdf: () => ({
    promise: Promise.resolve({ numPages: 80, getPage: async () => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 640 * scale, height: 360 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }), cleanup: vi.fn(),
    }) }),
    destroy: async () => undefined,
  }),
}));
vi.mock('../PdfThumbnailGrid', () => ({
  PdfThumbnailGrid: ({ onJump, onClose }: { onJump(page: number): void; onClose(): void }) =>
    <button onClick={() => { onJump(80); onClose(); }}>第 80 页缩略图</button>,
}));
const inkDown = vi.fn();
vi.mock('../../canvas/InkCanvas', () => ({
  InkCanvas: ({ targetId }: { targetId: string }) => <div className="ink-canvas" data-target-id={targetId} onPointerDown={inkDown} />,
}));

const source = { id: 'slides', name: 'Slides.pdf', bytes: new Uint8Array() };
const noop = () => undefined;
const doc = newDocument('pdf', source.name, source.id);
const onReading = vi.fn();
const onPage = vi.fn();
const height = 540;
const page79Center = 82 + 78 * (90 + 42) + 45 - height / 2;

beforeEach(() => {
  useInkStore.setState({ ...useInkStore.getInitialState(), activePdfDocId: source.id, scratchpadOpen: false });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: noop, removeEventListener: noop }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function reader(embedded = false) {
  await act(async () => {
    render(<CanvasInteractionProvider onOpenPdf={noop}>
      <TopBar document={doc} zoom={0.25} onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop}
        onCloudAuth={noop} onAbout={noop} historyTarget="pdf-page:slides:1" onExport={noop} onCommand={noop} onScratchpad={noop} />
      <PdfWorkspace source={source} zoom={0.25} setZoom={noop} registerFit={noop} onOpen={noop}
        embeddedInMultiPane={embedded} onPageChange={onPage} onReadingStateChange={onReading} />
    </CanvasInteractionProvider>);
  });
  return screen.getByLabelText('PDF 阅读区');
}

async function scroll(pane: HTMLElement, top: number) {
  pane.scrollTop = top;
  fireEvent.scroll(pane);
  await act(async () => { vi.advanceTimersByTime(20); });
}

function expectPage(page: number) {
  expect(useInkStore.getState().pdfCurrentPage).toBe(page);
  expect(screen.getByLabelText('跳转页码')).toHaveProperty('value', String(page));
  expect(onPage).toHaveBeenLastCalledWith(page, page);
}

it('selects the last slide even when the bottom clamp leaves P.79 centered and opens P.80 notes', async () => {
  expect(styles).toMatch(/\.pdf-pages\s*\{[^}]*box-sizing: content-box;[^}]*padding-bottom:[^;]*45vh[^;]*--pen-dock-clearance/);
  const pane = await reader();
  Object.defineProperty(pane, 'scrollHeight', { value: page79Center + height });
  await scroll(pane, page79Center - 0.25);
  expectPage(80);
  const button = screen.getByRole('button', { name: '打开第 80 页随页笔记' });
  expect(button.textContent).toBe('↔ P.80');
  fireEvent.click(button);
  expect(document.querySelector('.scratchpad .ink-canvas')?.getAttribute('data-target-id')).toBe('pdf-scratch-page:slides:80');
  expect(document.querySelector('.scratchpad-page-pin')?.textContent).toContain('跟随 P.80');
});

it.each(['mouse', 'touch', 'pen'])('activates a non-centered page on %s contact without moving it or losing the first event', async (pointerType) => {
  const pane = await reader(true);
  const top = page79Center - 38;
  await scroll(pane, top);
  expectPage(79);
  const last = pane.querySelector('[data-page="80"]')!;
  fireEvent.pointerDown(last.querySelector('[data-lazy-ink-placeholder]')!, { pointerId: 1, pointerType, button: 0 });
  expect(inkDown).toHaveBeenCalledTimes(1);
  expectPage(80);
  expect(last.getAttribute('aria-current')).toBe('page');
  expect(pane.scrollTop).toBe(top);
  expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ page: 80, scrollY: top }));
  await scroll(pane, top);
  expectPage(80);
  await act(async () => { vi.advanceTimersByTime(700); });
  await scroll(pane, top - 1);
  expectPage(79);
});

it.each(['下一页', '80', '80/80', '页面管理', '外部定位'])('protects the target of %s until the user scrolls', async (route) => {
  const pane = await reader();
  await scroll(pane, page79Center);
  expectPage(79);
  if (route === '下一页') fireEvent.click(screen.getByLabelText(route));
  else if (route === '页面管理') {
    fireEvent.click(screen.getByText(route));
    fireEvent.click(screen.getByText('第 80 页缩略图'));
  } else if (route === '外部定位') {
    act(() => useInkStore.getState().requestPdfJump(80, undefined, source.id));
  } else {
    fireEvent.change(screen.getByLabelText('跳转页码'), { target: { value: route } });
    fireEvent.click(screen.getByLabelText('跳转到指定页'));
  }
  expectPage(80);
  expect(pane.scrollTop).toBe(page79Center + 132);
  await scroll(pane, page79Center);
  expectPage(80);
  fireEvent.wheel(pane, { deltaY: -1 });
  await scroll(pane, page79Center - 1);
  expectPage(79);
});

it('publishes a smooth jump immediately and cancels its delayed repositioning on manual scroll', async () => {
  const pane = await reader(true);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  pane.scrollTo = vi.fn();
  act(() => useInkStore.getState().requestPdfJump(80, undefined, source.id));
  expectPage(80);
  await scroll(pane, page79Center - 38);
  expectPage(80);
  fireEvent.wheel(pane, { deltaY: -1 });
  await scroll(pane, page79Center - 39);
  await act(async () => { vi.advanceTimersByTime(800); });
  expectPage(79);
  expect(pane.scrollTop).toBe(page79Center - 39);
});
