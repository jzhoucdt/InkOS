import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownNoteLayer } from '../../components/MarkdownNoteLayer';
import type { InkSelection, MarkdownNote, Stroke } from '../../types/ink';
import { emptySelection } from '../geometry';
import { SelectionBox } from '../SelectionBox';

const targetId = 'board:notes';
const note: MarkdownNote = {
  id: 'note-1', targetId, x: 10, y: 20, width: 280, height: 32,
  content: 'First note', collapsed: false, createdAt: 0, updatedAt: 0,
};
const secondNote = { ...note, id: 'note-2', y: 60, content: 'Second note' };
const box = { minX: 10, minY: 20, maxX: 290, maxY: 52 };
const stroke: Stroke = {
  id: 'stroke-1', targetId, layerId: 'main', bbox: box, points: [], cluster_id: null,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#202124', size: 2, opacity: 1, smoothing: .4 },
  dirty: true, createdAt: 0, updatedAt: 0,
};

function renderNotes(notesInteractive?: boolean, editNoteId?: string) {
  return renderToStaticMarkup(<MarkdownNoteLayer objects={{ ...emptySelection, notes: [note, secondNote] }}
    interactive notesInteractive={notesInteractive} editNoteId={editNoteId} onNoteUpdate={() => {}} onClipUpdate={() => {}} />);
}

function renderSelection(selection: InkSelection) {
  return renderToStaticMarkup(<SelectionBox box={box} targetId={targetId} camera={{ x: 0, y: 0, zoom: 1 }}
    preview={{ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }} selection={selection} rotationDegrees={null} scalePercent={null}
    isTransforming={false} lockStrokeWidth onToggleLockStrokeWidth={() => {}} onFlipHorizontal={() => {}} onFlipVertical={() => {}}
    viewport={{ width: 640, height: 480 }} brushDraft={null} onBrushPreview={() => {}} onBrushChange={() => {}}
    onStart={() => {}} onCrop={() => {}} onEditNote={() => {}} onKeepForeground={() => {}} onDuplicate={() => {}} onCopy={() => {}}
    onDelete={() => {}} onTransfer={() => false} />);
}

describe('Markdown note interaction', () => {
  it('passes pointer events through non-editing notes while keeping the active note editable', () => {
    const html = renderNotes(false, secondNote.id);
    const [first, second] = html.match(/<article\b[^>]*>/g) ?? [];
    expect(first).toContain('data-interactive="false"');
    expect(first).not.toContain('is-editing');
    expect(second).toContain('data-interactive="true"');
    expect(second).toContain('is-editing');
    expect(html).toContain('First note');
  });

  it.each([true, undefined])('keeps all previews interactive with notesInteractive=%s', (notesInteractive) => {
    const html = renderNotes(notesInteractive);
    expect(html.match(/data-interactive="true"/g)).toHaveLength(2);
    expect(html).not.toContain('is-editing');
  });

  it('offers text editing only for a single selected note', () => {
    expect(renderSelection({ ...emptySelection, notes: [note] })).toContain('aria-label="编辑文字"');
    expect(renderSelection({ ...emptySelection, strokes: [stroke] })).not.toContain('aria-label="编辑文字"');
    expect(renderSelection({ ...emptySelection, notes: [note], strokes: [stroke] })).not.toContain('aria-label="编辑文字"');
  });

  it('keeps the highlighter parameter controls inside the closed settings panel', () => {
    const highlighter = { ...stroke, id: 'highlighter', brush: { ...stroke.brush, kind: 'highlighter' as const } };
    expect(renderSelection({ ...emptySelection, strokes: [highlighter] })).not.toContain('笔型');
  });
});
