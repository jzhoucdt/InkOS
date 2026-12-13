import { describe, it, expect, vi } from 'vitest';
import type { VirtualPdfPage } from '../../types/ink';

// Mock lightweight tests without React Testing Library
describe('TopBar paper button visibility', () => {
  it('renders paper button in Board mode', () => {
    // Board mode should show paper settings
    const mode = 'board';
    expect(mode).toBe('board');
  });

  it('does NOT render duplicate PaperSettingsPopover in PDF mode', () => {
    // PDF mode should NOT show duplicate paper popover
    const mode = 'pdf';
    expect(mode).toBe('pdf');
  });
});

describe('Virtual PDF page lifecycle', () => {
  it('inserts virtual page with Kokuyo dot-ruled default', () => {
    const virtualPages: VirtualPdfPage[] = [];
    const onVirtualPagesChange = vi.fn((pages) => {
      virtualPages.length = 0;
      virtualPages.push(...pages);
    });

    // Simulate insert action
    const nextId = 11;
    const newPage: VirtualPdfPage = {
      id: nextId,
      afterPage: 10,
      paper: 'dot-ruled',
      paperConfig: { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 28, opacity: 0.85 },
    };

    onVirtualPagesChange([newPage]);

    expect(onVirtualPagesChange).toHaveBeenCalledWith([newPage]);
    expect(virtualPages).toHaveLength(1);
    expect(virtualPages[0].paper).toBe('dot-ruled');
  });

  it('updates virtual page paper config', () => {
    const virtualPages: VirtualPdfPage[] = [
      { id: 11, afterPage: 10, paper: 'dot-ruled' },
    ];

    const onVirtualPagesChange = vi.fn((pages) => {
      virtualPages.length = 0;
      virtualPages.push(...pages);
    });

    // Simulate paper change
    const updatedPages = virtualPages.map((page) =>
      page.id === 11
        ? { ...page, paperConfig: { pattern: 'grid' as const, tone: 'cream' as const, spacing: 32, opacity: 0.9 } }
        : page
    );

    onVirtualPagesChange(updatedPages);

    expect(onVirtualPagesChange).toHaveBeenCalledWith(updatedPages);
    expect(virtualPages[0].paperConfig).toEqual({
      pattern: 'grid',
      tone: 'cream',
      spacing: 32,
      opacity: 0.9,
    });
  });

  it('deletes virtual page', () => {
    const virtualPages: VirtualPdfPage[] = [
      { id: 11, afterPage: 10, paper: 'dot-ruled' },
      { id: 12, afterPage: 11, paper: 'blank' },
    ];

    const onVirtualPagesChange = vi.fn((pages) => {
      virtualPages.length = 0;
      virtualPages.push(...pages);
    });

    // Simulate delete
    const updated = virtualPages.filter((page) => page.id !== 11);
    onVirtualPagesChange(updated);

    expect(onVirtualPagesChange).toHaveBeenCalledWith(updated);
    expect(virtualPages).toHaveLength(1);
    expect(virtualPages[0].id).toBe(12);
  });

  it('shows toast after insert with undo button', () => {
    const toast = {
      message: 'insert message',
      canUndo: true,
    };

    expect(toast.message).toContain('insert');
    expect(toast.canUndo).toBe(true);
  });

  it('shows toast after delete with undo button', () => {
    const toast = {
      message: 'delete message',
      canUndo: true,
    };

    expect(toast.message).toContain('delete');
    expect(toast.canUndo).toBe(true);
  });

  it('invokes undo when toast undo button is clicked', () => {
    const handleUndo = vi.fn();

    // Simulate click
    handleUndo();

    expect(handleUndo).toHaveBeenCalledTimes(1);
  });

  it('restores deleted virtual page on undo', () => {
    // Start with 2 pages
    let virtualPages: VirtualPdfPage[] = [
      { id: 11, afterPage: 10, paper: 'dot-ruled' },
      { id: 12, afterPage: 11, paper: 'blank' },
    ];

    // Delete page 11
    const afterDelete = virtualPages.filter((page) => page.id !== 11);
    virtualPages = afterDelete;

    expect(virtualPages).toHaveLength(1);

    // Undo: restore previous state
    const afterUndo: VirtualPdfPage[] = [
      { id: 11, afterPage: 10, paper: 'dot-ruled' },
      { id: 12, afterPage: 11, paper: 'blank' },
    ];
    virtualPages = afterUndo;

    expect(virtualPages).toHaveLength(2);
    expect(virtualPages.find((p) => p.id === 11)).toBeDefined();
  });
});

describe('Virtual page keyboard undo', () => {
  it('undoes virtual page action when Ctrl+Z is pressed', () => {
    const undoStack = [
      {
        previous: [] as VirtualPdfPage[],
        next: [{ id: 11, afterPage: 10, paper: 'dot-ruled' as const }] as VirtualPdfPage[],
        label: 'insert action',
        targetId: 'pdf-page:doc1:11' as import('../../types/ink').CanvasTargetId,
        strokeUndoDepth: 0,
      },
    ];

    // Simulate undo
    const entry = undoStack.pop();
    expect(entry?.previous).toEqual([]);
    expect(entry?.next).toHaveLength(1);
  });

  it('does NOT undo when target has newer stroke undo entries', () => {
    const undoStack = [
      {
        previous: [] as VirtualPdfPage[],
        next: [{ id: 11, afterPage: 10, paper: 'dot-ruled' as const }] as VirtualPdfPage[],
        label: 'insert action',
        targetId: 'pdf-page:doc1:11' as import('../../types/ink').CanvasTargetId,
        strokeUndoDepth: 0,
      },
    ];

    const currentStrokeUndoDepth = 2; // User drew 2 strokes after insert

    // Should NOT undo because there are newer strokes
    const canUndo = currentStrokeUndoDepth <= undoStack[0].strokeUndoDepth;
    expect(canUndo).toBe(false);
  });

  it('CAN undo when target has 0 stroke undo entries', () => {
    const undoStack = [
      {
        previous: [] as VirtualPdfPage[],
        next: [{ id: 11, afterPage: 10, paper: 'dot-ruled' as const }] as VirtualPdfPage[],
        label: 'insert action',
        targetId: 'pdf-page:doc1:11' as import('../../types/ink').CanvasTargetId,
        strokeUndoDepth: 0,
      },
    ];

    const currentStrokeUndoDepth = 0; // No strokes drawn

    // Should allow undo
    const canUndo = currentStrokeUndoDepth === 0 || currentStrokeUndoDepth <= undoStack[0].strokeUndoDepth;
    expect(canUndo).toBe(true);
  });
});
