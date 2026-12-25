import { inkDb } from '../db/inkDb';
import { releaseCanvas } from '../pdf/pdfClipCapture';
import { renderPdfPage, retainPdfPage } from '../pdf/pdfPageLifetime';
import { loadPdf } from '../pdf/pdfLoader';
import { pdfRasterPool, PdfRasterPriority } from '../pdf/pdfRasterPool';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { deferDuringWritingFreeze } from '../runtime/writingFreeze';
import { resolveStudyWorkspace } from '../store/workspaceModel';
import { resourceForDockTab } from '../store/workspaceModel';
import { useInkStore } from '../store/useInkStore';
import type { InkDocument } from '../types/ink';
import { decodeCoverBitmap } from '../utils/coverBitmap';
import { captureBoardCover, getTargetContent } from './exportEngine';
import { loadPageFramePreviews } from './pageFramePreviews';
import { area, computeContentBounds } from './vectorExport';
import { dataUrl, decodeImage, selectionPng } from '../canvas/clipboard';
import { resolveBoardPaper } from '../store/useInkStore';
import { DOCX_CONTENT_STYLES, DOCX_PAGE_HEIGHT, DOCX_PAGE_WIDTH } from '../engine/docxConverter';

export const WORKSPACE_COVER_SIZE = { width: 1600, height: 900 } as const;
export const WORKSPACE_COVER_LARGE_SIZE = { width: 2400, height: 1350 } as const;

export interface WorkspaceCoverOptions {
  size?: 'standard' | 'large';
}

export function workspaceCoverDimensions(options: WorkspaceCoverOptions = {}) {
  return options.size === 'large' ? WORKSPACE_COVER_LARGE_SIZE : WORKSPACE_COVER_SIZE;
}

async function canvasDataUrl(canvas: HTMLCanvasElement, type: string, quality: number): Promise<string | null> {
  if (typeof canvas.toBlob !== 'function') return null;
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  return blob ? dataUrl(blob) : null;
}

let nextCoverTriggerId = 0;

export function createWorkspaceCoverTriggers(schedule: () => void | Promise<void>, delayMs = 10_000) {
  const key = `workspace-cover:${nextCoverTriggerId++}`;
  let cancelDeferred: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let pending = false;
  const clear = () => {
    cancelDeferred?.();
    cancelDeferred = undefined;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const run = () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      const result = schedule();
      if (result && typeof result.then === 'function') {
        void result.finally(() => {
          running = false;
          if (pending) {
            pending = false;
            run();
          }
        });
        return;
      }
    } catch {
      // A cover failure must not strand the scheduler in its running state.
    }
    running = false;
    if (pending) {
      pending = false;
      run();
    }
  };
  return {
    idle() {
      clear();
      timer = setTimeout(() => {
        timer = undefined;
        cancelDeferred = deferDuringWritingFreeze(key, run);
      }, delayMs);
    },
    immediate() {
      clear();
      run();
    },
    dispose() {
      clear();
      pending = false;
    },
  };
}

type Rect = { x: number; y: number; width: number; height: number };

function drawTree(ctx: CanvasRenderingContext2D, node: ReturnType<typeof resolveStudyWorkspace>['dockRoot'], rect: Rect,
  visit: (tabId: string | null, rect: Rect) => Promise<void>): Promise<void>[] {
  if (node.type === 'group') return [visit(node.activeTabId, rect)];
  const total = node.sizes.reduce((sum, size) => sum + size, 0) || node.children.length;
  let cursor = node.direction === 'horizontal' ? rect.x : rect.y;
  return node.children.map((child, index) => {
    const fraction = (node.sizes[index] ?? 1) / total;
    const part = node.direction === 'horizontal'
      ? { x: cursor, y: rect.y, width: rect.width * fraction, height: rect.height }
      : { x: rect.x, y: cursor, width: rect.width, height: rect.height * fraction };
    cursor += (node.direction === 'horizontal' ? part.width : part.height);
    return Promise.all(drawTree(ctx, child, part, visit)).then(() => undefined);
  });
}

type CoverImage = HTMLCanvasElement | HTMLImageElement | ImageBitmap;

async function decodeCoverImage(source: Blob | string): Promise<HTMLImageElement | ImageBitmap> {
  if (typeof source === 'string' && !source.startsWith('data:image/')) throw new Error('Expected a cover image data URL');
  const bitmap = await decodeCoverBitmap(source);
  if (bitmap) return bitmap;
  if (typeof source === 'string') return decodeImage(source);
  const url = URL.createObjectURL(source);
  try {
    return await decodeImage(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function releaseCoverImage(image: CoverImage | null) {
  if (image instanceof HTMLCanvasElement) releaseCanvas(image);
  else if (image && 'close' in image) image.close();
}

async function pdfPageImage(document: InkDocument, pageNumber: number, width: number, height: number): Promise<CoverImage | null> {
  const hash = document.sourceSha256;
  if (!hash) return null;
  const pageId = listPdfPages(document.pageCount, document.virtualPages, document.hiddenPages)[pageNumber - 1]?.id;
  if (!pageId || pageId > document.pageCount) return null;
  const key = `${hash}:${pageId}`;
  for (const candidate of [`${key}:hi`, key]) {
    try {
      const cached = await inkDb.thumbnails.get(candidate);
      if (cached?.dataUrl) return await decodeCoverImage(cached.dataUrl);
    } catch {
      continue;
    }
  }
  const stored = await inkDb.blobs.get(hash);
  if (!stored?.blob) return null;
  const bytes = new Uint8Array(await stored.blob.arrayBuffer());
  const task = loadPdf(bytes);
  try {
    const pdf = await task.promise;
    if (pageId > pdf.numPages) return null;
    const page = await pdf.getPage(pageId);
    const release = retainPdfPage(page);
    try {
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(width / base.width, height / base.height);
      const viewport = page.getViewport({ scale });
      const canvas = window.document.createElement('canvas');
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      const controller = new AbortController();
      try {
        await pdfRasterPool.schedule({ pixels: canvas.width * canvas.height, priority: PdfRasterPriority.Thumbnail,
          signal: controller.signal,
          run: (signal) => renderPdfPage(page, { canvas, viewport }, signal) }).promise;
        return canvas;
      } catch (error) {
        releaseCanvas(canvas);
        throw error;
      }
    } finally { release(); }
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function serializeHtml(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return xmlEscape(node.textContent ?? '');
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const element = node as Element;
  const tag = element.localName.toLowerCase();
  const attributes = [...element.attributes].map(({ name, value }) => ` ${name}="${xmlEscape(value)}"`).join('');
  return `<${tag}${attributes}>${[...element.childNodes].map(serializeHtml).join('')}</${tag}>`;
}

async function docxPageImage(document: InkDocument, pageNumber: number, width: number, height: number): Promise<HTMLCanvasElement | null> {
  const hash = document.sourceSha256;
  if (!hash) return null;
  const stored = await inkDb.blobs.get(hash);
  if (!stored?.blob) return null;
  const converted = await (await import('../engine/docxConverter')).convertDocx(new Uint8Array(await stored.blob.arrayBuffer()));
  const html = converted.pages[pageNumber - 1];
  if (!html) return null;

  const pageRoot = window.document.createElement('div');
  pageRoot.innerHTML = html;
  const body = [...pageRoot.childNodes].map(serializeHtml).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xhtml="http://www.w3.org/1999/xhtml" width="${width}" height="${height}" viewBox="0 0 ${DOCX_PAGE_WIDTH} ${DOCX_PAGE_HEIGHT}"><foreignObject x="0" y="0" width="${DOCX_PAGE_WIDTH}" height="${DOCX_PAGE_HEIGHT}"><xhtml:div style="width:${DOCX_PAGE_WIDTH}px;height:${DOCX_PAGE_HEIGHT}px;overflow:hidden;background:#fff"><xhtml:style>${xmlEscape(DOCX_CONTENT_STYLES)}</xhtml:style><xhtml:div class="docx-page-content">${body}</xhtml:div></xhtml:div></foreignObject></svg>`;
  const objectUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  const canvas = window.document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const controller = new AbortController();
    await pdfRasterPool.schedule({ pixels: canvas.width * canvas.height, priority: PdfRasterPriority.Thumbnail,
      signal: controller.signal, run: () => {
        const context = canvas.getContext('2d');
        if (!context) throw new Error('DOCX cover canvas unavailable');
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
      } }).promise;
    return canvas;
  } catch (error) {
    releaseCanvas(canvas);
    throw error;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Compose the resolved dock tree into a 16:9 home-card cover. Errors are intentionally swallowed. */
export async function composeWorkspaceCover(doc: InkDocument, options: WorkspaceCoverOptions = {}): Promise<string | null> {
  let canvas: HTMLCanvasElement | undefined;
  try {
    const docs = [doc, ...useInkStore.getState().documents.filter(({ id }) => id !== doc.id)];
    const config = resolveStudyWorkspace(doc, docs);
    if (!doc.workspace?.dockRoot && !doc.workspace?.layout) return null;
    const size = workspaceCoverDimensions(options);
    canvas = window.document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#f3f0e8';
    ctx.fillRect(0, 0, size.width, size.height);
    const tabs = new Map<string, ReturnType<typeof resourceForDockTab>>();
    for (const group of (await import('../store/dockLayout')).listAllGroups(config.dockRoot)) {
      for (const tab of group.tabs) tabs.set(tab.id, resourceForDockTab(tab, config));
    }
    const paint = async (tabId: string | null, rect: Rect) => {
      if (!tabId) return;
      const resource = tabs.get(tabId);
      if (!resource || resource.kind === 'companion') return;
      const x = Math.round(rect.x); const y = Math.round(rect.y);
      const width = Math.max(1, Math.round(rect.width)); const height = Math.max(1, Math.round(rect.height));
      let image: CoverImage | null = null;
      try {
        if (resource.kind === 'pdf' || resource.kind === 'docx') {
          const target = docs.find((item) => item.id === (resource.docId ?? resource.id));
          if (target?.kind === 'pdf') {
            const page = target.readingState?.page ?? 1;
            image = await pdfPageImage(target, page, width, height);
          } else if (target?.kind === 'docx') {
            image = await docxPageImage(target, target.readingState?.page ?? 1, width, height);
          }
        } else if (resource.kind === 'canvas') {
          const targetId = resource.legacyTargetId ?? resource.targetId;
          if (targetId) {
            const selection = getTargetContent(targetId);
            const bounds = computeContentBounds(selection, 24);
            if (bounds) {
              const scale = Math.min(width / area(bounds).width, height / area(bounds).height);
              const pageFramePreview = await loadPageFramePreviews(selection.pageFrames, scale);
              const png = await selectionPng(selection, { bounds, padding: 0, scale, pageFramePreview,
                paper: resolveBoardPaper(useInkStore.getState(), doc), layers: doc.layers });
              image = await decodeCoverImage(png);
            } else if (targetId === `board:${doc.id}`) {
              const cover = await captureBoardCover(doc);
              if (cover) image = await decodeCoverImage(cover);
            }
          }
        }
        if (image) ctx.drawImage(image, x, y, width, height);
      } catch {
        // Keep the pane's neutral paper background when page rasterization fails.
      } finally {
        releaseCoverImage(image);
      }
    };
    await Promise.all(drawTree(ctx, config.dockRoot, { x: 0, y: 0, width: size.width, height: size.height }, paint));
    const webp = await canvasDataUrl(canvas, 'image/webp', 0.82);
    if (webp?.startsWith('data:image/webp')) return webp;
    return await canvasDataUrl(canvas, 'image/jpeg', 0.82);
  } catch {
    return null;
  } finally {
    if (canvas) releaseCanvas(canvas);
  }
}
