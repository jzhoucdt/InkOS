import katexCss from 'katex/dist/katex.min.css?raw';
import { getSelectionBounds, type Point } from './geometry';
import { groupLayerContent, visibleLayerContent } from './layerContent';
import { escapeHtml, renderMarkdown } from './markdown';
import { isDarkPaper, renderPaper } from './paperRenderer';
import { drawStroke } from './strokeRenderer';
import { cachedPageFrameCanvas } from '../pdf/previewBitmapCache';
import { DOC_REF_TITLE_HEIGHT, docRefPreviewHeight } from '../store/docRefCards';
import type { BBox, CanvasImage, CanvasPageFrame, CanvasTargetId, InkSelection, LayerMeta, MarkdownNote, PaperConfig, Stroke } from '../types/ink';

const storageKey = 'inkos-clipboard-v1';
const attribute = 'data-inkos-clipboard';
const maxSerializedLength = 64 * 1024 * 1024;
const imageUrlPattern = /^data:image\/(?:png|jpe?g|webp|gif|svg\+xml|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,/i;
const fontUrls = import.meta.glob('/node_modules/katex/dist/fonts/*.woff2', { eager: true, query: '?url', import: 'default' });
let fallback: { serialized: string; text: string } | undefined;
let svgMathCss: Promise<string> | undefined;

export type ClipboardContent = { kind: 'inkos'; selection: InkSelection }
  | { kind: 'image'; file: Blob }
  | { kind: 'text'; text: string };

interface ImageFingerprint {
  width: number;
  height: number;
  pixels: string;
}

let lastCopied: { selection: InkSelection; bytes: string; pixels: ImageFingerprint | null } | undefined;

export interface CopyOptions {
  layers?: readonly LayerMeta[];
  darkPaper?: boolean;
  paper?: PaperConfig;
  includePaperBackground?: boolean;
  padding?: number;
  drawStroke?: (context: CanvasRenderingContext2D, stroke: Stroke, darkPaper: boolean) => void;
  previewLegacyWithV2?: boolean;
  docRefCover?: (docId: string) => string | null | undefined;
  pageFramePreview?: (frame: CanvasPageFrame) => string | null | undefined;
  substrate?: { imageDataUrl: string; bounds: BBox; opacity?: number };
}

export interface SelectionRenderOptions extends CopyOptions {
  bounds?: BBox;
  scale?: number;
  strictSize?: boolean;
  opacity?: number;
}

export function decodeImage(source: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = source;
  return image.decode().then(() => image);
}

async function decodeImagesBounded(sources: readonly (string | null | undefined)[], limit = 2): Promise<(HTMLImageElement | null)[]> {
  const results: (HTMLImageElement | null)[] = Array(sources.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < sources.length) {
      const index = next++;
      const source = sources[index];
      if (source) results[index] = await decodeImage(source).catch(() => null);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, sources.length) }, worker));
  return results;
}

export function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function createCanvasImage(file: Blob, targetId: CanvasTargetId, center: Point): Promise<CanvasImage> {
  const extension = file instanceof File ? file.name.split('.').at(-1)?.toLowerCase() : undefined;
  const inferredType = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
    gif: 'image/gif', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif' }[extension ?? ''];
  let source = file.type.startsWith('image/') ? file : file.slice(0, file.size, inferredType);
  const url = URL.createObjectURL(source);
  let image: HTMLImageElement;
  try {
    image = await decodeImage(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const scale = Math.min(1, 640 / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(1, image.naturalWidth * scale);
  const height = Math.max(1, image.naturalHeight * scale);
  // Normalize uncommon MIME types so transferred images remain portable across canvases.
  if (!imageUrlPattern.test(`data:${source.type};base64,`)) {
    const canvas = document.createElement('canvas');
    try {
      const rasterScale = Math.min(1, 4096 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * rasterScale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * rasterScale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Unable to open image');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      source = await canvasBlob(canvas);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  return { id: crypto.randomUUID(), targetId, width, height, x: center.x - width / 2, y: center.y - height / 2,
    imageDataUrl: await dataUrl(source), createdAt: Date.now() };
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Unable to encode PNG')), 'image/png');
  });
}

function roundedRect(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number) {
  context.beginPath();
  context.roundRect(x, y, width, height, radius);
}

function applyPosition(context: CanvasRenderingContext2D, object: { x: number; y: number; rotation?: number; skew?: number }) {
  context.translate(object.x, object.y);
  context.rotate(object.rotation ?? 0);
  context.transform(1, 0, Math.tan(object.skew ?? 0), 1, 0, 0);
}

function mathStyles(): Promise<string> {
  svgMathCss ??= (async () => {
    const faces = [...katexCss.matchAll(/@font-face\{([^{}]*?)src:url\(fonts\/([^()]+\.woff2)\)[^{}]*?\}/g)];
    const embedded = await Promise.all(faces.map(async ([, properties, name]) => {
      const url = fontUrls[`/node_modules/katex/dist/fonts/${name}`];
      if (typeof url !== 'string') return '';
      try {
        const response = await fetch(url);
        if (!response.ok) return '';
        const font = await dataUrl(await response.blob());
        return `@font-face{${properties}src:url(${font}) format("woff2")}`;
      } catch {
        return '';
      }
    }));
    return embedded.join('') + katexCss.replace(/@font-face\{[^{}]*\}/g, '');
  })();
  return svgMathCss;
}

const noteExportStyles = `
  *{box-sizing:border-box} .note{padding:9px 11px;overflow:hidden;font:13px/1.5 sans-serif;overflow-wrap:anywhere}
  .note>:first-child{margin-top:0}.note>:last-child{margin-bottom:0}p,ul,ol,pre,blockquote,table{margin:.45em 0}
  h1,h2,h3,h4,h5,h6{margin:.6em 0 .3em;line-height:1.25}h1{font-size:1.45em}h2{font-size:1.28em}h3{font-size:1.12em}
  ul,ol{padding-left:1.5em}a{color:inherit;text-decoration:underline}img{max-width:100%;height:auto}
  pre{padding:6px;white-space:pre-wrap}code{font-family:monospace}blockquote{padding-left:9px;border-left:2px solid #999}
  table{border-collapse:collapse}th,td{padding:3px 6px;border:1px solid #999}`;

export async function renderNoteImage(note: MarkdownNote, width: number, height: number, color: string): Promise<HTMLImageElement | null> {
  const html = renderMarkdown(note.content);
  const body = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
  body.setAttribute('class', 'note');
  body.setAttribute('style', `width:${width}px;height:${height}px;color:${color}`);
  const contents = document.createElement('template');
  contents.innerHTML = html;
  for (const image of contents.content.querySelectorAll('img')) {
    if (!imageUrlPattern.test(image.getAttribute('src') ?? '')) image.replaceWith(document.createTextNode(image.alt));
  }
  body.append(contents.content);
  const serialized = new XMLSerializer().serializeToString(body);
  const math = html.includes('class="katex') ? await mathStyles() : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 2}" height="${height * 2}" viewBox="0 0 ${width} ${height}">${globalThis.decodeURIComponent('%3Cstyle%3E')}<![CDATA[${noteExportStyles}${math}]]>${globalThis.decodeURIComponent('%3C%2Fstyle%3E')}<foreignObject width="${width}" height="${height}">${serialized}</foreignObject></svg>`;
  try {
    return await decodeImage(`data:image/svg+xml,${encodeURIComponent(svg)}`);
  } catch {
    return null;
  }
}

function printNoteFallback(context: CanvasRenderingContext2D, content: string, width: number, height: number) {
  context.font = '13px sans-serif';
  for (const [index, line] of content.split('\n').entries()) {
    const baseline = index * 18 + 21;
    if (baseline >= height - 4) break;
    context.fillText(line, 11, baseline, Math.max(1, width - 22));
  }
}

export async function selectionPng(selection: InkSelection, options: SelectionRenderOptions = {}): Promise<Blob> {
  const bounds = options.bounds ?? selectionBounds(selection, options.layers);
  if (!bounds) throw new Error('No objects selected');
  const padding = options.padding ?? 6;
  const width = Math.max(1, bounds.maxX - bounds.minX + padding * 2);
  const height = Math.max(1, bounds.maxY - bounds.minY + padding * 2);
  const requestedScale = options.scale ?? 2;
  const scale = Math.min(requestedScale, 8192 / Math.max(width, height), Math.sqrt(32_000_000 / (width * height)));
  if (options.strictSize && scale < requestedScale) throw new Error('导出图片过大，请缩小范围或降低分辨率');
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(width * scale));
  canvas.height = Math.max(1, Math.ceil(height * scale));
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Unable to render selection');
    const x = padding - bounds.minX;
    const y = padding - bounds.minY;
    const dark = options.darkPaper ?? (options.paper ? isDarkPaper(options.paper) : false);
    if (options.includePaperBackground ?? Boolean(options.paper)) {
      if (options.paper) {
        renderPaper(context, options.paper, { x: x * scale, y: y * scale, zoom: scale }, 1);
      } else {
        context.fillStyle = dark ? '#181a1f' : '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
    }
    if (options.substrate) {
      const substrate = await decodeImage(options.substrate.imageDataUrl);
      context.save();
      context.globalAlpha = options.substrate.opacity ?? 1;
      context.drawImage(substrate, (options.substrate.bounds.minX + x) * scale, (options.substrate.bounds.minY + y) * scale,
        (options.substrate.bounds.maxX - options.substrate.bounds.minX) * scale,
        (options.substrate.bounds.maxY - options.substrate.bounds.minY) * scale);
      context.restore();
    }
    context.scale(scale, scale);
    context.translate(x, y);
    const groups = options.layers ? groupLayerContent(selection, options.layers) : [{ content: selection, opacity: options.opacity ?? 1 }];
    await paintSelection(context, groups, dark, options);
    return await canvasBlob(canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Renders the exact PNG payload used by Copy selection. */
export function renderSelectionCopyPng(selection: InkSelection, options: CopyOptions = {}): Promise<Blob> {
  return selectionPng(selection, {
    ...options,
    includePaperBackground: options.includePaperBackground ?? true,
    padding: options.padding ?? 18,
  });
}

/** Renders an arbitrary canvas region, including paper or PDF substrate with no ink objects. */
export function renderRegionCopyPng(region: BBox, content: InkSelection, options: CopyOptions = {}): Promise<Blob> {
  return selectionPng(content, {
    ...options,
    bounds: region,
    padding: options.padding ?? 0,
    includePaperBackground: options.includePaperBackground ?? true,
  });
}

function selectionBounds(selection: InkSelection, layers?: readonly LayerMeta[]) {
  const visible = layers ? visibleLayerContent(selection, layers) : selection;
  return getSelectionBounds({ ...visible, notes: visible.notes.map((note) => note.collapsed ? { ...note, height: 32 } : note) });
}

type PaintGroup = { content: InkSelection; opacity: number };

type PaintAssets = {
  images: (HTMLImageElement | null)[];
  notes: (HTMLImageElement | null)[];
  covers: (HTMLImageElement | null)[];
  pages: (HTMLImageElement | null)[];
};

async function paintSelection(context: CanvasRenderingContext2D, groups: readonly PaintGroup[], dark: boolean,
  { drawStroke: paintStroke, docRefCover, pageFramePreview, previewLegacyWithV2 }: CopyOptions) {
  const colors = dark ? { surface: '#17181B', header: '#1D1E22', text: '#ECEDEF', border: '#34363D' }
    : { surface: '#FFFFFF', header: '#F6F6F8', text: '#16171A', border: '#D5D7DE' };
  const assets = await Promise.all(groups.map(async ({ content }) => {
    const objects = [...content.images, ...content.clips];
    const cards = content.docRefs ?? [];
    const frames = [...content.pageFrames].sort((a, b) => a.z - b.z);
    return {
      images: await decodeImagesBounded(objects.map((object) => object.imageDataUrl)),
      notes: await Promise.all(content.notes.map((note) => note.collapsed || note.width < 2 || note.height < 33 ? null
        : renderNoteImage(note, note.width, note.height - 32, colors.text))),
      covers: await Promise.all(cards.map(({ docId }) => {
        const source = docRefCover?.(docId);
        return source ? decodeImage(source).catch(() => null) : null;
      })),
      pages: await decodeImagesBounded(frames.map((frame) => pageFramePreview?.(frame))),
    } satisfies PaintAssets;
  }));

  const drawFrame = (frame: CanvasPageFrame, image: HTMLImageElement | null, opacity: number) => {
    context.save();
    context.globalAlpha = opacity;
    applyPosition(context, frame);
    context.fillStyle = '#FFFFFF';
    context.fillRect(0, 0, frame.w, frame.h);
    const preview = image ?? (pageFramePreview ? undefined : cachedPageFrameCanvas(frame));
    const previewWidth = image?.naturalWidth ?? preview?.width ?? 0;
    const previewHeight = image?.naturalHeight ?? preview?.height ?? 0;
    if (preview && previewWidth > 0 && previewHeight > 0) {
      const scale = Math.min(frame.w / previewWidth, frame.h / previewHeight);
      const width = previewWidth * scale;
      const height = previewHeight * scale;
      context.drawImage(preview, (frame.w - width) / 2, (frame.h - height) / 2, width, height);
    } else if (frame.w > 16 && frame.h > 24) {
      context.fillStyle = '#4B5563';
      context.font = '11px monospace';
      context.fillText('PDF · P.' + frame.page, 8, 18, frame.w - 16);
    }
    context.restore();
  };

  const drawObject = (object: InkSelection['images'][number] | InkSelection['clips'][number], image: HTMLImageElement,
    opacity: number) => {
    context.save();
    context.globalAlpha = opacity;
    applyPosition(context, object);
    const crop = 'crop' in object ? object.crop : undefined;
    if (crop) {
      const { naturalWidth: iw, naturalHeight: ih } = image;
      context.drawImage(image, crop.x * iw, crop.y * ih, crop.width * iw, crop.height * ih, 0, 0, object.width, object.height);
    } else context.drawImage(image, 0, 0, object.width, object.height);
    if ('sourcePage' in object) {
      const label = 'P.' + object.sourcePage;
      context.font = '11px monospace';
      const labelWidth = context.measureText(label).width + 12;
      const x = Math.max(0, object.width - labelWidth - 5);
      roundedRect(context, x, 5, labelWidth, 22, 4);
      context.fillStyle = colors.surface;
      context.fill();
      context.fillStyle = colors.text;
      context.fillText(label, x + 6, 19);
    }
    context.restore();
  };

  const drawCard = (card: NonNullable<InkSelection['docRefs']>[number], image: HTMLImageElement | null, opacity: number) => {
    context.save();
    context.globalAlpha = opacity;
    applyPosition(context, card);
    roundedRect(context, 0, 0, card.width, card.height, 7);
    context.fillStyle = colors.surface;
    context.fill();
    context.strokeStyle = colors.border;
    context.stroke();
    context.clip();
    context.fillStyle = colors.text;
    context.font = '600 12px sans-serif';
    context.fillText(card.titleSnapshot, 8, 18, card.width - 16);
    context.translate(0, DOC_REF_TITLE_HEIGHT);
    const height = docRefPreviewHeight(card);
    context.fillStyle = colors.header;
    context.fillRect(0, 0, card.width, height);
    if (image) {
      context.beginPath();
      context.rect(0, 0, card.width, height);
      context.clip();
      const scale = (card.previewMode === 'fit' ? Math.min : Math.max)(card.width / image.naturalWidth, height / image.naturalHeight);
      const width = image.naturalWidth * scale;
      const scaledHeight = image.naturalHeight * scale;
      context.drawImage(image, (card.width - width) / 2, (height - scaledHeight) / 2, width, scaledHeight);
    }
    context.restore();
  };

  const drawNote = (note: InkSelection['notes'][number], image: HTMLImageElement | null, opacity: number) => {
    const noteHeight = note.collapsed ? 32 : note.height;
    context.save();
    context.globalAlpha = opacity;
    applyPosition(context, note);
    roundedRect(context, 0, 0, note.width, noteHeight, 8);
    context.fillStyle = colors.surface;
    context.fill();
    context.strokeStyle = colors.border;
    context.stroke();
    context.clip();
    context.fillStyle = colors.header;
    context.fillRect(0, 0, note.width, 31);
    context.fillStyle = colors.text;
    context.font = '11px sans-serif';
    context.fillText('Markdown', 11, 20);
    if (!note.collapsed) {
      context.translate(0, 32);
      if (image) context.drawImage(image, 0, 0, note.width, noteHeight - 32);
      else printNoteFallback(context, note.content, note.width, noteHeight - 32);
    }
    context.restore();
  };

  const frameEntries = groups.flatMap((group, groupIndex) => group.content.pageFrames
    .map((frame) => ({ frame, opacity: group.opacity, groupIndex })));
  frameEntries.sort((a, b) => a.frame.z - b.frame.z || a.groupIndex - b.groupIndex);
  for (const { frame, opacity, groupIndex } of frameEntries) {
    const sortedFrames = [...groups[groupIndex].content.pageFrames].sort((a, b) => a.z - b.z);
    const frameIndex = sortedFrames.findIndex(({ id }) => id === frame.id);
    drawFrame(frame, assets[groupIndex].pages[frameIndex], opacity);
  }

  for (const [groupIndex, { content, opacity }] of groups.entries()) {
    const objects = [...content.images, ...content.clips];
    for (const [index, object] of objects.entries()) {
      const image = assets[groupIndex].images[index];
      if (image) drawObject(object, image, opacity);
    }
    for (const [index, card] of (content.docRefs ?? []).entries()) drawCard(card, assets[groupIndex].covers[index], opacity);
    for (const stroke of content.strokes.filter(({ shape }) => !shape?.maskReveal)) {
      if (paintStroke) paintStroke(context, stroke, dark);
      else drawStroke(context, stroke, dark, true, undefined, opacity, false, false, previewLegacyWithV2);
    }
    for (const [index, note] of content.notes.entries()) drawNote(note, assets[groupIndex].notes[index], opacity);
  }

  for (const { content, opacity } of groups) {
    for (const stroke of content.strokes.filter(({ shape }) => shape?.maskReveal)) {
      if (paintStroke) paintStroke(context, stroke, dark);
      else drawStroke(context, stroke, dark, true, undefined, opacity, false, false, previewLegacyWithV2);
    }
  }
}
function textFromSelection(selection: InkSelection) {
  return [...selection.notes.map((note) => note.content), ...(selection.docRefs ?? []).map((card) => card.titleSnapshot),
    ...selection.pageFrames.map(({ docId, page }) => `PDF ${docId} · P.${page}`)]
    .filter(Boolean).join('\n\n');
}

function mirror(serialized: string, text: string) {
  fallback = { serialized, text };
  try {
    localStorage.setItem(storageKey, serialized);
  } catch {
    // The tab still retains the complete selection when the storage quota is exceeded.
  }
}

function legacyCopy(html: string, text: string): boolean {
  let written = false;
  const listener = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/html', html);
    event.clipboardData.setData('text/plain', text);
    written = true;
  };
  document.addEventListener('copy', listener, true);
  try {
    return document.execCommand('copy') && written;
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', listener, true);
  }
}

let pendingCopy: InkSelection | null = null;

async function blobHash(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await new Promise<ArrayBuffer>((resolve, reject) => {
    if (typeof blob.arrayBuffer === 'function') {
      blob.arrayBuffer().then(resolve, reject);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  }));
  let hash = 2166136261;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
  return `${bytes.length}:${(hash >>> 0).toString(16)}`;
}

async function decodedFingerprint(blob: Blob): Promise<ImageFingerprint | null> {
  let source: ImageBitmap | HTMLImageElement | undefined;
  let url: string | undefined;
  const canvas = document.createElement('canvas');
  try {
    if (typeof createImageBitmap === 'function') source = await createImageBitmap(blob);
    else {
      url = URL.createObjectURL(blob);
      source = await decodeImage(url);
    }
    const width = source.width || (source as HTMLImageElement).naturalWidth;
    const height = source.height || (source as HTMLImageElement).naturalHeight;
    if (!width || !height) return null;
    const sample = 64;
    canvas.width = Math.min(sample, width);
    canvas.height = Math.min(sample, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 2166136261;
    for (const byte of data) hash = Math.imul(hash ^ byte, 16777619);
    return { width, height, pixels: `${canvas.width}x${canvas.height}:${(hash >>> 0).toString(16)}` };
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    if (url) URL.revokeObjectURL(url);
    (source as ImageBitmap | undefined)?.close?.();
  }
}

export async function copySelection(selection: InkSelection, options: CopyOptions = {}, requireSystem = false): Promise<boolean> {
  const serialized = JSON.stringify({ version: 1, selection });
  const text = textFromSelection(selection);
  const html = `<div ${attribute}="${escapeHtml(serialized)}">${escapeHtml(text)}</div>`;
  if (!requireSystem) mirror(serialized, text);
  function fallbackCopy() {
    if (!legacyCopy(html, text)) return false;
    lastCopied = undefined;
    if (requireSystem) mirror(serialized, text);
    return true;
  }
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    return fallbackCopy();
  }
  pendingCopy = selection;
  try {
    const png = await renderSelectionCopyPng(selection, options);
    const [bytes, pixels] = await Promise.all([blobHash(png), decodedFingerprint(png)]);
    if (pendingCopy !== selection) return false;
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text], { type: 'text/plain' }),
      'image/png': png,
    })]);
    if (pendingCopy !== selection) return false;
    lastCopied = { selection, bytes, pixels };
    if (requireSystem) mirror(serialized, text);
    return true;
  } catch {
    return pendingCopy === selection && fallbackCopy();
  } finally {
    if (pendingCopy === selection) pendingCopy = null;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numbers(value: Record<string, unknown>, fields: string[]): boolean {
  return fields.every((field) => Number.isFinite(value[field]));
}

function box(value: unknown): boolean {
  return record(value) && numbers(value, ['minX', 'minY', 'maxX', 'maxY']);
}

function entry(value: unknown): value is Record<string, unknown> {
  return record(value) && typeof value.id === 'string' && typeof value.targetId === 'string' && Number.isFinite(value.createdAt);
}

function positioned(value: unknown): value is Record<string, unknown> & { width: number; height: number } {
  return entry(value) && numbers(value, ['x', 'y', 'width', 'height']) && (value.width as number) > 0 && (value.height as number) > 0
    && (value.layerId === undefined || (typeof value.layerId === 'string' && value.layerId.length > 0))
    && (value.rotation === undefined || Number.isFinite(value.rotation)) && (value.skew === undefined || Number.isFinite(value.skew));
}

function pageFrameEntry(value: unknown): value is CanvasPageFrame {
  return entry(value) && numbers(value, ['x', 'y', 'w', 'h', 'z']) && Number(value.w) > 0 && Number(value.h) > 0
    && typeof value.docId === 'string' && !!value.docId && Number.isInteger(value.page) && Number(value.page) > 0
    && (value.layerId === undefined || (typeof value.layerId === 'string' && value.layerId.length > 0))
    && (value.rotation === undefined || Number.isFinite(value.rotation));
}

function imageEntry(value: unknown): boolean {
  if (!positioned(value) || typeof value.imageDataUrl !== 'string' || !imageUrlPattern.test(value.imageDataUrl)) return false;
  if (value.crop === undefined) return true;
  const crop = value.crop;
  if (!record(crop) || !numbers(crop, ['x', 'y', 'width', 'height'])) return false;
  const { x, y, width, height } = crop as { x: number; y: number; width: number; height: number };
  return x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1.00001 && y + height <= 1.00001;
}

function point(value: unknown): boolean {
  return record(value) && numbers(value, ['x', 'y']);
}

function snappedShape(value: unknown): boolean {
  return value === undefined || (record(value) && Array.isArray(value.points) && value.points.every(point)
    && ['line', 'arrow', 'circle', 'ellipse', 'rectangle', 'square', 'triangle'].includes(String(value.kind))
    && (value.center === undefined || point(value.center))
    && ['rx', 'ry', 'angle'].every((field) => value[field] === undefined || Number.isFinite(value[field])));
}

function shapeStroke(value: unknown): boolean {
  return value === undefined || (record(value)
    && ['rect', 'rounded-rect', 'ellipse', 'line', 'arrow', 'triangle'].includes(String(value.kind))
    && ['stroke', 'fill', 'both'].includes(String(value.fillMode))
    && numbers(value, ['x1', 'y1', 'x2', 'y2', 'strokeWidth', 'opacity'])
    && Number(value.strokeWidth) >= 0 && Number(value.opacity) >= 0 && Number(value.opacity) <= 1
    && typeof value.strokeColor === 'string' && typeof value.fillColor === 'string'
    && ['maskReveal', 'revealed'].every((field) => value[field] === undefined || typeof value[field] === 'boolean')
    && ['cornerRadius', 'rotation'].every((field) => value[field] === undefined || Number.isFinite(value[field])));
}

function strokeEntry(value: unknown): boolean {
  return entry(value) && typeof value.layerId === 'string' && box(value.bbox) && snappedShape(value.snappedShape)
    && shapeStroke(value.shape)
    && (value.rulerSnap === undefined || (record(value.rulerSnap) && point(value.rulerSnap.start) && point(value.rulerSnap.end)))
    && record(value.brush) && typeof value.brush.color === 'string' && numbers(value.brush, ['size', 'opacity', 'smoothing'])
    && ['gel', 'fountain', 'ballpoint', 'pencil', 'highlighter', 'engineering', 'neon', 'eraser'].includes(String(value.brush.kind))
    && Array.isArray(value.points) && value.points.every((sample) => record(sample)
      && numbers(sample, ['x', 'y', 'pressure', 'tiltX', 'tiltY', 'timestamp']));
}

export function validateSelection(selection: unknown): InkSelection | null {
  if (!record(selection)) return null;
  const { strokes, notes, images, clips, docRefs, pageFrames = [] } = selection;
  if (!Array.isArray(strokes) || !strokes.every(strokeEntry)
    || !Array.isArray(notes) || !notes.every((note) => positioned(note) && typeof note.content === 'string' && typeof note.collapsed === 'boolean')
    || !Array.isArray(images) || !images.every(imageEntry)
    || !Array.isArray(clips) || !clips.every((clip) => positioned(clip) && imageEntry(clip)
      && typeof clip.sourceDocId === 'string' && Number.isInteger(clip.sourcePage) && box(clip.sourceRect))
    || (docRefs !== undefined && (!Array.isArray(docRefs) || !docRefs.every((card) => positioned(card)
      && typeof card.docId === 'string' && !!card.docId && typeof card.titleSnapshot === 'string' && Number.isFinite(card.updatedAt)
      && (card.previewMode === undefined || card.previewMode === 'crop' || card.previewMode === 'fit')
      && (card.previewHeight === undefined || Number.isFinite(card.previewHeight))
      && (card.preset === undefined || card.preset === 'S' || card.preset === 'M' || card.preset === 'L'))))
    || !Array.isArray(pageFrames) || !pageFrames.every(pageFrameEntry)) return null;
  return { strokes, notes, images, clips, pageFrames, ...(docRefs && { docRefs }) };
}

function deserialize(serialized: string | null): InkSelection | null {
  if (!serialized || serialized.length > maxSerializedLength) return null;
  try {
    const { version, selection } = JSON.parse(serialized) as { version: unknown; selection: unknown };
    const content = version === 1 && validateSelection(selection);
    return content && (content.strokes.length || content.notes.length || content.images.length || content.clips.length ||
      content.docRefs?.length || content.pageFrames.length)
      ? content : null;
  } catch {
    return null;
  }
}

function nativeSelection(html: string): InkSelection | null {
  if (!html.includes(attribute) || html.length > maxSerializedLength * 3) return null;
  const template = document.createElement('template');
  template.innerHTML = html;
  return deserialize(template.content.querySelector(`div[${attribute}]`)?.getAttribute(attribute) ?? null);
}

function readMirror(): InkSelection | null {
  try {
    const latest = localStorage.getItem(storageKey);
    return deserialize(latest) ?? deserialize(fallback?.serialized ?? null);
  } catch {
    return deserialize(fallback?.serialized ?? null);
  }
}

export async function readClipboard(data: DataTransfer | null): Promise<ClipboardContent | null> {
  // The system may still expose the previous item while the PNG is being encoded.
  if (pendingCopy) return { kind: 'inkos', selection: pendingCopy };
  const html = data?.getData('text/html') ?? '';
  const text = data?.getData('text/plain') ?? '';
  const native = nativeSelection(html);
  if (native) return { kind: 'inkos', selection: native };
  const image = data && (Array.from(data.items).find((item) => item.type.startsWith('image/'))?.getAsFile()
    ?? Array.from(data.files).find((file) => file.type.startsWith('image/')));
  if (image) {
    const copied = lastCopied;
    if (copied) {
      const [bytes, pixels] = await Promise.all([blobHash(image), decodedFingerprint(image)]);
      if (bytes === copied.bytes || (pixels && copied.pixels && pixels.width === copied.pixels.width && pixels.height === copied.pixels.height && pixels.pixels === copied.pixels.pixels)) {
        return { kind: 'inkos', selection: copied.selection };
      }
    }
    return { kind: 'image', file: image };
  }
  // Some Chromium clipboard events expose an image MIME type without a readable
  // file. Preserve the in-app copy when the browser cannot provide image bytes.
  if (lastCopied && data?.types.some((type) => type.startsWith('image/'))) {
    return { kind: 'inkos', selection: lastCopied.selection };
  }
  if (text && !html && text === fallback?.text) {
    const selection = deserialize(fallback.serialized);
    if (selection) return { kind: 'inkos', selection };
  }
  if (text) return { kind: 'text', text };
  if (!data || data.types.length === 0) {
    const selection = readMirror();
    if (selection) return { kind: 'inkos', selection };
  }
  return null;
}
