// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { dropDockResource, flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import type { CanvasTargetId, InkDocument } from '../../types/ink';
import { StudyWorkspaceView } from '../StudyWorkspaceView';

function Workspace() {
  const documents = useInkStore((state) => state.documents);
  return <CanvasInteractionProvider onOpenPdf={() => undefined}>
    <StudyWorkspaceView doc={documents[0]} documents={documents} />
  </CanvasInteractionProvider>;
}

function writeStroke(targetId: CanvasTargetId, id: string) {
  const store = useInkStore.getState();
  act(() => {
    expect(store.addStroke({
      id, targetId, layerId: 'tool:gel', brush: store.brushSlots.find(({ kind }) => kind === 'gel')!,
      points: [{ x: 1, y: 1, pressure: .5, timestamp: 1, tiltX: 0, tiltY: 0 }],
      bbox: { minX: 0, minY: 0, maxX: 2, maxY: 2 }, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
    })).toBe(true);
  });
}

afterEach(async () => {
  cleanup();
  await flushLibrary();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('follows PDF tab clicks A → B → A in one dock group and keeps page ink separate', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  useInkStore.setState(useInkStore.getInitialState(), true);
  const pdfA = newDocument('pdf', '讲义 A.pdf', 'pdf-a');
  const pdfB = newDocument('pdf', '习题 B.pdf', 'pdf-b');
  pdfB.parentWorkspaceId = pdfA.id;
  pdfA.pageCount = pdfB.pageCount = 12;
  pdfA.readingState.scratchpadOpen = true;
  pdfA.readingState.page = 3;
  pdfB.readingState.page = 8;
  const workspace = resolveStudyWorkspace(pdfA, [pdfB]);
  pdfA.workspace = workspace;
  const documents = [pdfA, pdfB];
  await inkDb.open();
  await inkDb.documents.bulkPut(documents);
  useInkStore.setState({ documents, activeTabId: pdfA.id, hydrated: true });
  await dropDockResource(pdfA.id, workspace.activeGroupId, 'center', pdfB.id);

  const { container } = render(<Workspace />);
  const reader = container.querySelector(`[data-dock-group-id=${workspace.activeGroupId}]`)!;
  expect(reader.querySelectorAll('[data-dock-tab-kind=pdf]')).toHaveLength(2);
  function selectPdf(doc: InkDocument) {
    const tab = reader.querySelector(`[data-dock-tab-id=${doc.id}] [data-dock-tab-button]`)!;
    fireEvent.click(tab);
    expect(tab.getAttribute('aria-current')).toBe('page');
    const notes = container.querySelector('.companion-notes-header')!.closest('[data-dock-group-id]')!;
    expect(notes).not.toBe(reader);
    const targetId = notes.querySelector<HTMLElement>('.ink-canvas')!.dataset.targetId as CanvasTargetId;
    expect.soft(notes.querySelector('.companion-notes-document')?.textContent).toBe(doc.title);
    expect.soft(notes.querySelector('.scratchpad-page-pin')?.textContent).toContain(`跟随 P.${doc.readingState.page}`);
    expect.soft(targetId).toBe(`pdf-scratch-page:${doc.id}:${doc.readingState.page}`);
    return targetId;
  }

  const targetA = selectPdf(pdfA);
  writeStroke(targetA, 'stroke-a');
  const targetB = selectPdf(pdfB);
  writeStroke(targetB, 'stroke-b');
  const restoredTarget = selectPdf(pdfA);
  const { strokesByTarget } = useInkStore.getState();
  expect(strokesByTarget[restoredTarget]?.map(({ id }) => id)).toEqual(['stroke-a']);
  expect(strokesByTarget[targetB]?.map(({ id }) => id)).toEqual(['stroke-b']);
  await act(() => useInkStore.getState().flushPersistence());
  expect(await inkDb.strokes.where('targetId').equals(targetA).primaryKeys()).toEqual(['stroke-a']);
  expect(await inkDb.strokes.where('targetId').equals(targetB).primaryKeys()).toEqual(['stroke-b']);
});
