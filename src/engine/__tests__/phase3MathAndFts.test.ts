import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderMarkdown } from '../../canvas/markdown';
import { suiteConfig } from '../../config/suiteConfig';
import { handwritingFtsEntries, indexFtsEntries, markdownFtsEntry, replaceTargetFts, searchFts, transcriptionFtsEntry } from '../../db/ftsIndex';
import { InkOSDB } from '../../db/inkDb';
import { hashStrokeIds } from '../transcriptionFingerprint';
import { evaluateMathNote } from '../mathNotes';
import type { InkTranscription, Stroke } from '../../types/ink';

describe('offline Math Notes', () => {
  it.each([
    ['2 + 3 * 4 =', '14'], ['sin(pi/6) + cos(0) =', '1.5'], ['sqrt(144) + 2^5 =', '44'],
    ['det([[1,2],[3,4]]) =', '-2'], ['solve(2*x + 5 = 13, x) =', 'x = 4'],
    ['diff(x^3 + 2*x, x) =', '3*x^2 + 2'], ['integrate(3*x^2, x) =', 'x^3 + C'],
    ['= 2^3^2', '512'],
  ])('evaluates %s', (expression, resultText) => {
    expect(evaluateMathNote(expression)).toMatchObject({ expression: expect.any(String), resultText, resultLatex: expect.any(String) });
  });

  it.each([
    '\\int_0^5 x^2 dx', '\\int_0^5 x^2 \\, dx', '\\int_{0}^{5} x^2 dx', 'int_0^5 x^2 dx',
    '\\int_{0}^{5} x^{2} \\, \\mathrm{d}x =',
  ])('evaluates the definite integral %s as an exact fraction', (expression) => {
    expect(evaluateMathNote(expression)).toMatchObject({ resultText: '125/3', resultLatex: '\\frac{125}{3}' });
  });

  it('reduces a definite integral across nonzero bounds and a different integration variable', () => {
    expect(evaluateMathNote('\\int_{1}^{2} t^2 + t dt')?.resultText).toBe('23/6');
  });

  it.each([
    '\\int_{1}^{5} x^{2} \\, \\mathrm{d}x',
    '$$\\displaystyle\\int\\limits_{1}^{5}\\left(x^{2}\\right)\\;\\mathrm{d} x$$',
    '$\\int_{1}^{5} x^{2}\\,d x=$',
  ])('evaluates Pix2Text LaTeX %s as an exact fraction', (expression) => {
    expect(evaluateMathNote(expression)).toMatchObject({ resultText: '124/3', resultLatex: '\\frac{124}{3}' });
  });

  it.each([
    ['$$\\int_0^3 \\left(2x^2 + 3x\\right) \\mathrm{d} x$$', '63/2'],
    ['\\int_{\\frac{2}{2}}^{3} \\frac{2x^{2}}{2} \\, dx', '26/3'],
    ['$\\displaystyle \\left(\\frac{3}{2} \\times 4 \\div 2 \\cdot 3\\right)$ =', '9'],
  ])('evaluates the LaTeX expression %s', (expression, resultText) => {
    expect(evaluateMathNote(expression)?.resultText).toBe(resultText);
  });

  it('leaves an improper integral with an interior singularity unresolved', () => {
    expect(evaluateMathNote('\\int_{-1}^{1} 1/x dx')).toBeNull();
  });

  it('samples both plot syntaxes and embeds a plot in Markdown', () => {
    expect(evaluateMathNote('y = sin(x)')?.plotPoints).toContainEqual({ x: 0, y: 0 });
    expect(evaluateMathNote('f(x) = x^2 - 4')?.plotPoints).toContainEqual({ x: 2, y: 0 });
    expect(renderMarkdown('Before\n2 + 3 * 4 =\ny = sin(x)')).toContain('ink-math-plot');
    expect(renderMarkdown('2 + 3 * 4 =')).toContain('katex');
    expect(renderMarkdown('2 + 3 * 4 =', false)).not.toContain('katex');
    expect(renderMarkdown('```\n2 + 3 * 4 =\n```')).not.toContain('katex');
  });
});

describe('workspace FTS', () => {
  let db: InkOSDB;
  beforeEach(() => { db = new InkOSDB(`phase3-${crypto.randomUUID()}`); });
  afterEach(async () => { await db.delete(); });

  it('indexes local PDF text, Markdown/LaTeX and handwriting and upgrades OCR drafts', async () => {
    const targetId = 'pdf-page:book:4' as const;
    const bbox = { minX: 10, minY: 30, maxX: 210, maxY: 110 };
    const pdf = { id: 'pdf-line', docId: 'book', targetId, text: 'Café velocity', source: 'pdf-text' as const, bbox, updatedAt: 5 };
    const markdown = markdownFtsEntry({ id: 'note', targetId, x: 10, y: 30, width: 200, height: 80, collapsed: false,
      content: '解析筆記 $\\alpha^2$', createdAt: 1, updatedAt: 5 });
    const local = transcriptionFtsEntry(targetId, { clusterId: 'C1', text: 'draft vel0city', bbox, updatedAt: 9, source: 'local-ocr' });
    await indexFtsEntries([pdf, markdown, local], db);
    expect(await searchFts('CAFE vel', { db })).toEqual([pdf]);
    expect(await searchFts('解析 alpha', { db })).toEqual([markdown]);
    expect(await searchFts('draft', { db })).toEqual([local]);
    const cloud = { ...local, text: 'Correct velocity', latex: 'v', updatedAt: 8, transcriptionSource: 'cloud-vlm' as const };
    await indexFtsEntries([cloud], db);
    await indexFtsEntries([{ ...local, updatedAt: 10 }], db);
    expect(await searchFts('draft', { db })).toEqual([]);
    expect(await searchFts('velocity', { db })).toEqual([cloud, pdf]);
    expect(await searchFts('velocity', { db, docIds: new Set(['other']) })).toEqual([]);
    await replaceTargetFts(targetId, 'markdown', [], db);
    expect(await searchFts('alpha', { db })).toEqual([]);
  });

  it('validates handwriting cluster fingerprints and legacy transcription IDs', () => {
    const targetId = 'board:fts' as const;
    const bbox = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
    const base: InkTranscription = { clusterId: 'cluster', text: 'recognized', bbox, updatedAt: 9, source: 'local-ocr' };
    const makeStroke = (id: string, transcription = base, cluster_id = 'cluster'): Stroke => ({
      id, targetId, layerId: 'main', brush: {
        id: 'brush', name: 'Brush', kind: 'gel', color: '#000', size: 1, opacity: 1, smoothing: 0,
      }, points: [], bbox, cluster_id, dirty: false, createdAt: 1, updatedAt: 9, transcription,
    });
    const ids = ['s1', 's2'];
    const matching = { ...base, strokeCount: ids.length, strokeHash: hashStrokeIds(ids) };
    expect(handwritingFtsEntries(targetId, ids.map((id) => makeStroke(id, matching)))).toHaveLength(1);
    expect(handwritingFtsEntries(targetId, ids.map((id) => makeStroke(id, { ...matching, strokeCount: 3 })))).toEqual([]);
    expect(handwritingFtsEntries(targetId, ids.map((id) => makeStroke(id, { ...matching, strokeHash: 'stale' })))).toEqual([]);
    const legacy = { ...base, strokeIds: ids };
    expect(handwritingFtsEntries(targetId, ids.map((id) => makeStroke(id, legacy)))).toHaveLength(1);
    expect(handwritingFtsEntries(targetId, ids.map((id) => makeStroke(id, { ...legacy, strokeIds: ['s1', 'missing'] })))).toEqual([]);
    expect(handwritingFtsEntries(targetId, ids.map((id) => makeStroke(id, base)))).toHaveLength(1);
  });

  it('keeps wide-prefix top-K identical to the stable full-sort order', async () => {
    const targetId = 'board:wide-prefix' as const;
    const entries = Array.from({ length: 48 }, (_, index) => ({
      id: `wide-${String(index).padStart(2, '0')}`,
      docId: index === 47 ? 'denied' : 'allowed',
      targetId,
      source: 'handwriting' as const,
      text: index === 20 ? 'alpha alpha repeated' : `alphabetical-${index}`,
      updatedAt: index === 20 ? 100 : index === 46 ? 1000 : 10,
    }));
    await indexFtsEntries(entries, db);

    const query = 'alpha alpha';
    const phrase = normalizeForTest(query.trim());
    const rows = await db.ftsEntries.where('terms').startsWith('alpha').distinct().filter((row) => row.docId === 'allowed').toArray();
    const expected = rows
      .map((entry, order) => ({ entry, order }))
      .sort((a, b) => Number(normalizeForTest(`${b.entry.text} ${b.entry.latex ?? ''}`).includes(phrase)) -
        Number(normalizeForTest(`${a.entry.text} ${a.entry.latex ?? ''}`).includes(phrase)) ||
        b.entry.updatedAt - a.entry.updatedAt || a.order - b.order)
      .slice(0, 3)
      .map(({ entry: { terms: _terms, ...entry } }) => entry);

    expect(await searchFts(query, { db, docIds: new Set(['allowed']), limit: 3 })).toEqual(expected);
  });
});

function normalizeForTest(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
}

it('ships without an enabled suite or configured applications', () => {
  expect(suiteConfig).toEqual({ enabled: false, apps: [] });
});
