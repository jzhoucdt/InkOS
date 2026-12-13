import { describe, expect, it } from 'vitest';
import type { Stroke } from '../../types/ink';
import { assignDirtyClusters } from '../cluster';
import { generateSamplePdfBytes } from '../samplePdf';

function stroke(id: string, x: number, dirty: boolean, targetId: Stroke['targetId'] = 'board:sample'): Stroke {
  return {
    id,
    targetId,
    layerId: 'main',
    brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#111111', size: 2, opacity: 1, smoothing: 0 },
    points: [],
    bbox: { minX: x, minY: 0, maxX: x + 10, maxY: 10 },
    cluster_id: null,
    dirty,
    createdAt: 1,
    updatedAt: 2,
  };
}

describe('assignDirtyClusters', () => {
  it('uses connected components and preserves dirty flags and input order', () => {
    const input = [stroke('a', 0, true), stroke('b', 100, false), stroke('c', 19, true), stroke('d', 38, false)];
    const output = assignDirtyClusters(input, 9);
    expect(output.map(({ id, cluster_id, dirty }) => [id, cluster_id, dirty])).toEqual([
      ['a', 'C1', true], ['b', 'C2', false], ['c', 'C1', true], ['d', 'C1', false],
    ]);
    expect(input.every(({ cluster_id }) => cluster_id === null)).toBe(true);
  });

  it('keeps coincident strokes on different targets in separate groups', () => {
    const input = [stroke('a', 0, true, 'pdf-page:one:1'), stroke('b', 0, true, 'pdf-page:one:2')];
    expect(assignDirtyClusters(input, 100).map(({ cluster_id }) => cluster_id)).toEqual(['C1', 'C2']);
    expect(assignDirtyClusters([])).toEqual([]);
  });
});

describe('generateSamplePdfBytes', () => {
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

  it('generates a PDF header, trailer, and page tree for 12 pages', () => {
    const bytes = generateSamplePdfBytes(12);
    const pdf = decode(bytes);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(pdf.startsWith('%PDF-')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdf).toContain('/Type /Pages /Count 12');
    expect(pdf.match(/\/Type \/Page\b/g)).toHaveLength(12);
    expect(pdf).toContain('A Model for Active Reading');
    expect(pdf).toContain('From Evidence to Synthesis');
    expect(generateSamplePdfBytes()).toEqual(bytes);
  });

  it('writes byte-accurate object offsets and stream lengths', () => {
    const bytes = generateSamplePdfBytes(2);
    const pdf = decode(bytes);
    const start = Number(pdf.match(/startxref\n(\d+)\n%%EOF/)?.[1]);
    const [label, count, free, ...entries] = decode(bytes.slice(start)).split('\n');
    expect(label).toBe('xref');
    expect(count).toBe('0 11');
    expect(free).toBe('0000000000 65535 f ');
    for (let index = 0; index < 10; index += 1) {
      expect(entries[index]).toMatch(/^\d{10} 00000 n $/);
      const offset = Number(entries[index].slice(0, 10));
      expect(decode(bytes.slice(offset, offset + 10))).toMatch(new RegExp(`^${index + 1} 0 obj\\n`));
    }
    for (const [, length, content] of pdf.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) {
      expect(new TextEncoder().encode(content)).toHaveLength(Number(length));
    }
    expect(() => generateSamplePdfBytes(0)).toThrow(RangeError);
    expect(() => generateSamplePdfBytes(1.5)).toThrow(RangeError);
  });
});
