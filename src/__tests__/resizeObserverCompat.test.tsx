// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, render } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../canvas/canvasInteraction';
import { InkCanvas } from '../canvas/InkCanvas';
import { inkDb } from '../db/inkDb';
import { DocxWorkspace } from '../docx/DocxWorkspace';
import { ImageWorkspace } from '../image/ImageWorkspace';
import { PdfThumbnailGrid } from '../pdf/PdfThumbnailGrid';
import { PdfWorkspace } from '../pdf/PdfWorkspace';
import { flushLibrary, newDocument } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import { addResourceToConfig, resolveStudyWorkspace } from '../store/workspaceModel';
import type { WorkspaceResource } from '../types/ink';

describe('ResizeObserver guards when ResizeObserver is undefined', () => {
  const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');

  beforeEach(async () => {
    Object.defineProperty(globalThis, 'ResizeObserver', { value: undefined, writable: true, configurable: true });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    cleanup();
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    if (originalResizeObserver) Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserver);
    else Reflect.deleteProperty(globalThis, 'ResizeObserver');
    vi.restoreAllMocks();
  });

  it('InkCanvas mounts and unmounts without ResizeObserver', () => {
    expect(typeof ResizeObserver).toBe('undefined');
    const { unmount } = render(
      <CanvasInteractionProvider onOpenPdf={() => undefined}>
        <InkCanvas targetId="board:test-ro" zoom={1} />
      </CanvasInteractionProvider>,
    );
    expect(() => unmount()).not.toThrow();
  });

  it('DocxWorkspace mounts and unmounts without ResizeObserver', () => {
    expect(typeof ResizeObserver).toBe('undefined');
    const { unmount } = render(
      <DocxWorkspace source={null} zoom={1} setZoom={() => undefined} registerFit={() => undefined} />,
    );
    expect(() => unmount()).not.toThrow();
  });

  it('PdfThumbnailGrid mounts and unmounts without ResizeObserver', () => {
    expect(typeof ResizeObserver).toBe('undefined');
    const mockPdf = { numPages: 0, getPage: vi.fn() } as unknown as PDFDocumentProxy;
    const { unmount } = render(
      <PdfThumbnailGrid
        pdf={mockPdf}
        pages={[]}
        currentPage={1}
        annotated={new Set()}
        concurrency={1}
        onClose={() => undefined}
        onJump={() => undefined}
      />,
    );
    expect(() => unmount()).not.toThrow();
  });

  it('ImageWorkspace mounts and unmounts without ResizeObserver', async () => {
    expect(typeof ResizeObserver).toBe('undefined');
    const workspaceId = 'ro-images';
    const resource: WorkspaceResource = { id: 'img1', kind: 'image', label: 'Image', blobId: 'a'.repeat(64), createdAt: 1 };
    const doc = newDocument('board', 'Images', workspaceId);
    doc.workspace = addResourceToConfig(resolveStudyWorkspace(doc, []), resource);
    await inkDb.documents.put(doc);
    useInkStore.setState({ documents: [doc], activeTabId: workspaceId, hydrated: true });

    const { unmount } = render(
      <ImageWorkspace workspaceId={workspaceId} paneId="p0" resource={resource} readOnly={false} />,
    );
    expect(() => unmount()).not.toThrow();
  });

  it('PdfWorkspace mounts and unmounts without ResizeObserver', () => {
    expect(typeof ResizeObserver).toBe('undefined');
    const { unmount } = render(
      <PdfWorkspace
        source={null}
        zoom={1}
        setZoom={() => undefined}
        registerFit={() => undefined}
        onOpen={() => undefined}
      />,
    );
    expect(() => unmount()).not.toThrow();
  });
});
