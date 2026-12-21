// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import * as covers from '../../export/workspaceCover';
import * as coverTriggers from '../../export/workspaceCoverTriggers';
import { activateTab, listAllGroups } from '../../store/dockLayout';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace, withDockLayout } from '../../store/workspaceModel';
import type { InkDocument } from '../../types/ink';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

const reader = vi.hoisted(() => ({ changePage: null as null | ((page: number) => void) }));
vi.mock('../../pdf/PdfWorkspace', () => ({
  PdfWorkspace: ({ onPageChange }: { onPageChange: (page: number) => void }) => {
    reader.changePage = onPageChange;
    return null;
  },
}));
vi.mock('../../canvas/InkCanvas', () => ({ InkCanvas: () => null }));

const source = { id: 'cover-reader', name: 'Book', bytes: new Uint8Array([1]), sha256: 'hash' };
const createTriggers = coverTriggers.createWorkspaceCoverTriggers;
const idle = vi.fn();
const immediate = vi.fn();

function book() {
  const doc = { ...newDocument('pdf', source.name, source.id), pageCount: 8, sourceSha256: source.sha256,
    coverDataUrl: 'data:image/webp;base64,AA==' };
  const config = resolveStudyWorkspace(doc, [doc]);
  const group = listAllGroups(config.dockRoot)[0];
  const pdf = group.tabs.find((tab) => tab.kind === 'pdf')!;
  return { ...doc, workspace: withDockLayout(config, activateTab(config.dockRoot, group.id, pdf.id), group.id) };
}

function workspace(doc: InkDocument) {
  return <StrictMode><CanvasInteractionProvider onOpenPdf={() => undefined}>
    <StudyWorkspaceView doc={doc} documents={[doc]} preloadedSource={source} />
  </CanvasInteractionProvider></StrictMode>;
}

async function open(doc: InkDocument) {
  useInkStore.setState({ documents: [doc] });
  const view = render(workspace(doc));
  await act(async () => { await import('../../pdf/PdfWorkspace'); });
  expect(reader.changePage).toBeTypeOf('function');
  return view;
}

describe('StudyWorkspaceView cover lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    useInkStore.setState(useInkStore.getInitialState(), true);
    reader.changePage = null;
    idle.mockClear();
    immediate.mockClear();
    vi.spyOn(coverTriggers, 'createWorkspaceCoverTriggers').mockImplementation((schedule, delay) => {
      const triggers = createTriggers(schedule, delay);
      return { ...triggers, idle() { idle(); triggers.idle(); }, immediate() { immediate(); triggers.immediate(); } };
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('schedules zero work for an existing cover across equivalent page reports, empty syncs and exit', async () => {
    const compose = vi.spyOn(covers, 'composeWorkspaceCover');
    const arrayBuffer = vi.fn(async () => source.bytes.slice().buffer);
    const read = vi.spyOn(inkDb.blobs, 'get').mockResolvedValue({ sha256: source.sha256, blob: { arrayBuffer } as unknown as Blob });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect() {} } as unknown as CanvasRenderingContext2D);
    const doc = book();
    const view = await open(doc);
    act(() => reader.changePage!(doc.readingState.page));
    view.rerender(workspace(structuredClone(doc)));
    view.rerender(workspace({ ...structuredClone(doc), syncState: 'synced', updatedAt: doc.updatedAt + 1,
      readingState: { ...doc.readingState, zoom: 2 } }));
    act(() => vi.advanceTimersByTime(60_000));
    window.dispatchEvent(new Event('pagehide'));
    view.unmount();
    expect(idle).not.toHaveBeenCalled();
    expect(immediate).not.toHaveBeenCalled();
    expect(compose).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('cancels a reverted page and flushes only one dirty page on pagehide followed by unmount', async () => {
    const compose = vi.spyOn(covers, 'composeWorkspaceCover').mockResolvedValue(null);
    const view = await open(book());
    act(() => reader.changePage!(2));
    act(() => reader.changePage!(1));
    act(() => vi.advanceTimersByTime(10_000));
    expect(compose).not.toHaveBeenCalled();
    act(() => reader.changePage!(3));
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pagehide'));
    view.unmount();
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
  });

  it('does not queue a second idle composition after an immediate active tab change', async () => {
    const compose = vi.spyOn(covers, 'composeWorkspaceCover').mockResolvedValue(null);
    const doc = book();
    const view = await open(doc);
    const group = listAllGroups(doc.workspace.dockRoot)[0];
    const canvas = group.tabs.find((tab) => tab.kind === 'canvas')!;
    const root = activateTab(doc.workspace.dockRoot, group.id, canvas.id);
    view.rerender(workspace({ ...doc, workspace: withDockLayout(doc.workspace, root, group.id) }));
    await vi.waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(idle).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(30_000));
    view.unmount();
    expect(compose).toHaveBeenCalledTimes(1);
  });
});
