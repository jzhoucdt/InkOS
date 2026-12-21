import { dataUrl, selectionPng } from '../canvas/clipboard';
import { emptySelection } from '../canvas/geometry';
import { groupLayerContent, visibleLayerContent } from '../canvas/layerContent';
import { getArtboardBounds } from '../canvas/paperRenderer';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { normalizeLayers } from '../store/layers';
import { documentContent as readDocumentContent, documentSourceForExport, workspaceTransfer } from '../store/library';
import { resolveBoardPaper, resolveScratchpadPaper, selectDocumentLayers, useInkStore } from '../store/useInkStore';
import { resolveBoardCanvasTarget } from '../store/workspaceModel';
import { documentIdForTarget } from '../sync/syncClient';
import type { CanvasTargetId, InkDocument, InkSelection, LayerMeta, WorkspaceResource } from '../types/ink';
import { loadPageFramePreviews } from './pageFramePreviews';
import { area, computeContentBounds, generateSvg } from './vectorExport';

export type { InkOSBackup } from './backupFormat';
export async function makeInkOSPackage(...args: Parameters<typeof import('./backupFormat').makeInkOSPackage>) {
  return (await import('./backupFormat')).makeInkOSPackage(...args);
}
export async function readInkOSPackage(...args: Parameters<typeof import('./backupFormat').readInkOSPackage>) {
  return (await import('./backupFormat')).readInkOSPackage(...args);
}
export async function generateAnnotatedPdf(...args: Parameters<typeof import('./pdfExport').generateAnnotatedPdf>) {
  return (await import('./pdfExport')).generateAnnotatedPdf(...args);
}
export async function generateCanvasPdf(...args: Parameters<typeof import('./pdfExport').generateCanvasPdf>) {
  return (await import('./pdfExport')).generateCanvasPdf(...args);
}
export { computeContentBounds, generateSvg } from './vectorExport';

export type ExportMode = 'annotated-pdf' | 'canvas' | 'markdown' | 'inkos';
export type CanvasScope = 'content' | 'selection' | 'artboard';
export type PageScope = 'all' | 'range' | 'current' | 'annotated' | 'selected';

export interface ExportOptions {
  onPdfDownload?: (active: boolean) => void;
  mode: ExportMode;
  format: 'svg' | 'png' | 'pdf';
  canvasScope: CanvasScope;
  pageScope: PageScope;
  padding: number;
  scale: 1 | 2 | 3 | 300;
  paper: boolean;
  scratchpad: boolean;
  range: string;
  selection?: InkSelection;
  selectedPages?: number[];
  /** Runtime focus information supplied by the workspace shell. */
  targetId?: CanvasTargetId;
  livePage?: number | null;
}

export interface FocusedExportContext {
  kind: 'pdf' | 'docx' | 'canvas' | 'companion';
  targetId: CanvasTargetId;
  livePage: number | null;
  ownerDoc: InkDocument;
  rootDoc: InkDocument;
  resource: WorkspaceResource | null;
}

export interface WorkspaceCanvasExport {
  targetId: CanvasTargetId;
  ownerDoc: InkDocument;
  resource: WorkspaceResource;
}

export interface WorkspaceDocumentExport {
  document: InkDocument;
  targetId: CanvasTargetId;
  resource: WorkspaceResource;
}

export interface WorkspaceExportContext {
  documents: WorkspaceDocumentExport[];
  canvases: WorkspaceCanvasExport[];
  title: string;
}

const fallbackBounds = { minX: 0, minY: 0, maxX: 794, maxY: 1123 };

/** Deduplicate clamped page numbers and return them in reading order. */
export function parsePageRange(input: string, maxPage: number): number[] {
  if (!Number.isSafeInteger(maxPage) || maxPage < 1) return [];
  const clamp = (page: string) => Math.min(maxPage, Math.max(1, Number(page)));
  const pages = new Set<number>();
  for (const token of input.split(/[,，]/)) {
    const match = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(token);
    if (!match) continue;
    const start = clamp(match[1]);
    const end = match[2] ? clamp(match[2]) : start;
    for (let page = Math.min(start, end); page <= Math.max(start, end); page++) pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

const hasContent = ({ strokes, notes, images, clips, docRefs, pageFrames }: InkSelection) =>
  Boolean(strokes.length + notes.length + images.length + clips.length + (docRefs?.length ?? 0) + pageFrames.length);

export function getTargetContent(targetId: CanvasTargetId, includeHidden = false, layers?: readonly LayerMeta[]): InkSelection {
  const state = useInkStore.getState();
  const content = {
    strokes: state.strokesByTarget[targetId] ?? [],
    notes: state.notesByTarget[targetId] ?? [],
    clips: state.clipsByTarget[targetId] ?? [],
    images: state.imagesByTarget[targetId] ?? [],
    docRefs: state.docRefsByTarget[targetId] ?? [],
    pageFrames: state.pageFramesByTarget[targetId] ?? [],
  };
  return includeHidden ? content : visibleLayerContent(content, layers ? normalizeLayers(layers) : selectDocumentLayers(state, documentIdForTarget(targetId)));
}

export async function captureBoardCover(document: InkDocument): Promise<string | null> {
  const state = useInkStore.getState();
  const targetId = resolveBoardCanvasTarget(document);
  const owner = state.documents.find(({ id }) => id === documentIdForTarget(targetId)) ?? document;
  const paper = targetId.startsWith('pdf-scratch-doc:') ? resolveScratchpadPaper(state, owner) : resolveBoardPaper(state, owner);
  const layers = normalizeLayers(owner.layers ?? state.layers);
  const content = getTargetContent(targetId, false, layers);
  const artboard = targetId.startsWith('board:') ? getArtboardBounds(owner.artboard) : null;
  const bounds = artboard ?? computeContentBounds(content, 24);
  if (!bounds) return null;
  const { width, height } = area(bounds);
  const scale = 320 / Math.max(width, height);
  const pageFramePreview = await loadPageFramePreviews(content.pageFrames, scale);
  return dataUrl(await selectionPng(content, { bounds, padding: 0, scale, paper, layers, pageFramePreview }));
}

const toBlob = (bytes: Uint8Array, type: string) => new Blob([new Uint8Array(bytes)], { type });
const safeName = (title: string) => title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '').slice(0, 100) || '素幅';

interface ExportFile { name: string; blob: Blob }
type ContentForTarget = (target: CanvasTargetId) => InkSelection;

function indexContent(content: InkSelection): ContentForTarget {
  const byTarget = new Map<CanvasTargetId, InkSelection>();
  function entry(target: CanvasTargetId) {
    let selection = byTarget.get(target);
    if (!selection) {
      selection = { strokes: [], notes: [], clips: [], images: [], pageFrames: [] };
      byTarget.set(target, selection);
    }
    return selection;
  }
  for (const row of content.strokes) entry(row.targetId).strokes.push(row);
  for (const row of content.notes) entry(row.targetId).notes.push(row);
  for (const row of content.clips) entry(row.targetId).clips.push(row);
  for (const row of content.images) entry(row.targetId).images.push(row);
  for (const row of content.docRefs ?? []) (entry(row.targetId).docRefs ??= []).push(row);
  for (const row of content.pageFrames) entry(row.targetId).pageFrames.push(row);
  return (target) => byTarget.get(target) ?? emptySelection;
}

function pageOrder(document: InkDocument) {
  return document.kind === 'pdf' ? listPdfPages(document.pageCount, document.virtualPages, document.hiddenPages) : listPdfPages(document.pageCount);
}

function getPages(document: InkDocument, options: ExportOptions, order: ReturnType<typeof pageOrder>, layers: readonly LayerMeta[], contentForTarget: ContentForTarget): number[] {
  switch (options.pageScope) {
    case 'selected': return [...new Set(options.selectedPages)].filter((page) => page >= 1 && page <= order.length).sort((a, b) => a - b);
    case 'range': return parsePageRange(options.range, order.length);
    case 'current': {
      const page = options.livePage !== undefined && options.livePage !== null ? options.livePage : document.readingState.page;
      return order.length ? [Math.min(order.length, Math.max(1, page))] : [];
    }
    case 'annotated': return order.flatMap(({ id }, index) => {
      const target: CanvasTargetId = `${document.kind === 'docx' ? 'docx' : 'pdf'}-page:${document.id}:${id}`;
      return hasContent(visibleLayerContent(contentForTarget(target), layers)) ? [index + 1] : [];
    });
    default: return order.map((_, index) => index + 1);
  }
}

function pageContent(document: InkDocument, options: ExportOptions, order: ReturnType<typeof pageOrder>, pages: number[], contentForTarget: ContentForTarget): InkSelection {
  const type = document.kind === 'docx' ? 'docx-page' : 'pdf-page';
  const targets = pages.flatMap<CanvasTargetId>((page) => {
    const id = order[page - 1].id;
    const pageTarget: CanvasTargetId = `${type}:${document.id}:${id}`;
    return options.scratchpad ? [pageTarget, `pdf-scratch-page:${document.id}:${id}`] : [pageTarget];
  });
  if (options.scratchpad) targets.push(`pdf-scratch-doc:${document.id}`);
  return targets.reduce<InkSelection>((content, target) => {
    const { strokes, images, clips, notes, docRefs, pageFrames } = contentForTarget(target);
    content.strokes.push(...strokes);
    content.images.push(...images);
    content.clips.push(...clips);
    content.notes.push(...notes);
    if (docRefs?.length) (content.docRefs ??= []).push(...docRefs);
    content.pageFrames.push(...pageFrames);
    return content;
  }, { strokes: [], notes: [], images: [], clips: [], pageFrames: [] });
}

const markdownText = (text: string) => text.replace(/[\r\n]/g, ' ').replace(/[\\`*_{}\[\]<>]/g, '\\$&');

async function markdownZip(document: InkDocument, selection: InkSelection, layers: readonly LayerMeta[], documents: InkDocument[], title = document.title) {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const groups = groupLayerContent(selection, layers);
  const notes = groups.flatMap(({ content }) => content.notes).map(({ targetId, content }, index) => `## ${index + 1} · ${targetId}\n\n${content}`);
  const attachments = groups.flatMap(({ content }) => [...content.images, ...content.clips]).flatMap((asset, index) => {
    const image = /^data:image\/([\w+.-]+);base64,([\w+/=]+)$/i.exec(asset.imageDataUrl);
    if (!image) return [];
    const kind = 'sourcePage' in asset ? `clip-p${asset.sourcePage}` : 'image';
    const suffix = ({ 'svg+xml': 'svg', jpeg: 'jpg', 'x-icon': 'ico', 'vnd.microsoft.icon': 'ico' } as Record<string, string>)[image[1]] ?? image[1];
    const path = `attachments/${kind}-${index + 1}.${suffix}`;
    zip.file(path, image[2], { base64: true });
    return [`![${kind}](${path})`];
  });
  const strokeCount = groups.reduce((count, { content }) => count + content.strokes.length, 0);
  const summary = `笔迹 ${strokeCount} · 笔记 ${notes.length} · 附件 ${attachments.length}`;
  const refs = groups.flatMap(({ content }) => content.docRefs ?? []).map(({ titleSnapshot }) => `- ${markdownText(titleSnapshot)}`);
  const pdfTitles = new Map(documents.filter(({ kind, trashedAt }) => kind === 'pdf' && trashedAt == null).map(({ id, title }) => [id, title]));
  const pageFrames = groups.flatMap(({ content }) => content.pageFrames).map(({ docId, page }) =>
    `- ${markdownText(pdfTitles.get(docId) ?? 'PDF')} · 第 ${page} 页 · ${markdownText(docId)}`);
  zip.file('notes.md', [`# ${title.replace(/[\r\n]/g, ' ')}`, summary, ...notes,
    ...(refs.length ? ['## 文档引用', refs.join('\n')] : []), ...(pageFrames.length ? ['## PDF 页框', pageFrames.join('\n')] : []),
    ...(attachments.length ? ['## 附件', ...attachments] : [])].join('\n\n'));
  return zip;
}

/** Replace the PNG resolution metadata because canvas encoders default to 96 DPI. */
async function setPngResolution(blob: Blob, dpi: number): Promise<Blob> {
  const raw = new Uint8Array(await blob.arrayBuffer());
  const input = new DataView(raw.buffer);
  const chunk = new Uint8Array(21);
  const output = new DataView(chunk.buffer);
  output.setUint32(0, 9);
  chunk.set([112, 72, 89, 115], 4); // pHYs
  output.setUint32(8, Math.round(dpi / .0254));
  output.setUint32(12, Math.round(dpi / .0254));
  chunk[16] = 1;
  let crc = -1;
  for (const byte of chunk.subarray(4, 17)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  output.setUint32(17, crc ^ -1);
  const parts: BlobPart[] = [raw.subarray(0, 8)];
  for (let offset = 8; offset + 12 <= raw.length;) {
    const length = input.getUint32(offset) + 12;
    const type = input.getUint32(offset + 4);
    if (type !== 0x70485973) parts.push(raw.subarray(offset, offset + length)); // pHYs
    if (type === 0x49484452) parts.push(chunk); // IHDR
    offset += length;
  }
  return new Blob(parts, { type: 'image/png' });
}

async function exportCanvas(document: InkDocument, options: ExportOptions, layers: readonly LayerMeta[],
  contentForTarget: ContentForTarget, docRefCover: (docId: string) => string | undefined,
  focused?: Pick<FocusedExportContext, 'targetId' | 'resource' | 'ownerDoc'>,
): Promise<ExportFile> {
  const targetId = focused?.targetId ?? options.targetId ?? resolveBoardCanvasTarget(document);
  const state = useInkStore.getState();
  const owner = focused?.ownerDoc ?? state.documents.find(({ id }) => id === documentIdForTarget(targetId)) ?? document;
  const scratch = targetId.startsWith('pdf-scratch-');
  if (owner !== document) layers = normalizeLayers(owner.layers ?? state.layers);
  const content = options.canvasScope === 'selection' ? visibleLayerContent(options.selection ?? emptySelection, layers)
    : visibleLayerContent(contentForTarget(targetId), layers);
  const resourceArtboard = focused?.resource?.artboard;
  const legacyRootArtboard = targetId === `board:${owner.id}` ? owner.artboard : undefined;
  const artboard = getArtboardBounds(resourceArtboard ?? legacyRootArtboard);
  if (options.canvasScope === 'selection' && !hasContent(content)) throw new Error('请先选中要导出的内容');
  if (options.canvasScope === 'artboard' && !artboard) throw new Error('当前工作区未启用画板');
  const bounds = options.canvasScope === 'artboard' ? artboard! : computeContentBounds(content, options.padding) ?? fallbackBounds;
  const defaultPaper = scratch && focused?.resource?.kind !== 'canvas' ? resolveScratchpadPaper(state, owner)
    : resolveBoardPaper(state, targetId.startsWith('board:') ? owner : undefined);
  const paper = options.paper ? focused?.resource?.paperOverride ?? defaultPaper : undefined;
  const label = focused?.resource?.label ?? document.title;
  if (options.mode === 'markdown') {
    const zip = await markdownZip(document, content, layers, state.documents, label);
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    return { name: `${safeName(label)}-markdown.zip`, blob };
  }
  const scale = options.scale === 300 ? 300 / 96 : options.scale;
  const pageFramePreview = await loadPageFramePreviews(content.pageFrames, scale);
  const format = options.mode === 'annotated-pdf' ? 'pdf' : options.format;
  let blob: Blob;
  if (format === 'svg') blob = new Blob([generateSvg(content, bounds, paper, scale, layers, docRefCover, pageFramePreview)], { type: 'image/svg+xml' });
  else if (format === 'pdf') {
    const { generateCanvasPdf } = await import('./pdfExport');
    blob = toBlob(await generateCanvasPdf(content, bounds, {
      paper, scale: options.scale === 300 ? 1 : scale, imageScale: scale, layers, docRefCover, pageFramePreview,
    }), 'application/pdf');
  }
  else {
    blob = await selectionPng(content, { bounds, padding: 0, scale, paper, strictSize: true, layers, docRefCover, pageFramePreview });
    if (options.scale === 300) blob = await setPngResolution(blob, 300);
  }
  return { name: `${safeName(label)}.${format}`, blob };
}

async function sourceBytes(document: InkDocument, options: ExportOptions): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const source = await documentSourceForExport(document, options.onPdfDownload);
  return source ? new Uint8Array(await source.arrayBuffer()) : undefined;
}

async function exportDocument(document: InkDocument, options: ExportOptions, focused?: FocusedExportContext): Promise<ExportFile> {
  const title = safeName(focused?.resource?.label ?? document.title);
  if (options.mode === 'inkos') {
    const root = focused?.rootDoc ?? document;
    const transfer = await workspaceTransfer(root.parentWorkspaceId ?? root.id, options.onPdfDownload);
    const sources = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const [hash, blob] of transfer.sources) sources.set(hash, new Uint8Array(await blob.arrayBuffer()));
    const { makeWorkspacePackage } = await import('./backupFormat');
    const bytes = await makeWorkspacePackage(transfer, sources);
    return { name: `${safeName(transfer.document.title)}.inkos`, blob: toBlob(bytes, 'application/zip') };
  }
  const state = useInkStore.getState();
  const layers = normalizeLayers(document.layers ?? state.layers);
  const selectionOnly = document.kind === 'board' && options.canvasScope === 'selection';
  const content = selectionOnly ? emptySelection : await readDocumentContent(document.id);
  const documentContent = async () => {
    const { belongsToDocument } = await import('./backupFormat');
    const belongs = ({ targetId }: { targetId: CanvasTargetId }) => belongsToDocument(targetId, document);
    const { strokes, notes, clips, images, docRefs, pageFrames } = content;
    return { strokes: strokes.filter(belongs), notes: notes.filter(belongs), clips: clips.filter(belongs), images: images.filter(belongs),
      ...(docRefs?.length ? { docRefs: docRefs.filter(belongs) } : {}), pageFrames: pageFrames.filter(belongs) };
  };
  const contentForTarget = indexContent(content);
  const docRefCover = (docId: string) => state.documents.find((doc) => doc.id === docId && doc.trashedAt == null)?.coverDataUrl ?? undefined;
  if (focused?.kind === 'canvas' || focused?.kind === 'companion') {
    return exportCanvas(document, options, layers, contentForTarget, docRefCover, focused);
  }
  if (document.kind === 'board' && options.mode !== 'markdown') return exportCanvas(document, options, layers, contentForTarget, docRefCover, focused);
  // Shelf exports can include files that have never been opened in a reader.
  const source = options.mode === 'annotated-pdf' ? await sourceBytes(document, options) : undefined;
  const docx = source && document.kind === 'docx' ? await import('../engine/docxConverter') : undefined;
  const parsed = docx && source ? await docx.convertDocx(source) : undefined;
  if (parsed) document = { ...document, pageCount: parsed.pages.length };
  if (source && document.kind === 'pdf' && !document.pageCount) {
    const { PDFDocument } = await import('pdf-lib');
    const pdf = await PDFDocument.load(source);
    document = { ...document, pageCount: pdf.getPageCount() };
  }
  const order = pageOrder(document);
  const pages = getPages(document, focused ? { ...options, livePage: focused.livePage ?? options.livePage } : options, order, layers, contentForTarget);
  if (options.mode === 'markdown') {
    const content = document.kind === 'board' ? options.canvasScope === 'selection' ? options.selection ?? emptySelection : await documentContent()
      : pageContent(document, options, order, pages, contentForTarget);
    const zip = await markdownZip(document, content, layers, state.documents, focused?.resource?.label ?? document.title);
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    return { name: `${title}-markdown.zip`, blob };
  }
  if (!pages.length) throw new Error(`《${document.title}》没有符合条件的页面`);
  if (!source) throw new Error(`《${document.title}》缺少原始文件`);
  const exportedContent = visibleLayerContent(pageContent(document, options, order, pages, contentForTarget), layers);
  const pageFramePreview = await loadPageFramePreviews(exportedContent.pageFrames, 2);
  const annotation = { docId: document.id, pages, getContent: contentForTarget, includeScratchpad: options.scratchpad,
    scratchpadPaper: resolveScratchpadPaper(state, document), layers, docRefCover, pageFramePreview };
  if (document.kind === 'pdf') {
    const { virtualPages, hiddenPages } = document;
    const { generateAnnotatedPdf } = await import('./pdfExport');
    return { name: `${title}.pdf`, blob: toBlob(await generateAnnotatedPdf(source, { ...annotation, virtualPages, hiddenPages }), 'application/pdf') };
  }
  if (!docx || !parsed) throw new Error(`无法读取《${document.title}》`);
  const { DOCX_PAGE_WIDTH, DOCX_PAGE_HEIGHT, DOCX_PAGE_PADDING, DOCX_CONTENT_STYLES } = docx;
  const { generateAnnotatedDocxPdf } = await import('./pdfExport');
  const bytes = await generateAnnotatedDocxPdf(parsed.pages, annotation, {
    width: DOCX_PAGE_WIDTH, height: DOCX_PAGE_HEIGHT, padding: DOCX_PAGE_PADDING, css: DOCX_CONTENT_STYLES,
  });
  return { name: `${title}.pdf`, blob: toBlob(bytes, 'application/pdf') };
}

async function exportWorkspaceZip(root: InkDocument, options: ExportOptions): Promise<ExportFile> {
  const { document, childDocs, content } = await workspaceTransfer(root.id, options.onPdfDownload);
  const config = document.workspace!;
  const documents = new Map([document, ...childDocs].map((doc) => [doc.id, doc]));
  const groups = new Map(config.groups?.map(({ id, name }) => [id, safeName(name)]));
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const names = new Set<string>();
  const contentForTarget = indexContent(content);
  const exportOptions: ExportOptions = { ...options, mode: 'annotated-pdf', pageScope: 'all', canvasScope: 'content', paper: true };
  for (const resource of config.resources) {
    if (resource.kind !== 'canvas' && resource.kind !== 'pdf' && resource.kind !== 'docx') continue;
    const target = resource.legacyTargetId ?? resource.targetId;
    const owner = documents.get(resource.docId ?? (target ? documentIdForTarget(target) : resource.id));
    if (!owner) throw new Error(`无法读取资料「${resource.label}」`);
    const file = resource.kind === 'canvas' && target
      ? await exportCanvas(owner, exportOptions, normalizeLayers(owner.layers), contentForTarget, (id) => documents.get(id)?.coverDataUrl ?? undefined,
        { targetId: target, ownerDoc: owner, resource })
      : await exportDocument(owner, exportOptions);
    const group = resource.groupId && groups.get(resource.groupId);
    const base = (group ? `${group}/` : '') + safeName(resource.label);
    let path = `${base}.pdf`;
    for (let i = 2; names.has(path.toLowerCase()); i++) path = `${base} (${i}).pdf`;
    names.add(path.toLowerCase());
    zip.file(path, await file.blob.arrayBuffer());
  }
  if (!names.size) throw new Error('工作区暂无可导出的资料或画布');
  return { name: `${safeName(root.title)}.zip`, blob: await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }) };
}

export async function exportDocuments(documents: InkDocument[], options: ExportOptions, batch?: {
  forceZip?: boolean;
  folderName?: string;
  focused?: FocusedExportContext;
  workspaceZip?: boolean;
}): Promise<ExportFile> {
  if (documents.length === 0) throw new Error('请选择要导出的文档');
  const render = (doc: InkDocument) => batch?.workspaceZip ? exportWorkspaceZip(doc, options) : exportDocument(doc, options, batch?.focused);
  if (documents.length === 1 && !batch?.forceZip) return render(documents[0]);
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const names = new Set<string>();
  for (const document of documents) {
    const file = await render(document);
    const dot = file.name.lastIndexOf('.');
    let name = file.name;
    let count = 2;
    while (names.has(name.toLocaleLowerCase())) name = `${file.name.slice(0, dot)} (${count++})${file.name.slice(dot)}`;
    names.add(name.toLocaleLowerCase());
    zip.file(name, await file.blob.arrayBuffer());
  }
  return { name: `${safeName(batch?.folderName ?? '素幅')}.zip`, blob: await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }) };
}

export function downloadExport({ name, blob }: ExportFile) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
