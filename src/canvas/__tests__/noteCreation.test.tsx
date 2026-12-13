// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { CanvasInteractionProvider } from '../canvasInteraction';
import { InkCanvas } from '../InkCanvas';

it.each([
  ['pdf', 'pdf-page:note-pdf:1', 12],
  ['board', 'board:note-board', 15],
] as const)('creates a new %s Markdown note at %s with font size %i', async (kind, targetId, fontSize) => {
  const doc = newDocument(kind, 'Note creation', `note-${kind}`);
  const previous = useInkStore.getState();
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  useInkStore.setState({ ...useInkStore.getInitialState(), documents: [doc], activeTabId: doc.id,
    activePdfDocId: kind === 'pdf' ? doc.id : null, activeTool: 'note' });
  try {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={() => undefined}>
      <InkCanvas targetId={targetId} zoom={1} finite={kind === 'pdf'} />
    </CanvasInteractionProvider>));
    const canvas = mount.querySelector('.ink-canvas')!;
    await act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, clientX: 45, clientY: 62, button: 0, buttons: 1,
        pointerId: 1, pointerType: 'mouse', isPrimary: true,
      }));
    });
    expect(useInkStore.getState().notesByTarget[targetId]).toMatchObject([{ fontSize }]);
    expect(mount.querySelector('.ink-note textarea')).toBeInstanceOf(HTMLTextAreaElement);
  } finally {
    await act(() => root.unmount());
    mount.remove();
    await useInkStore.getState().flushPersistence();
    useInkStore.setState(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
