// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptySelection } from '../../canvas/geometry';
import type { MarkdownNote } from '../../types/ink';
import { MarkdownNoteLayer } from '../MarkdownNoteLayer';

const note: MarkdownNote = {
  id: 'note', targetId: 'pdf-page:book:1', x: 10, y: 20, width: 280, height: 32,
  content: 'A **Markdown** note', fontSize: 12, collapsed: false, createdAt: 0, updatedAt: 0,
};

describe('Markdown note zoom', () => {
  let mount: HTMLDivElement;
  let root: Root;
  const onNoteUpdate = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    onNoteUpdate.mockClear();
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function render(zoom: number, editing = true) {
    act(() => root.render(<div className="ink-canvas">
      <div className="ink-object-world" style={{ transform: `scale(${zoom})` }}>
        <MarkdownNoteLayer objects={{ ...emptySelection, notes: [note] }} zoom={zoom} interactive
          editNoteId={editing ? note.id : undefined} onNoteUpdate={onNoteUpdate} onClipUpdate={() => {}} />
      </div>
    </div>));
  }

  it.each([2.07, 0.5])('only inverse-scales the editing controls at zoom %s', (zoom) => {
    render(zoom);
    const toolbar = mount.querySelector<HTMLElement>('.ink-note-toolbar')!;
    const livePreview = mount.querySelector<HTMLElement>('.ink-note-live-preview')!;
    const article = mount.querySelector<HTMLElement>('.ink-note')!;
    const textarea = mount.querySelector('textarea')!;
    expect(toolbar.style.transform).toBe(`scale(${1 / zoom})`);
    expect(toolbar.style.transformOrigin).toBe('bottom left');
    expect(livePreview.style.transform).toBe(`scale(${1 / zoom})`);
    expect(livePreview.style.transformOrigin).toBe('top left');
    expect(article.style.transform).toBe('translate(10px, 20px) rotate(0rad) skewX(0rad)');
    expect(textarea.style.transform).toBe('');
    expect(textarea.style.fontSize).toBe('12px');

    render(zoom, false);
    const renderedNote = mount.querySelector<HTMLElement>('.ink-note-content')!;
    expect(renderedNote.style.transform).toBe('');
    expect(renderedNote.querySelector('strong')?.textContent).toBe('Markdown');
  });

  it('uses the screen width of the preview and the canvas edge when zoom changes', () => {
    let zoom = 0.5;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('.ink-canvas')) return new DOMRect(0, 0, 720, 600);
      if (this.matches('.ink-note')) return new DOMRect(0, 0, note.width * zoom, 32 * zoom);
      if (this.matches('.ink-note-live-preview')) return new DOMRect(0, 0, 190, 75);
      return new DOMRect();
    });
    render(zoom);
    const preview = mount.querySelector('.ink-note-live-preview')!;
    expect(preview.classList.contains('is-below')).toBe(false);

    zoom = 2.07;
    render(zoom);
    expect(preview.classList.contains('is-below')).toBe(true);
  });

  it('steps down from the PDF default to 10', () => {
    render(1);
    const decrease = mount.querySelector<HTMLButtonElement>('.ink-note-toolbar button[aria-label="缩小字号"]')!;
    act(() => decrease.click());
    expect(onNoteUpdate).toHaveBeenCalledWith(note.id, { fontSize: 10 });
  });
});
