import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownNoteLayer } from '../../components/MarkdownNoteLayer';
import type { MarkdownNote, PaperConfig } from '../../types/ink';
import { notePlacementOnPaper, paperBlockPadding, paperLineStep, paperTextMargin } from '../notePaper';

const ruled: PaperConfig = { pattern: 'ruled', tone: 'white', spacing: 24, opacity: 0.35 };

function renderEditor(paper: PaperConfig, lineHeight?: MarkdownNote['lineHeight']) {
  const note: MarkdownNote = {
    id: 'test-note', targetId: 'board:test', x: 10, width: 280, ...notePlacementOnPaper(59, paper),
    content: 'Hello', collapsed: false, createdAt: 0, updatedAt: 0, ...(lineHeight !== undefined && { lineHeight }),
  };
  const html = renderToStaticMarkup(<MarkdownNoteLayer objects={{ notes: [note], strokes: [], clips: [], images: [], pageFrames: [] }}
    paper={paper} interactive editNoteId={note.id} onNoteUpdate={() => {}} onClipUpdate={() => {}} />);
  return { note, html };
}

describe('paper-aligned Markdown notes', () => {
  it.each(['ruled', 'grid', 'dot', 'isometric'] as const)('creates and labels a paper-aligned note on %s paper', (pattern) => {
    const { note, html } = renderEditor({ ...ruled, pattern });
    expect(note.y).toBe(48);
    expect(note).not.toHaveProperty('lineHeight');
    expect(html).toContain('ink-note-leading is-auto');
    expect(html).toContain('title="贴线（跟随纸面行距）· 点击切换自定义行距"');
    expect(html).toContain('>贴线</button>');
  });

  it('floors negative coordinates and keeps the automatic mode for legacy paper settings', () => {
    expect(notePlacementOnPaper(-1, ruled).y).toBe(-24);
    expect(renderEditor(ruled, 'paper').html).toContain('>贴线</button>');
  });

  it('uses automatic leading on blank paper and respects custom numeric leading', () => {
    const blank = renderEditor({ ...ruled, pattern: 'blank' });
    expect(blank.note.y).toBe(59);
    expect(blank.html).toContain('>自动</button>');
    expect(blank.html).not.toContain('is-paper-aligned');
    expect(renderEditor(ruled, 1.8).html).toContain('>1.8×</button>');
  });

  it('uses a whole number of paper rows per wrapped text line', () => {
    expect(paperLineStep(15, 24)).toBe(24);
    expect(paperLineStep(24, 24)).toBe(48);
    expect(paperTextMargin(48.125, 24)).toBe(0);
    expect(paperTextMargin(47, 24)).toBe(1);
    expect(paperTextMargin(49, 24)).toBe(-1);
  });

  it('centers tall math within the rows it occupies', () => {
    const mathPadding = paperBlockPadding(36, 24, 'tall');
    expect(mathPadding).toEqual({ top: 6, bottom: 6, targetHeight: 48 });
  });

  it('fits headings into the fewest paper rows their height allows', () => {
    const headingPadding = paperBlockPadding(23.6, 24, 'h1');
    expect(headingPadding.top).toBeCloseTo(0.4);
    expect(headingPadding.bottom).toBe(0);
    expect(headingPadding.targetHeight).toBe(24);
    expect(paperBlockPadding(24, 24, 'h1')).toEqual({ top: 0, bottom: 0, targetHeight: 24 });
    expect(paperBlockPadding(30, 24, 'h1')).toEqual({ top: 18, bottom: 0, targetHeight: 48 });
    expect(paperBlockPadding(18.25, 24, 'heading')).toEqual({ top: 5.75, bottom: 0, targetHeight: 24 });
    expect(paperBlockPadding(30, 24, 'heading')).toEqual({ top: 18, bottom: 0, targetHeight: 48 });
    expect(paperBlockPadding(48, 24, 'heading')).toEqual({ top: 0, bottom: 0, targetHeight: 48 });
  });
});
