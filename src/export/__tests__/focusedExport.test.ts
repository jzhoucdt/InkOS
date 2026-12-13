import 'fake-indexeddb/auto';
import { PDFDocument } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { exportDocuments, type ExportOptions, type FocusedExportContext } from '../exportEngine';
import { createDefaultLayers } from '../../store/layers';
import { useInkStore } from '../../store/useInkStore';
import type { InkDocument, Stroke } from '../../types/ink';

function document(id: string, kind: InkDocument['kind']): InkDocument {
  return {
    id, title: id, kind, folderId: null, tags: [], starred: false, pinned: false, trashedAt: null,
    coverDataUrl: null, sourceSha256: kind === 'board' ? null : 'source-hash', pageCount: kind === 'board' ? 0 : 3,
    syncState: 'unsynced', readingState: { page: 1, scrollY: 0, zoom: 1, cameraX: 0, cameraY: 0,
      scratchpadOpen: false, scratchpadSplitRatio: .4 }, lastOpenedAt: 0, createdAt: 1, updatedAt: 1,
  };
}

const options: ExportOptions = {
  mode: 'canvas', format: 'svg', canvasScope: 'content', pageScope: 'all', padding: 0,
  scale: 1, paper: false, scratchpad: false, range: '',
};

describe('focused exports', () => {
  beforeEach(async () => {
    useInkStore.setState({ ...useInkStore.getInitialState(), layers: createDefaultLayers() }, true);
    await inkDb.open();
  });

  afterEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.delete();
  });

  it('uses the focused target and its label when exporting a named canvas', async () => {
    const root = document('focused-root', 'board');
    const targetId = 'workspace-canvas:focused-root:second-canvas';
    const otherTargetId = 'workspace-canvas:focused-root:first-canvas';
    const brush: Stroke['brush'] = { id: 'gel', name: 'Gel', kind: 'gel', color: '#F15A24', size: 3, opacity: 1, smoothing: 0 };
    const stroke: Stroke = {
      id: 'focused-stroke', targetId, layerId: 'tool:gel', brush, points: [
        { x: 1, y: 1, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 1 },
        { x: 30, y: 20, pressure: .5, tiltX: 0, tiltY: 0, timestamp: 2 },
      ], bbox: { minX: 0, minY: 0, maxX: 32, maxY: 22 }, cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
    };
    const otherStroke: Stroke = { ...stroke, id: 'unfocused-stroke', targetId: otherTargetId,
      brush: { ...brush, color: '#0000FF' } };
    useInkStore.setState({ documents: [root] });
    await Promise.all([inkDb.documents.put(root), inkDb.strokes.bulkPut([stroke, otherStroke])]);

    const focused: FocusedExportContext = {
      kind: 'canvas', targetId, livePage: null, ownerDoc: root, rootDoc: root,
      resource: { id: 'second-canvas', kind: 'canvas', targetId, label: '第二张画布', createdAt: 1 },
    };
    const file = await exportDocuments([root], options, { focused });
    const svg = await file.blob.text();

    expect(file.name).toBe('第二张画布.svg');
    expect(svg.toLowerCase()).toContain('#f15a24');
    expect(svg.toLowerCase()).not.toContain('#0000ff');
  });

  it('exports the live PDF page instead of the persisted page', async () => {
    const source = await PDFDocument.create();
    source.addPage([200, 300]);
    source.addPage([420, 620]);
    source.addPage([800, 1000]);
    const pdfBytes = await source.save();
    const pdf = { ...document('live-pdf', 'pdf'), readingState: { ...document('live-pdf', 'pdf').readingState, page: 1 } };
    await Promise.all([inkDb.documents.put(pdf), inkDb.blobs.put({ sha256: pdf.sourceSha256!, blob: new Blob([Uint8Array.from(pdfBytes)]) })]);
    useInkStore.setState({ documents: [pdf] });

    const focused: FocusedExportContext = {
      kind: 'pdf', targetId: 'pdf-page:live-pdf:2', livePage: 2, ownerDoc: pdf, rootDoc: pdf, resource: null,
    };
    const file = await exportDocuments([pdf], { ...options, mode: 'annotated-pdf', pageScope: 'current' }, { focused });
    const exported = await PDFDocument.load(await file.blob.arrayBuffer());

    expect(exported.getPageCount()).toBe(1);
    expect(exported.getPage(0).getSize()).toEqual({ width: 420, height: 620 });
  });
});
