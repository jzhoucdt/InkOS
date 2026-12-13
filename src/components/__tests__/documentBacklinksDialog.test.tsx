// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasTargetInteraction } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { DocumentBacklinksDialog } from '../DocumentBacklinksDialog';

const source = newDocument('board', 'Source board', 'source');
const referenced = newDocument('pdf', 'Reference.pdf', 'reference');
const targetId = 'board:source';

function Focus() {
  const { searchFocus } = useCanvasTargetInteraction(targetId);
  return <output>{searchFocus ? JSON.stringify(searchFocus.bbox) : ''}</output>;
}

it('takes a backlink to the reference card bounds on its source board', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const addedDialogMethods = (['showModal', 'close'] as const).filter((method) => !(method in HTMLDialogElement.prototype));
  for (const method of addedDialogMethods) {
    Object.defineProperty(HTMLDialogElement.prototype, method, {
      configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal'; },
    });
  }
  const mount = document.body.appendChild(document.createElement('div'));
  const root = createRoot(mount);
  const close = vi.fn();
  try {
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [source, referenced] }, true);
    await inkDb.documents.bulkPut([source, referenced]);
    await inkDb.docRefs.put({
      id: 'card', targetId, docId: referenced.id, titleSnapshot: referenced.title,
      x: 10, y: 20, width: 160, height: 96, createdAt: 1, updatedAt: 1,
    });
    await act(async () => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <Focus />
      <DocumentBacklinksDialog document={referenced} onClose={close} />
    </CanvasInteractionProvider>));
    const row = () => mount.querySelector<HTMLButtonElement>('dialog li button')!;
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(row()?.textContent).toContain(source.title);
    });
    await act(async () => {
      row().click();
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    });
    expect(useInkStore.getState().activeTabId).toBe(source.id);
    expect(mount.querySelector('output')?.textContent).toBe('{"minX":10,"minY":20,"maxX":170,"maxY":116}');
  } finally {
    await act(async () => root.unmount());
    await flushLibrary();
    await inkDb.delete();
    mount.remove();
    for (const method of addedDialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    vi.unstubAllGlobals();
  }
});
