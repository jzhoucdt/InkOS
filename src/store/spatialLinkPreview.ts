import { dataUrl, selectionPng } from '../canvas/clipboard';
import { objectCorners } from '../canvas/geometry';
import { resolveVirtualPagePaper } from '../canvas/paperRenderer';
import { inkDb } from '../db/inkDb';
import { enqueueLegacyStrokeIdsForCleanup } from '../db/legacyStrokeCleanup';
import { hasLegacyTranscriptionStrokeIds, stripLegacyTranscriptionStrokeIds } from '../engine/transcriptionFingerprint';
import { releaseCanvas } from '../pdf/pdfClipCapture';
import { renderPdfPage } from '../pdf/pdfPageLifetime';
import { pdfRasterPool, PdfRasterPriority } from '../pdf/pdfRasterPool';
import { getGuestShareAuthHeaders, useCollabStore } from './collabStore';
import type { BBox, CanvasTargetId, InkDocument, InkSelection, PaperConfig, SpatialAnchor, Stroke } from '../types/ink';
import type { TargetCollections } from './spatialLinks';

export interface SpatialAnchorPreviewOptions extends TargetCollections {
  collections?: TargetCollections;
  documents?: readonly InkDocument[];
  paper?: Partial<PaperConfig>;
  boardPaper?: PaperConfig;
  scratchpadPaper?: PaperConfig;
  padding?: number;
}

export interface SpatialAnchorPreview {
  dataUrl: string;
  width: number;
  height: number;
}

const cacheSize = 40;
const maxPreviewPixels = 2048;
const cache = new Map<string, { targetId: CanvasTargetId; preview: Promise<SpatialAnchorPreview | null> }>();

export function invalidateAnchorPreviewCache(targetId?: CanvasTargetId): void {
  if (!targetId) cache.clear();
  else for (const [key, entry] of cache) {
    if (entry.targetId === targetId) cache.delete(key);
  }
}

function previewSize(bounds: BBox, padding = 0) {
  const regionWidth = Math.max(1, bounds.maxX - bounds.minX + padding * 2);
  const regionHeight = Math.max(1, bounds.maxY - bounds.minY + padding * 2);
  const scale = Math.min(2, maxPreviewPixels / Math.max(regionWidth, regionHeight));
  return { scale, width: Math.ceil(regionWidth * scale), height: Math.ceil(regionHeight * scale) };
}

function intersects(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function positionedIntersects(item: Parameters<typeof objectCorners>[0], bounds: BBox): boolean {
  const corners = objectCorners(item);
  const xs = corners.map(({ x }) => x);
  const ys = corners.map(({ y }) => y);
  return intersects({ minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) }, bounds);
}

function paddedBounds(bounds: BBox, padding: number): BBox {
  return { minX: bounds.minX - padding, minY: bounds.minY - padding, maxX: bounds.maxX + padding, maxY: bounds.maxY + padding };
}

async function readTargetContent(targetId: CanvasTargetId, collections: TargetCollections): Promise<InkSelection> {
  const [strokes, notes, clips, images, docRefs] = await Promise.all([
    collections.strokesByTarget?.[targetId] ?? (async () => {
      const rows: Stroke[] = [];
      const legacyIds: string[] = [];
      await inkDb.strokes.where('targetId').equals(targetId).each((stroke) => {
        if (hasLegacyTranscriptionStrokeIds(stroke)) legacyIds.push(stroke.id);
        rows.push(stripLegacyTranscriptionStrokeIds(stroke));
      });
      if (legacyIds.length) enqueueLegacyStrokeIdsForCleanup(inkDb, legacyIds);
      return rows;
    })(),
    collections.notesByTarget?.[targetId] ?? inkDb.notes.where('targetId').equals(targetId).toArray(),
    collections.clipsByTarget?.[targetId] ?? inkDb.clips.where('targetId').equals(targetId).toArray(),
    collections.imagesByTarget?.[targetId] ?? inkDb.images.where('targetId').equals(targetId).toArray(),
    collections.docRefsByTarget?.[targetId] ?? inkDb.docRefs.where('targetId').equals(targetId).toArray(),
  ]);
  return { strokes: [...strokes], notes: [...notes], clips: [...clips], images: [...images], docRefs: [...docRefs], pageFrames: [...(collections.pageFramesByTarget?.[targetId] ?? [])] };
}

function readPaper(
  targetId: CanvasTargetId, doc: InkDocument | undefined, options: SpatialAnchorPreviewOptions, pageId: number,
): PaperConfig {
  const virtual = doc?.virtualPages?.find(({ id }) => id === pageId);
  const scratchpad = targetId.startsWith('pdf-scratch-');
  const defaults = scratchpad ? options.scratchpadPaper ?? options.boardPaper : options.boardPaper;
  const override = scratchpad ? doc?.scratchpadPaperOverride : doc?.paperOverride ?? doc?.paper;
  const root = doc?.parentWorkspaceId ? options.documents?.find(({ id }) => id === doc.parentWorkspaceId) : doc;
  const resource = root?.workspace?.resources.find((entry) => (entry.legacyTargetId ?? entry.targetId) === targetId);
  const paper = options.paper ?? resource?.paperOverride ?? (virtual && resolveVirtualPagePaper(virtual)) ?? override ?? defaults;
  return { tone: 'kokuyo', spacing: 28, opacity: 0.85, ...paper, pattern: 'blank' };
}

async function renderCanvasPreview(
  anchor: SpatialAnchor, options: SpatialAnchorPreviewOptions, doc: InkDocument | undefined, pageId: number, padding: number,
): Promise<SpatialAnchorPreview> {
  const content = await readTargetContent(anchor.targetId, options.collections ?? options);
  const bounds = paddedBounds(anchor.bbox, padding);
  const selection: InkSelection = {
    strokes: content.strokes.filter((stroke) => intersects(stroke.bbox, bounds)),
    notes: content.notes.filter((note) => positionedIntersects(note.collapsed ? { ...note, height: 32 } : note, bounds)),
    clips: content.clips.filter((clip) => positionedIntersects(clip, bounds)),
    images: content.images.filter((image) => positionedIntersects(image, bounds)),
    docRefs: content.docRefs?.filter((card) => positionedIntersects(card, bounds)),
    pageFrames: content.pageFrames.filter((frame) => positionedIntersects({ ...frame, width: frame.w, height: frame.h }, bounds)),
  };
  const { scale, width, height } = previewSize(anchor.bbox, padding);
  const png = await selectionPng(selection, {
    bounds: anchor.bbox, padding, scale, paper: readPaper(anchor.targetId, doc, options, pageId), layers: doc?.layers,
    docRefCover: (id) => options.documents?.find((entry) => entry.id === id && entry.trashedAt === null)?.coverDataUrl,
  });
  return { dataUrl: await dataUrl(png), width, height };
}

function cropToPage(bounds: BBox, width: number, height: number): BBox | null {
  const crop = {
    minX: Math.max(0, bounds.minX), minY: Math.max(0, bounds.minY),
    maxX: Math.min(width, bounds.maxX), maxY: Math.min(height, bounds.maxY),
  };
  return crop.maxX > crop.minX && crop.maxY > crop.minY ? crop : null;
}

function pdfRaster(docId: string, pageId: number, zoom: number) {
  const targetId = `pdf-page:${docId}:${pageId}`;
  const frame = [...document.querySelectorAll<HTMLElement>('[data-pdf-doc-id][data-pdf-page-id]')]
    .find(({ dataset }) => dataset.pdfDocId === docId && dataset.pdfPageId === String(pageId))
    ?? [...document.querySelectorAll<HTMLElement>('.pdf-page-frame [data-target-id]')]
      .find(({ dataset }) => dataset.targetId === targetId)?.closest<HTMLElement>('.pdf-page-frame');
  const canvas = frame?.querySelector<HTMLCanvasElement>('canvas.pdf-page-raster');
  if (!canvas || canvas.hidden || !canvas.width || !canvas.height || frame?.querySelector('.pdf-page-status')) return null;
  const rect = canvas.getBoundingClientRect();
  const width = Number(frame?.dataset.pdfPageWidth) || (rect.width / zoom) || canvas.width;
  const height = Number(frame?.dataset.pdfPageHeight) || (rect.height / zoom) || canvas.height;
  return { canvas, width, height, scaleX: canvas.width / width, scaleY: canvas.height / height };
}

async function renderRasterCrop(getRaster: () => ReturnType<typeof pdfRaster>, bounds: BBox): Promise<SpatialAnchorPreview | null> {
  const raster = getRaster();
  if (!raster) return null;
  const crop = cropToPage(bounds, raster.width, raster.height);
  if (!crop) return null;
  const { scale, width, height } = previewSize(crop);
  return pdfRasterPool.schedule({ pixels: width * height, priority: PdfRasterPriority.Background,
    signal: new AbortController().signal,
    run: () => {
      const current = getRaster();
      if (!current) return null;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      try {
        const context = canvas.getContext('2d');
        if (!context) return null;
        const regionWidth = crop.maxX - crop.minX;
        const regionHeight = crop.maxY - crop.minY;
        context.drawImage(current.canvas, crop.minX * current.scaleX, crop.minY * current.scaleY,
          regionWidth * current.scaleX, regionHeight * current.scaleY, 0, 0, regionWidth * scale, regionHeight * scale);
        return { dataUrl: canvas.toDataURL('image/png'), width, height };
      } finally { releaseCanvas(canvas); }
    },
  }).promise;
}

async function renderPdfBlobCrop(doc: InkDocument, sha256: string, pageId: number, bounds: BBox): Promise<SpatialAnchorPreview | null> {
  const blob = (await inkDb.blobs.get(sha256))?.blob;
  const shareHeaders = getGuestShareAuthHeaders();
  if (!blob && !shareHeaders) return null;
  const { loadPdf } = await import('../pdf/pdfLoader');
  let input;
  if (blob) input = new Uint8Array(await blob.arrayBuffer());
  else if (shareHeaders) {
    const { openPdfSourceWithWaterfall } = await import('../sync/pdfBlobSource');
    const shared = await openPdfSourceWithWaterfall({ serverUrl: useCollabStore.getState().serverUrl, shareHeaders },
      { docId: doc.id, name: doc.title, sha256 });
    input = shared.mode === 'range' ? shared.rangeTransport : shared.bytes;
  }
  if (!input) return null;
  const source = loadPdf(input);
  const controller = new AbortController();
  const render = async () => {
    const pdf = await source.promise;
    if (pageId < 1 || pageId > pdf.numPages) return null;
    const page = await pdf.getPage(pageId);
    try {
      const viewport = page.getViewport({ scale: 1 });
      const crop = cropToPage(bounds, viewport.width, viewport.height);
      if (!crop) return null;
      const { scale, width, height } = previewSize(crop);
      return await pdfRasterPool.schedule({ pixels: width * height, priority: PdfRasterPriority.Background,
        signal: controller.signal,
        run: async (signal) => {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          try {
            await renderPdfPage(page, {
              canvas, viewport: page.getViewport({ scale, offsetX: -crop.minX * scale, offsetY: -crop.minY * scale }),
            }, signal);
            return { dataUrl: canvas.toDataURL('image/png'), width, height };
          } finally { releaseCanvas(canvas); }
        },
      }).promise;
    } finally { page.cleanup(); }
  };
  try {
    const rendering = render();
    return await ('failure' in input
      ? Promise.race([rendering, input.failure.then((error) => { throw error; })])
      : rendering);
  } finally {
    controller.abort();
    await source.destroy();
  }
}

async function renderPreview(
  anchor: SpatialAnchor, options: SpatialAnchorPreviewOptions, padding: number,
): Promise<SpatialAnchorPreview | null> {
  const doc = options.documents?.find(({ id }) => id === anchor.docId) ?? await inkDb.documents.get(anchor.docId).catch(() => undefined);
  const pdf = anchor.targetId.startsWith('pdf-page:');
  if (anchor.targetId.startsWith('docx-page:')) {
    const blob = doc?.sourceSha256 && (await inkDb.blobs.get(doc.sourceSha256))?.blob;
    if (!blob) return null;
    const { convertDocx, DOCX_PAGE_WIDTH, DOCX_PAGE_HEIGHT } = await import('../engine/docxConverter');
    const crop = cropToPage(paddedBounds(anchor.bbox, padding), DOCX_PAGE_WIDTH, DOCX_PAGE_HEIGHT);
    if (!crop) return null;
    const converted = await convertDocx(new Uint8Array(await blob.arrayBuffer()));
    const html = converted.pages[Number(anchor.targetId.split(':').at(-1)) - 1];
    if (html === undefined) return null;
    const { captureDocxRegion } = await import('../export/pdfExport');
    return captureDocxRegion(html, crop);
  }
  const pageId = pdf ? Number(anchor.targetId.slice(anchor.targetId.lastIndexOf(':') + 1)) : 0;
  if (!pdf || doc?.virtualPages?.some(({ id }) => id === pageId)) {
    return renderCanvasPreview(anchor, options, doc, pageId, padding);
  }
  const bounds = paddedBounds(anchor.bbox, padding);
  const getRaster = () => pdfRaster(anchor.docId, pageId, doc?.readingState.zoom || 1);
  const raster = getRaster();
  if (raster && Math.min(raster.scaleX, raster.scaleY) >= previewSize(bounds).scale) {
    const preview = await renderRasterCrop(getRaster, bounds);
    if (preview) return preview;
  }
  if (doc?.sourceSha256) {
    const crisp = await renderPdfBlobCrop(doc, doc.sourceSha256, pageId, bounds).catch(() => null);
    if (crisp) return crisp;
  }
  return renderRasterCrop(getRaster, bounds);
}

export function renderSpatialAnchorPreview(
  anchor: SpatialAnchor, options: SpatialAnchorPreviewOptions = {},
): Promise<SpatialAnchorPreview | null> {
  if (typeof document === 'undefined' || typeof CanvasRenderingContext2D === 'undefined') return Promise.resolve(null);
  const { bbox, targetId, docId } = anchor;
  if (!Object.values(bbox).every(Number.isFinite) || bbox.minX > bbox.maxX || bbox.minY > bbox.maxY) return Promise.resolve(null);
  const padding = Number.isFinite(options.padding) ? Math.max(0, options.padding!) : 12;
  const doc = options.documents?.find(({ id }) => id === docId);
  const virtualPage = targetId.startsWith('pdf-page:')
    ? Number(targetId.slice(targetId.lastIndexOf(':') + 1)) : 0;
  const paper = readPaper(targetId, doc, options, virtualPage);
  const key = JSON.stringify([targetId, docId, bbox.minX, bbox.minY, bbox.maxX, bbox.maxY, padding, paper, doc?.sourceSha256]);
  const known = cache.get(key);
  if (known) {
    cache.delete(key);
    cache.set(key, known);
    return known.preview;
  }
  const preview = renderPreview(anchor, options, padding).catch(() => null).then((result) => {
    if (!result && cache.get(key)?.preview === preview) cache.delete(key);
    return result;
  });
  cache.set(key, { targetId, preview });
  if (cache.size > cacheSize) cache.delete(cache.keys().next().value!);
  return preview;
}
