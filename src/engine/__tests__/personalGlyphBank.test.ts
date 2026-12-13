import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { BrushPreset, Stroke } from '../../types/ink';
import { answerGlyphs } from '../handwrittenGlyphs';
import {
  appendGlyphSampleToBank, clearPersonalGlyphBank, deletePersonalGlyph, deletePersonalGlyphSample,
  extractSafeGlyphSamplesFromExpression, getCachedPersonalGlyphBank, getPersonalGlyphVerticalBounds,
  learnHandwritingFromAcceptedMath, loadPersonalGlyphBank, MAX_SAMPLES_PER_GLYPH, normalizeStrokesToPersonalGlyph,
  PERSONAL_GLYPH_BANK_KEY, PERSONAL_GLYPH_CHARS, recordPersonalGlyphFromStrokes, savePersonalGlyphBank,
  subscribePersonalGlyphBank, type PersonalGlyphBankData,
} from '../personalGlyphBank';
import { computePointsBBox } from '../spatialIndex';

type Path = readonly (readonly [number, number, number?])[];
const brush: BrushPreset = { id: 'gel', name: 'Gel', size: 1.4, kind: 'gel', color: '#222222', opacity: 1, smoothing: .3 };

function stroke(path: Path): Stroke {
  const points = path.map(([x, y, pressure = .6], timestamp) => ({ x, y, pressure, timestamp, tiltX: 0, tiltY: 0 }));
  return {
    id: crypto.randomUUID(), points, targetId: 'board:math', layerId: 'tool:gel', brush, pointerType: 'pen',
    bbox: computePointsBBox(points), dirty: true, cluster_id: null, createdAt: 0, updatedAt: 0,
  };
}

function inline(expression: string): Stroke[] {
  const scale = 24;
  const strokes: Stroke[] = [];
  let xOffset = 0;
  for (const char of expression) {
    const paths = answerGlyphs[char];
    strokes.push(...paths.map((path) => stroke(path.map(([x, y]) => [x * scale + xOffset, y * scale]))));
    xOffset += Math.max(...paths.flat().map(([x]) => x)) * scale + 6;
  }
  return strokes;
}

function sampleFor(char: string) {
  const sample = normalizeStrokesToPersonalGlyph(char, inline(char), 'manual');
  if (!sample) throw new Error(`Unable to normalize test glyph ${char}`);
  return sample;
}

describe('normalize personal handwriting', () => {
  it('provides 67 supported characters and normalizes to their canonical writing slots', () => {
    expect(new Set(PERSONAL_GLYPH_CHARS).size).toBe(67);
    for (const [char, minY, maxY] of [['5', 0, 1], ['s', .42, 1], ['g', .42, 1.25], ['+', .18, .82], ['-', .5, .5], ['.', .96, .96]] as const) {
      expect(getPersonalGlyphVerticalBounds(char)).toEqual({ minY, maxY });
      const original = computePointsBBox(inline(char).flatMap((item) => item.points));
      const sample = sampleFor(char);
      const box = computePointsBBox(sample.paths.flat());
      expect(box.minX).toBe(0);
      expect(box.minY).toBeCloseTo(minY);
      expect(box.maxY).toBeCloseTo(maxY);
      if (maxY > minY) {
        expect((box.maxX - box.minX) / (box.maxY - box.minY))
          .toBeCloseTo((original.maxX - original.minX) / (original.maxY - original.minY));
      }
    }
  });

  it('retains pressure against the median, clamps extreme pressures, and records slant', () => {
    const sample = normalizeStrokesToPersonalGlyph('1', [stroke([[8, 0, .05], [4, 10, .2], [0, 20, .8]])]);
    expect(sample?.paths[0].map(({ p }) => p)).toEqual([.45, 1, 1.55]);
    expect(sample?.slantDeg).toBe(18);
    expect(sample?.advanceWidth).toBeGreaterThan(.4);
  });

  it('keeps path extrema and sharp bends while reducing excess samples', () => {
    const points: Path = Array.from({ length: 121 }, (_, i) => i < 60 ? [i / 3, 0] : [20, (i - 60) / 2]);
    const sample = normalizeStrokesToPersonalGlyph('7', [stroke(points)]);
    expect(sample?.paths[0].length).toBeLessThanOrEqual(36);
    expect(sample?.paths[0]).toContainEqual({ x: 2 / 3, y: 0, p: 1 });
    expect(sample?.paths[0].at(-1)).toEqual({ x: 2 / 3, y: 1, p: 1 });
  });

  it('rejects empty, non-finite, and collapsed or extremely stretched glyphs', () => {
    expect(normalizeStrokesToPersonalGlyph('5', [])).toBeNull();
    expect(normalizeStrokesToPersonalGlyph('5', [stroke([[0, 0], [NaN, 1]])])).toBeNull();
    expect(normalizeStrokesToPersonalGlyph('5', [stroke([[0, 0], [0, 20]])])).toBeNull();
    expect(normalizeStrokesToPersonalGlyph('5', [stroke([[0, 0], [200, 2]])])).toBeNull();
    expect(normalizeStrokesToPersonalGlyph('1', [stroke([[0, 0]])])).toBeNull();
  });
});

describe('safe linear acceptance', () => {
  it.each([
    ['1+1', '1+1', '1+1'], ['2+3', '2+3', '2+3'], ['5*6', String.raw`5 \times 6 =`, '56'],
    ['5*6', '5\u00d76', '56'], ['8/2', String.raw`8 \div 2`, '82'], ['sin(x)', String.raw`\sin(x)`, 'sin(x)'],
    ['j+1', 'j+1', 'j+1'],
  ])('aligns %s with %s and learns %s', (ink, expression, learned) => {
    const samples = extractSafeGlyphSamplesFromExpression(expression, inline(ink));
    expect(samples.map(({ char }) => char).join('')).toBe(learned);
    expect(samples.every(({ sample }) => sample.source === 'auto')).toBe(true);
    for (const { char, sample } of samples) {
      if (char === 'i' || char === 'j') expect(sample.paths).toHaveLength(2);
    }
  });

  it('aligns a completely vertical i stem with its delayed dot', () => {
    const strokes = inline('sin(x)');
    const [, stem, dot] = strokes;
    const x = dot.points[0].x;
    const cleanStem = stroke(stem.points.map(({ y }) => [x, y]));
    const delayedDot = stroke([[x + 2, dot.points[0].y]]);
    const samples = extractSafeGlyphSamplesFromExpression('sin(x)', [strokes[0], cleanStem, ...strokes.slice(3), delayedDot]);
    expect(samples.map(({ char }) => char).join('')).toBe('sin(x)');
    expect(samples.find(({ char }) => char === 'i')?.sample.paths).toHaveLength(2);
  });

  it.each([
    String.raw`\frac{2}{3}`, String.raw`\dfrac{2}{3}`, String.raw`\tfrac{2}{3}`, String.raw`\int 2`,
    String.raw`\sum 2`, String.raw`\prod 2`, String.raw`\lim 2`, 'x^2', 'x_2', String.raw`\sqrt{2}`, '\u221a2',
    String.raw`\left(2+3\right)`, String.raw`\begin{matrix}2+3\end{matrix}`, String.raw`\unknown 2`,
  ])('rejects unsupported expression %s', (expression) => {
    expect(extractSafeGlyphSamplesFromExpression(expression, inline('2+3'))).toEqual([]);
  });

  it('rejects the physical ink of a stacked fraction, a miscount, and a deformed blob', () => {
    const stacked = [stroke([[1, 0], [3, 10]]), stroke([[0, 13], [19, 13]]), stroke([[8, 17], [4, 20], [1, 27], [8, 27]])];
    expect(extractSafeGlyphSamplesFromExpression('1/2', stacked)).toEqual([]);
    expect(extractSafeGlyphSamplesFromExpression('2+31', inline('2+3'))).toEqual([]);
    const scribble = stroke(Array.from({ length: 100 }, (_, i) => [i % 2 ? 14 : 0, i % 3 ? 24 : 0]));
    expect(extractSafeGlyphSamplesFromExpression('5', [scribble])).toEqual([]);
  });
});

describe('personal handwriting storage', () => {
  beforeEach(async () => { await clearPersonalGlyphBank(); });

  it('evicts by insertion order and retains six samples without changing another character', () => {
    const other = sampleFor('s');
    const empty: PersonalGlyphBankData = { s: [other] };
    const samples = Array.from({ length: MAX_SAMPLES_PER_GLYPH + 1 }, () => sampleFor('5'));
    const bank = samples.reduce((data, sample) => appendGlyphSampleToBank(data, '5', sample), empty);
    expect(bank['5']).toEqual(samples.slice(1));
    expect(bank.s).toEqual([other]);
    expect(empty['5']).toBeUndefined();
  });

  it('persists, reloads, deletes samples and characters, and clears with reactive notifications', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribePersonalGlyphBank(listener);
    const bank = { '5': [sampleFor('5'), sampleFor('5')], s: [sampleFor('s')] };
    try {
      await savePersonalGlyphBank(bank);
      expect((await inkDb.kv.get(PERSONAL_GLYPH_BANK_KEY))?.value).toEqual(bank);
      expect(await loadPersonalGlyphBank()).toEqual(bank);
      await deletePersonalGlyphSample('5', bank['5'][0].id);
      expect(getCachedPersonalGlyphBank()['5']).toEqual(bank['5'].slice(1));
      await deletePersonalGlyph('s');
      expect((await loadPersonalGlyphBank()).s).toBeUndefined();
      await clearPersonalGlyphBank();
      expect(await loadPersonalGlyphBank()).toEqual({});
      expect(listener).toHaveBeenCalledTimes(7);
    } finally {
      unsubscribe();
    }
  });

  it('sanitizes persisted records and preserves concurrent manual and automatic additions', async () => {
    const sample = sampleFor('5');
    await inkDb.kv.put({ key: PERSONAL_GLYPH_BANK_KEY, value: {
      '5': [null, sample, { ...sample, id: 'invalid', slantDeg: 25 }], invalid: [sample],
    } });
    expect(await loadPersonalGlyphBank()).toEqual({ '5': [sample] });
    await Promise.all([
      recordPersonalGlyphFromStrokes('5', inline('5'), 'manual'),
      recordPersonalGlyphFromStrokes('5', inline('5'), 'manual'),
      learnHandwritingFromAcceptedMath('5*6', inline('5*6')),
    ]);
    expect((await loadPersonalGlyphBank())['5'].map(({ source }) => source)).toEqual(['manual', 'manual', 'manual', 'auto']);
    expect(getCachedPersonalGlyphBank()['6']).toHaveLength(1);
  });

  it('orders a clear after an earlier asynchronous capture', async () => {
    await Promise.all([learnHandwritingFromAcceptedMath('5*6', inline('5*6')), clearPersonalGlyphBank()]);
    expect(await loadPersonalGlyphBank()).toEqual({});
  });
});
