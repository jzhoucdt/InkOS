import JSZip from 'jszip';
import { degrees, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFStream, decodePDFRawStream } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { selectionPng } from '../../canvas/clipboard';
import { emptySelection, strokeBounds } from '../../canvas/geometry';
import { getArtboardBounds, makeArtboard } from '../../canvas/paperRenderer';
import { computeContentBounds, generateAnnotatedPdf, generateCanvasPdf, generateSvg, makeInkOSPackage, parsePageRange, readInkOSPackage } from '../../export/exportEngine';
import { createDefaultLayers } from '../../store/layers';
import type { InkDocument, InkSelection, Stroke } from '../../types/ink';
import { shapeFromDrag, shapeStrokePoints } from '../shapeStroke';

const board: InkDocument = {
  id: 'phase1-board', title: 'Board', kind: 'board', folderId: null, starred: true, pinned: false, tags: ['test'],
  coverDataUrl: null, sourceSha256: null, trashedAt: null, pageCount: 1, syncState: 'unsynced',
  readingState: { page: 1, scrollY: 0, zoom: 1.4, cameraX: -84, cameraY: 75, scratchpadOpen: false, scratchpadSplitRatio: .38 },
  createdAt: 1, updatedAt: 4, lastOpenedAt: 3, artboard: makeArtboard('a4-portrait'),
};

const points: Stroke['points'] = [
  { x: 10, y: 30, pressure: .3, tiltX: 4, tiltY: 10, timestamp: 5 },
  { x: 55, y: 65, pressure: .8, tiltX: -2, tiltY: 18, timestamp: 10 },
];

const brush: Stroke['brush'] = { id: 'brush', name: 'Fountain', kind: 'fountain', color: '#1e2955', size: 4, opacity: .8, smoothing: .4 };
const stroke: Stroke = { id: 'stroke', targetId: 'board:phase1-board', layerId: 'annotation', brush, points, pressureGamma: 1.25,
  bbox: strokeBounds({ points, brush }), cluster_id: 'C1', dirty: true, createdAt: 1, updatedAt: 3 };
const content: InkSelection = { ...emptySelection, strokes: [stroke] };
const image: InkSelection['images'][number] = { id: 'export-image', targetId: stroke.targetId, layerId: 'custom:art',
  x: 0, y: 0, width: 48, height: 48, createdAt: 1, imageDataUrl: 'data:image/png;base64,aW1hZ2U=' };

const mask = shapeFromDrag({ shapeKind: 'rounded-rect', fillMode: 'fill', color: '#AA1111', fillColor: '#E7DDC4',
  strokeWidth: 2, opacity: .35, maskReveal: true }, { x: 10, y: 10 }, { x: 120, y: 70 }, false);
const maskStroke: Stroke = { ...stroke, id: 'mask', layerId: 'tool:shape', shape: mask, points: shapeStrokePoints(mask, 1),
  bbox: { minX: 9, minY: 9, maxX: 121, maxY: 71 } };
const neonBrush = { ...brush, kind: 'neon' as const, color: '#10E860' };
const neonStroke: Stroke = { ...stroke, id: 'neon', layerId: 'tool:neon', brush: neonBrush,
  bbox: strokeBounds({ points, brush: neonBrush }) };

describe('parsePageRange', () => {
  it('parses commas, ranges and surrounding whitespace in page order', () => {
    expect(parsePageRange('1, 3-5, 12', 15)).toEqual([1, 3, 4, 5, 12]);
    expect(parsePageRange(' 5 – 3， 2 ', 15)).toEqual([2, 3, 4, 5]);
  });

  it('deduplicates overlapping ranges', () => {
    expect(parsePageRange('5, 1-3, 3-5, 2', 10)).toEqual([1, 2, 3, 4, 5]);
  });

  it('clamps both bounds, skips malformed entries and handles empty documents', () => {
    expect(parsePageRange('0, 3-9, 100, ? , 1.5', 5)).toEqual([1, 3, 4, 5]);
    expect(parsePageRange('1-12', 0)).toEqual([]);
    expect(parsePageRange('', 4)).toEqual([]);
  });
});

describe('InkOS package v1', () => {
  it('round-trips untouched point samples, brush settings, clusters and frame dimensions', async () => {
    const bytes = await makeInkOSPackage({ document: board, content, layers: [{ id: 'annotation', name: 'Annotation', visible: true, locked: false }] });
    const zip = await JSZip.loadAsync(bytes);
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
    expect(manifest.schemaVersion).toBe('1.0');
    expect(manifest.strokes[0].points).toEqual(points);
    const restored = await readInkOSPackage(bytes);
    expect(restored.document).toEqual(board);
    expect(restored.content.strokes[0]).toEqual(stroke);
    expect(restored.frames).toEqual([board.artboard]);
    expect(restored.clusters).toEqual([{ id: 'C1', targetId: stroke.targetId, strokeIds: [stroke.id] }]);
  });

  it('includes the original source bytes under their SHA-256 key and verifies its digest', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const sourceBytes = new Uint8Array(await pdf.save());
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', sourceBytes));
    const sourceSha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const document: InkDocument = { ...board, kind: 'pdf', sourceSha256, artboard: undefined,
      virtualPages: [{ id: 2, afterPage: 1, paper: 'blank' }], hiddenPages: [1] };
    const backup = await makeInkOSPackage({ document, content: emptySelection, layers: [], sourceBytes });
    const restored = await readInkOSPackage(backup);
    expect(restored.sourceBytes).toEqual(sourceBytes);
    expect(restored.document).toMatchObject({ virtualPages: document.virtualPages, hiddenPages: document.hiddenPages });
    const zip = await JSZip.loadAsync(backup);
    zip.file(`source/${sourceSha256}.pdf`, 'changed payload');
    await expect(readInkOSPackage(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow('校验失败');
  });

  it('round-trips layer takeover, custom item layers, and both paper overrides', async () => {
    const layers = [...createDefaultLayers(), { id: 'custom:art', name: 'Art', visible: true, locked: false, opacity: .4 }];
    const document: InkDocument = { ...board, layers, layerMode: 'manual', activeLayerId: 'custom:art',
      paperOverride: { tone: 'sepia', pattern: 'grid', spacing: 24, opacity: .5 },
      scratchpadPaperOverride: { tone: 'dark', pattern: 'ruled', spacing: 32, opacity: .6 } };
    const source = { ...content, images: [image] };
    const restored = await readInkOSPackage(await makeInkOSPackage({ document, layers, content: source }));
    expect(restored.document).toEqual(document);
    expect(restored.layers).toEqual(layers);
    expect(restored.content).toEqual(source);
  });

  it('normalizes legacy system layer flags and keeps legacy ink intact', async () => {
    const layers = [
      { id: 'base', name: 'Source', visible: false, locked: true },
      { id: 'main', name: 'Ink', visible: true, locked: false },
      { id: 'annotation', name: 'Annotation', visible: true, locked: false },
      { id: 'ai-notes', name: 'AI', visible: true, locked: true },
    ];
    const restored = await readInkOSPackage(await makeInkOSPackage({ document: board, layers, content }));
    expect(restored.layers.map(({ id }) => id)).toEqual(createDefaultLayers().map(({ id }) => id));
    expect(restored.layers[0]).toMatchObject({ visible: false, locked: true, opacity: 1 });
    expect(restored.layers.at(-1)).toMatchObject({ visible: true, locked: true, opacity: 1 });
    expect(restored.content.strokes).toEqual([stroke]);
    expect(restored.paper).toBeUndefined();
  });

  it('round-trips neon ink and revealed shape masks', async () => {
    const selection = { ...emptySelection, strokes: [neonStroke, { ...maskStroke, shape: { ...mask, revealed: true } }] };
    const restored = await readInkOSPackage(await makeInkOSPackage({ document: board, layers: createDefaultLayers(), content: selection }));
    expect(restored.content).toEqual(selection);
  });
});

describe('vector export and artboards', () => {
  it('generates SVG markup and a valid vector canvas PDF', async () => {
    const bounds = computeContentBounds(content, 5)!;
    const svg = generateSvg(content, bounds);
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    expect(svg).toContain('<path d="M');
    expect(svg).toContain(brush.color);
    const pdf = await generateCanvasPdf(content, bounds);
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe('%PDF-');
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
  });

  it('preserves the covered and revealed tape styles and emits neon glow marks in vector exports', async () => {
    const covered = { ...emptySelection, strokes: [neonStroke, maskStroke] };
    const revealed = { ...covered, strokes: [neonStroke, { ...maskStroke, shape: { ...mask, revealed: true } }] };
    const bounds = computeContentBounds(covered)!;
    const coveredSvg = generateSvg(covered, bounds);
    const revealedSvg = generateSvg(revealed, bounds);
    expect(coveredSvg).toContain('fill="#E7DDC4" opacity="1"');
    expect(coveredSvg).toContain('stroke-width="0.7"');
    expect(coveredSvg).not.toContain('stroke-dasharray="5 4"');
    expect(coveredSvg).toContain('<feGaussianBlur');
    expect(coveredSvg.match(/stroke="#10E860"/g)).toHaveLength(3);
    expect(revealedSvg).toContain('fill="#E7DDC4" opacity="0.14"');
    expect(revealedSvg).toContain('stroke-dasharray="5 4"');

    for (const [selection, isRevealed] of [[covered, false], [revealed, true]] as const) {
      const pdf = await PDFDocument.load(await generateCanvasPdf(selection, bounds));
      const streams = pdf.getPage(0).node.Contents() as PDFArray;
      const stream = streams.lookup(streams.size() - 1, PDFRawStream);
      const operators = new TextDecoder().decode(decodePDFRawStream(stream).decode());
      expect(operators.includes('[5 4] 0 d')).toBe(isRevealed);
      expect(operators).toContain(' f\n'.trimStart());
      expect(operators.match(/\nS\n/g)!.length).toBeGreaterThan(4);
    }
  });

  it('preserves selected original pages, flattens vector ink and appends companion pages', async () => {
    const source = await PDFDocument.create();
    source.addPage([200, 300]);
    const originalSecond = source.addPage([220, 320]);
    originalSecond.setRotation(degrees(90));
    const pdf = await generateAnnotatedPdf(await source.save(), {
      docId: 'pdf-test', pages: [2, 3], virtualPages: [{ id: 3, afterPage: 2, paper: 'grid' }], includeScratchpad: true,
      getContent: (targetId) => targetId === 'pdf-page:pdf-test:2' || targetId === 'pdf-scratch-page:pdf-test:3'
        ? { ...content, strokes: [{ ...stroke, targetId }] } : emptySelection,
    });
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe('%PDF-');
    const restored = await PDFDocument.load(pdf);
    expect(restored.getPageCount()).toBe(3);
    expect(restored.getPage(0).getRotation().angle).toBe(90);
    const streams = restored.getPage(0).node.Contents() as PDFArray;
    const inkStream = streams.lookup(streams.size() - 1, PDFRawStream);
    const inkOperators = new TextDecoder().decode(decodePDFRawStream(inkStream).decode());
    expect(inkOperators).toContain('0 1 -1 0 0 0 cm');
    expect(inkOperators).toContain(' c\n');
  });

  it('exports visible PDF page numbers with their stable annotation IDs', async () => {
    const source = await PDFDocument.create();
    source.addPage([200, 300]);
    source.addPage([220, 320]);
    source.addPage([240, 340]);
    const targets: string[] = [];
    const pdf = await PDFDocument.load(await generateAnnotatedPdf(await source.save(), {
      docId: 'pdf-test', pages: [1, 2], hiddenPages: [1, 3], virtualPages: [{ id: 4, afterPage: 1, paper: 'blank' }],
      getContent: (target) => { targets.push(target); return emptySelection; },
    }));

    expect(pdf.getPageCount()).toBe(2);
    expect(pdf.getPage(1).getSize()).toEqual({ width: 220, height: 320 });
    expect(targets).toEqual(['pdf-page:pdf-test:4', 'pdf-page:pdf-test:2']);
    expect(source.getPageCount()).toBe(3);
  });

  it('stacks image and ink by layer order, preserving insertion order and multiplying opacity', () => {
    const layers = createDefaultLayers().map((layer) => layer.id === 'tool:highlighter' ? { ...layer, opacity: .5 }
      : layer.id === 'tool:text' ? { ...layer, visible: false } : layer);
    const highlighter: Stroke = { ...stroke, id: 'highlighter', layerId: 'main', brush: { ...brush, kind: 'highlighter', color: '#ffe100' } };
    const second: Stroke = { ...stroke, id: 'second', brush: { ...brush, color: '#123abc' } };
    const note: InkSelection['notes'][number] = { ...image, layerId: 'tool:text', content: 'Hidden note', collapsed: false, height: 100, updatedAt: 1 };
    const selection = { ...emptySelection, strokes: [stroke, highlighter, second], images: [image], notes: [note] };
    const bounds = computeContentBounds(selection)!;
    const svg = generateSvg(selection, bounds, undefined, 1, layers);
    expect(svg.indexOf(image.imageDataUrl)).toBeLessThan(svg.indexOf('#ffe100'));
    expect(svg.indexOf('#ffe100')).toBeLessThan(svg.indexOf(brush.color));
    expect(svg.indexOf(brush.color)).toBeLessThan(svg.indexOf(second.brush.color));
    expect(svg).toContain('fill="#ffe100" opacity="0.4"');
    expect(svg).not.toContain('Hidden note');
    const raised = [...layers.filter(({ id }) => id !== 'tool:images'), layers.find(({ id }) => id === 'tool:images')!];
    const raisedSvg = generateSvg(selection, bounds, undefined, 1, raised);
    expect(raisedSvg.indexOf(image.imageDataUrl)).toBeGreaterThan(raisedSvg.indexOf(second.brush.color));
  });

  it('paints PNG images below legacy highlighter ink and applies each layer opacity', async () => {
    const layers = createDefaultLayers().map((layer) => layer.id === 'tool:images' ? { ...layer, opacity: .3 }
      : layer.id === 'tool:highlighter' ? { ...layer, opacity: .5 } : layer);
    const highlighter: Stroke = { ...stroke, id: 'png-highlighter', layerId: 'annotation', brush: { ...brush, kind: 'highlighter' } };
    const selection = { ...emptySelection, strokes: [highlighter], images: [image] };
    const operations: [string, number, string?][] = [];
    const context = {
      globalAlpha: 1, globalCompositeOperation: 'source-over', scale: vi.fn(), translate: vi.fn(), rotate: vi.fn(), transform: vi.fn(),
      save: vi.fn(), restore: vi.fn(),
      drawImage() { operations.push(['image', this.globalAlpha]); },
      fill() { operations.push(['ink', this.globalAlpha, this.globalCompositeOperation]); },
    };
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context, toBlob: (complete: (blob: Blob) => void) => complete(new Blob()) }) });
    vi.stubGlobal('Image', class { decode() { return Promise.resolve(); } });
    vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} quadraticCurveTo() {} closePath() {} });
    try {
      await selectionPng(selection, { layers });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(operations).toEqual([['image', .3], ['ink', .4, 'multiply']]);
  });

  it('applies base layer visibility and opacity to the source PDF while preserving its geometry', async () => {
    const source = await PDFDocument.create();
    const page = source.addPage([300, 400]);
    page.setCropBox(10, 20, 200, 300);
    page.setRotation(degrees(270));
    page.drawText('Source');
    const bytes = await source.save();
    const options = { docId: 'pdf-test', pages: [1], getContent: () => content };
    const exportPage = async (visible: boolean) => {
      const layers = createDefaultLayers().map((layer) => layer.id === 'base' ? { ...layer, visible, opacity: .35 } : layer);
      return (await PDFDocument.load(await generateAnnotatedPdf(bytes, { ...options, layers }))).getPage(0);
    };
    const faded = await exportPage(true);
    const resources = faded.node.Resources()!;
    const forms = resources.lookup(PDFName.of('XObject'), PDFDict);
    const form = forms.lookup(forms.keys()[0], PDFStream);
    expect(form.dict.lookup(PDFName.of('Group'), PDFDict).lookup(PDFName.of('S'), PDFName).asString()).toBe('/Transparency');
    const graphics = resources.lookup(PDFName.of('ExtGState'), PDFDict);
    expect(graphics.keys().map((key) => graphics.lookup(key, PDFDict).lookup(PDFName.of('ca'), PDFNumber).asNumber())).toContain(.35);
    const hidden = await exportPage(false);
    for (const page of [faded, hidden]) {
      expect(page.getCropBox()).toEqual({ x: 10, y: 20, width: 200, height: 300 });
      expect(page.getRotation().angle).toBe(270);
    }
    expect(hidden.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.keys() ?? []).toEqual([]);
  });

  it('flattens native PDF annotations into the partially faded substrate', async () => {
    const source = await PDFDocument.create();
    const originalPage = source.addPage([200, 300]);
    originalPage.setRotation(degrees(90));
    originalPage.node.addAnnot(source.context.register(source.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 20, 60, 80] })));
    const getViewport = vi.fn(({ scale }: { scale: number }) => ({ width: 200 * scale, height: 300 * scale }));
    const render = vi.fn(() => ({ promise: Promise.resolve() }));
    const cleanup = vi.fn();
    const getPage = vi.fn(async () => ({ getViewport, render, cleanup, view: [0, 0, 200, 300] }));
    const destroy = vi.fn(async () => {});
    vi.doMock('../../pdf/pdfLoader', () => ({ loadPdf: () => ({ promise: Promise.resolve({ getPage }), destroy }) }));
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jq8sAAAAASUVORK5CYII='), (char) => char.charCodeAt(0));
    let encodedSize: number[] | undefined;
    const canvas = {
      width: 0,
      height: 0,
      toBlob(complete: (blob: Blob) => void) {
        setTimeout(() => {
          encodedSize = [this.width, this.height];
          complete(new Blob([png]));
        }, 0);
      },
    };
    vi.stubGlobal('document', { createElement: () => canvas });
    try {
      const layers = createDefaultLayers().map((layer) => layer.id === 'base' ? { ...layer, opacity: .5 } : layer);
      const pdf = await generateAnnotatedPdf(await source.save(), { docId: 'pdf-test', pages: [1], layers, getContent: () => emptySelection });
      const page = (await PDFDocument.load(pdf)).getPage(0);
      const forms = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
      expect(forms.lookup(forms.keys()[0], PDFStream).dict.lookup(PDFName.of('Subtype'), PDFName).asString()).toBe('/Image');
      expect(page.getRotation().angle).toBe(90);
      expect(getPage).toHaveBeenCalledWith(1);
      expect(getViewport).toHaveBeenCalledWith({ scale: 2, rotation: 0 });
      expect(render).toHaveBeenCalledWith(expect.objectContaining({ background: 'transparent' }));
      expect(encodedSize).toEqual([400, 600]);
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
      expect(destroy).toHaveBeenCalledOnce();
      expect(cleanup).toHaveBeenCalledExactlyOnceWith();
      expect(cleanup).toHaveBeenCalledBefore(destroy);
    } finally {
      vi.doUnmock('../../pdf/pdfLoader');
      vi.unstubAllGlobals();
    }
  });

  it('uses the requested preset dimensions and offset artboard bounds', () => {
    expect(makeArtboard('a4-portrait')).toEqual({ preset: 'a4-portrait', width: 794, height: 1123 });
    expect(makeArtboard('a4-landscape')).toEqual({ preset: 'a4-landscape', width: 1123, height: 794 });
    expect(makeArtboard('a3-portrait')).toEqual({ preset: 'a3-portrait', width: 1123, height: 1587 });
    expect(makeArtboard('16:9')).toEqual({ preset: '16:9', width: 1920, height: 1080 });
    expect(makeArtboard('4:3')).toEqual({ preset: '4:3', width: 1600, height: 1200 });
    expect(getArtboardBounds(makeArtboard('infinite'))).toBeUndefined();
    expect(getArtboardBounds({ ...makeArtboard('custom', 400, 250), x: -30, y: 5 })).toEqual({ minX: -30, minY: 5, maxX: 370, maxY: 255 });
  });

  it('computes padded content bounds with non-stroke objects and collapsed notes', () => {
    expect(computeContentBounds(emptySelection)).toBeNull();
    expect(computeContentBounds(content, 2)).toEqual({ minX: 5, minY: 25, maxX: 60, maxY: 70 });
    const note = { id: 'note', targetId: stroke.targetId, x: -20, y: -4, width: 60, height: 200,
      content: '$x^2$', collapsed: true, createdAt: 1, updatedAt: 1 };
    expect(computeContentBounds({ ...content, notes: [note] }, 8)).toEqual({ minX: -28, minY: -12, maxX: 66, maxY: 76 });
  });
});
