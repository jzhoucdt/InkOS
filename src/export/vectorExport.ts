import { getSelectionBounds } from '../canvas/geometry';
import { groupLayerContent } from '../canvas/layerContent';
import { escapeHtml } from '../canvas/markdown';
import { paperColors, resolvePaperTone } from '../canvas/paperRenderer';
import { shapePaint, traceShapeStroke, type StrokePath } from '../canvas/shapePaint';
import { neonPaintLayers, strokeStyle, tracePencilGrain, traceStroke } from '../canvas/strokeRenderer';
import { activeRulerSnap, smoothPoints } from '../engine/pressure';
import { prepareStrokeGeometry } from '../workers/inkGeometry';
import { DOC_REF_TITLE_HEIGHT, docRefPreviewHeight } from '../store/docRefCards';
import type { BBox, CanvasImage, CanvasPageFrame, DocRefCard, InkSelection, LayerMeta, MarkdownNote, PaperConfig, PdfClipCard, ShapeStrokeData, Stroke } from '../types/ink';
import type { PageFramePreview } from './pageFramePreviews';

export const area = (bounds: BBox) => ({
  width: Math.max(1, bounds.maxX - bounds.minX), height: Math.max(1, bounds.maxY - bounds.minY),
});

export function computeContentBounds(content: InkSelection, padding = 0): BBox | null {
  const bounds = getSelectionBounds({ ...content, notes: content.notes.map((note) => note.collapsed ? { ...note, height: 32 } : note) });
  if (!bounds) return null;
  const inset = Number.isFinite(padding) ? Math.max(0, padding) : 0;
  return { minX: bounds.minX - inset, minY: bounds.minY - inset, maxX: bounds.maxX + inset, maxY: bounds.maxY + inset };
}

function vectorPath(trace: (path: StrokePath) => void): string {
  const commands: string[] = [];
  const add = (name: string, ...args: number[]) => commands.push(`${name}${args.map((n) => Math.round(n * 1e5) / 1e5).join(' ')}`);
  let currentX = 0, currentY = 0;
  const to = (name: string, x: number, y: number) => {
    add(name, x, y);
    currentX = x;
    currentY = y;
  };
  trace({
    moveTo: (x, y) => to('M', x, y),
    lineTo: (x, y) => to('L', x, y),
    quadraticCurveTo: (x, y, endX, endY) => {
      // Express the quadratic exactly as a cubic for PDF's path operators.
      add('C', (currentX + 2 * x) / 3, (currentY + 2 * y) / 3, (endX + 2 * x) / 3, (endY + 2 * y) / 3, endX, endY);
      currentX = endX;
      currentY = endY;
    },
    bezierCurveTo: (x1, y1, x2, y2, x, y) => {
      add('C', x1, y1, x2, y2, x, y);
      currentX = x;
      currentY = y;
    },
    // Two Béziers per half ellipse avoid parser-specific SVG arc handling.
    ellipse: (x, y, rx, ry, angle) => {
      const sine = Math.sin(angle), cosine = Math.cos(angle), k = .5522847498307936;
      const point = (px: number, py: number) => [x + px * rx * cosine - py * ry * sine, y + px * rx * sine + py * ry * cosine];
      add('M', ...point(1, 0));
      add('C', ...point(1, k), ...point(k, 1), ...point(0, 1));
      add('C', ...point(-k, 1), ...point(-1, k), ...point(-1, 0));
      add('C', ...point(-1, -k), ...point(-k, -1), ...point(0, -1));
      add('C', ...point(k, -1), ...point(1, -k), ...point(1, 0));
      add('Z');
    },
    closePath: () => add('Z'),
  });
  return commands.join(' ');
}

export function strokeVector(stroke: Stroke, previewLegacyWithV2 = false) {
  return { path: vectorPath((path) => traceStroke(path, stroke, prepareStrokeGeometry(stroke, 1, { previewLegacyWithV2 }))),
    ...strokeStyle(stroke) };
}

export function shapeVector(shape: ShapeStrokeData, opacity: number, dark: boolean) {
  const paint = shapePaint(shape, opacity, false, dark);
  const path = vectorPath((path) => traceShapeStroke(path, shape));
  return [
    ...[paint.fill, paint.border].flatMap((part) => part ? [{ ...part, path }] : []),
    ...paint.decorations.map(({ trace, ...part }) => ({ ...part, path: vectorPath(trace) })),
  ].filter(({ path }) => path);
}

export function pencilGrain(stroke: Stroke): string {
  const dots: string[] = [];
  const ruler = stroke.brush.kind === 'pencil' ? activeRulerSnap(stroke) : undefined;
  const points = ruler ? smoothPoints(stroke.points, stroke.brush.smoothing, ruler) : stroke.points;
  tracePencilGrain(stroke, points, (x, y, size) => dots.push(`M${x} ${y}h${size}v${size}h-${size}Z`));
  return dots.join(' ');
}

function svgPaper(paper: PaperConfig, bounds: BBox): string {
  const { width, height } = area(bounds);
  const { pattern } = paper;
  const spacing = Math.max(4, paper.spacing);

  // Import helper functions from paperRenderer
  const resolveBg = paper.customBgColor && /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(paper.customBgColor.trim())
    ? paper.customBgColor : (paperColors[resolvePaperTone(paper.tone)] ?? paperColors.kokuyo);
  const resolveLine = paper.customLineColor && /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(paper.customLineColor.trim())
    ? paper.customLineColor : ((() => {
      // Inline simple line color resolution
      const lineColors: Record<string, string> = {
        kokuyo: '#CFDCE2', cream: '#DFD3BD', white: '#E2E5EC', mist: '#D8DCE3',
        sage: '#CFE0CC', ice: '#CFDDE9', blush: '#E8D4D8', kraft: '#CEBA98',
        dark: '#2D313B', chalkboard: '#30453B', blueprint: '#3A649E',
        sepia: '#DFD3BD', 'soft-gray': '#D8DCE3',
      };
      return lineColors[paper.tone] ?? lineColors.kokuyo;
    })());

  const fill = `<rect x="${bounds.minX}" y="${bounds.minY}" width="${width}" height="${height}" fill="${resolveBg}"/>`;
  if (pattern === 'blank') return fill;

  const ink = resolveLine;
  const opacity = Math.max(0.08, Math.min(1, paper.opacity));
  const patternHeight = pattern === 'isometric' ? spacing * Math.sqrt(3) : spacing;

  const mark: Record<string, string> = {
    dot: `<rect width="1.45" height="1.45" fill="${ink}"/>`,
    grid: `<path d="M0 0 H${spacing} M0 0 V${spacing}"/>`,
    ruled: `<path d="M0 0 H${spacing}"/>`,
    'dot-ruled': `<path d="M0 0 H${spacing}"/><rect width="1.15" height="1.15" fill="${ink}" opacity="${Math.min(1, opacity * 1.25)}"/>`,
    engineering: `<path d="M0 0 H${spacing} M0 0 V${spacing}" opacity="0.65"/><path d="M0 0 H${spacing * 5} M0 0 V${spacing * 5}" stroke-width="1.15" opacity="${Math.min(1, opacity * 1.35)}"/>`,
    isometric: `<path d="M0 0 V${patternHeight} M0 0 L${spacing} ${patternHeight} M0 ${patternHeight} L${spacing} 0"/>`,
    cornell: `<path d="M0 0 H${spacing}"/><path d="M140 0 V${spacing}" stroke="rgba(196,108,112,${opacity * 0.72})"/>`,
  };

  return `${fill}<defs><pattern id="ink-paper" patternUnits="userSpaceOnUse" width="${spacing}" height="${patternHeight}"><g stroke="${ink}" stroke-width="${pattern === 'dot' ? 0 : 1}" opacity="${opacity}">${mark[pattern] ?? mark.ruled}</g></pattern></defs><rect x="${bounds.minX}" y="${bounds.minY}" width="${width}" height="${height}" fill="url(#ink-paper)"/>`;
}

function objectTransform(object: { x: number; y: number; rotation?: number; skew?: number }): string {
  return `translate(${object.x} ${object.y}) rotate(${(object.rotation ?? 0) * 180 / Math.PI}) skewX(${(object.skew ?? 0) * 180 / Math.PI})`;
}

function svgImage(object: CanvasImage | PdfClipCard): string {
  if (!/^data:image\/(?:png|jpe?g|webp|gif|svg\+xml|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,/i.test(object.imageDataUrl)) return '';
  const { width, height } = object;
  const crop = 'crop' in object ? object.crop : undefined;
  const href = escapeHtml(object.imageDataUrl);
  const image = crop
    ? `<svg width="${width}" height="${height}" viewBox="${crop.x} ${crop.y} ${crop.width} ${crop.height}" preserveAspectRatio="none"><image href="${href}" width="1" height="1" preserveAspectRatio="none"/></svg>`
    : `<image href="${href}" width="${width}" height="${height}" preserveAspectRatio="none"/>`;
  const label = 'sourcePage' in object ? `P.${object.sourcePage}` : '';
  const badgeWidth = Math.max(5, label.length) * 7 + 16;
  const page = label ? `<rect x="5" y="5" width="${badgeWidth}" height="21" rx="4" fill="white"/><text x="${5 + badgeWidth / 2}" y="20" text-anchor="middle" font-size="11" font-family="monospace" style="font-variant-numeric:tabular-nums">${escapeHtml(label)}</text>` : '';
  return `<g transform="${objectTransform(object)}">${image}${page}</g>`;
}

function svgDocRef(card: DocRefCard, dark: boolean, cover?: string): string {
  const { width, height } = card;
  const title = escapeHtml(card.titleSnapshot);
  const previewHeight = docRefPreviewHeight(card);
  const preview = cover && /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,/i.test(cover)
    ? `<image href="${escapeHtml(cover)}" y="${DOC_REF_TITLE_HEIGHT}" width="${width}" height="${previewHeight}" preserveAspectRatio="xMidYMid ${card.previewMode === 'fit' ? 'meet' : 'slice'}"/>`
    : '';
  return `<g transform="${objectTransform(card)}"><title>${title}</title>
    <rect width="${width}" height="${height}" rx="6" fill="${dark ? '#24262d' : '#f0f1f5'}" stroke="${dark ? '#484b55' : '#ccd0d8'}"/>
    <svg width="${width}" height="${DOC_REF_TITLE_HEIGHT}" overflow="hidden"><text x="9" y="18" font-size="12" font-family="sans-serif" fill="${dark ? '#f2f3f6' : '#20242c'}">${title}</text></svg>
    ${preview}</g>`;
}

function svgPageFrame(frame: CanvasPageFrame, preview?: string): string {
  const { w, h, docId, page } = frame;
  const label = `PDF · P.${page}`;
  const content = preview && /^data:image\/(?:png|jpe?g|webp);base64,/i.test(preview)
    ? `<image href="${escapeHtml(preview)}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid meet"/>`
    : `<svg width="${w}" height="${h}" overflow="hidden"><text x="8" y="18" font-size="11" font-family="monospace" fill="#4b5563">${label}</text></svg>`;
  return `<g transform="${objectTransform(frame)}"><title>${label} · ${escapeHtml(docId)}</title><rect width="${w}" height="${h}" fill="white"/>${content}</g>`;
}

function svgNote(note: MarkdownNote, index: number, dark: boolean): string {
  const height = note.collapsed ? 32 : note.height;
  const lines = note.collapsed ? [] : note.content.split('\n').slice(0, Math.max(0, Math.floor((height - 36) / 17)));
  return `<g transform="${objectTransform(note)}" font-family="sans-serif" fill="${dark ? '#ecedef' : '#16171a'}">
    <clipPath id="ink-note-${index}"><rect width="${note.width}" height="${height}" rx="8"/></clipPath>
    <g clip-path="url(#ink-note-${index})"><rect width="${note.width}" height="${height}" fill="${dark ? '#17181b' : '#fff'}"/>
    <rect width="${note.width}" height="31" fill="${dark ? '#1d1e22' : '#f6f6f8'}"/><text x="11" y="20" font-size="11">Markdown</text>
    ${lines.map((line, i) => `<text x="11" y="${52 + i * 17}" font-size="13" xml:space="preserve">${escapeHtml(line)}</text>`).join('')}</g>
    <rect width="${note.width}" height="${height}" rx="8" fill="none" stroke="${dark ? '#34363d' : '#d5d7de'}"/></g>`;
}

function vectorColor(color: string): string {
  return /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(color) ? color : '#202124';
}

function svgStroke(stroke: Stroke, layerOpacity: number, dark: boolean, index: number, previewLegacyWithV2: boolean): string {
  if (stroke.shape) return shapeVector(stroke.shape, layerOpacity, dark).map(({ path, color, opacity, width, dash }) => {
    const paint = width === undefined ? `fill="${vectorColor(color)}"` :
      `fill="none" stroke="${vectorColor(color)}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${dash?.length ? ` stroke-dasharray="${dash.join(' ')}"` : ''}`;
    return `<path d="${path}" ${paint} opacity="${opacity}"/>`;
  }).join('');
  const { path, fill, opacity, dash } = strokeVector(stroke, previewLegacyWithV2);
  if (!path) return '';
  const color = vectorColor(stroke.brush.color);
  const alpha = opacity * layerOpacity;
  if (stroke.brush.kind === 'neon') {
    const { minX, minY } = stroke.bbox;
    const { width, height } = area(stroke.bbox);
    return neonPaintLayers(color, stroke.brush.size, dark).map((layer, pass) => {
      const id = `ink-neon-${index}-${pass}`;
      const filter = layer.blur > 0 ? `<defs><filter id="${id}" filterUnits="userSpaceOnUse" x="${minX}" y="${minY}" width="${width}" height="${height}"><feGaussianBlur stdDeviation="${layer.blur / 2}"/><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>` : '';
      const blend = layer.blend === 'lighter' ? ' style="mix-blend-mode:plus-lighter"' : '';
      return `${filter}<path d="${path}" fill="none" stroke="${layer.color}" stroke-width="${layer.width}" stroke-linecap="round" stroke-linejoin="round" opacity="${alpha * layer.opacity}"${filter ? ` filter="url(#${id})"` : ''}${blend}/>`;
    }).join('');
  }
  const paint = fill ? `fill="${color}"` : `fill="none" stroke="${color}" stroke-width="${stroke.brush.size}" stroke-linecap="round" stroke-linejoin="round"${dash.length ? ` stroke-dasharray="${dash.join(' ')}"` : ''}`;
  const blend = stroke.brush.kind === 'highlighter' ? ` style="mix-blend-mode:${dark ? 'screen' : 'multiply'}"` : '';
  const grain = pencilGrain(stroke);
  return `<path d="${path}" ${paint} opacity="${alpha}"${blend}/>${grain ? `<path d="${grain}" fill="${color}" opacity="${alpha * .28}"/>` : ''}`;
}

export function generateSvg(content: InkSelection, bounds: BBox, paper?: PaperConfig, scale = 1, layers?: readonly LayerMeta[],
  documentCover?: (docId: string) => string | undefined, pageFramePreview?: PageFramePreview,
  previewLegacyWithV2 = false,
): string {
  const { width, height } = area(bounds);
  // Check if paper is dark using simple luminance check
  const isDark = paper && (() => {
    const resolveBg = paper.customBgColor && /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(paper.customBgColor.trim())
      ? paper.customBgColor : (paperColors[resolvePaperTone(paper.tone)] ?? paperColors.kokuyo);
    const hex = resolveBg.trim().replace(/^#/, '');
    let r: number, g: number, b: number;
    if (/^[0-9a-f]{3}$/i.test(hex)) {
      r = Number.parseInt(hex[0] + hex[0], 16);
      g = Number.parseInt(hex[1] + hex[1], 16);
      b = Number.parseInt(hex[2] + hex[2], 16);
    } else if (/^[0-9a-f]{6}$/i.test(hex)) {
      r = (Number.parseInt(hex, 16) >> 16) & 255;
      g = (Number.parseInt(hex, 16) >> 8) & 255;
      b = Number.parseInt(hex, 16) & 255;
    } else {
      return false;
    }
    const [rLin, gLin, bLin] = [r, g, b].map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    const luminance = 0.2126 * rLin + 0.7152 * gLin + 0.0722 * bLin;
    return luminance < 0.25;
  })();

  let noteIndex = 0;
  let strokeIndex = 0;
  const artwork = groupLayerContent(content, layers).map(({ content, opacity }) => {
    const withOpacity = (svg: string) => svg && opacity < 1 ? `<g opacity="${opacity}">${svg}</g>` : svg;
    return [
      ...[...content.pageFrames].sort((a, b) => a.z - b.z).map((frame) => withOpacity(svgPageFrame(frame, pageFramePreview?.(frame)))),
      ...content.strokes.map((stroke) => svgStroke(stroke, opacity, isDark ?? false, strokeIndex++, previewLegacyWithV2)),
      ...[...content.images, ...content.clips].map((image) => withOpacity(svgImage(image))),
      ...(content.docRefs ?? []).map((card) => withOpacity(svgDocRef(card, isDark ?? false, documentCover?.(card.docId)))),
      ...content.notes.map((note) => withOpacity(svgNote(note, noteIndex++, isDark ?? false))),
    ].join('');
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="${bounds.minX} ${bounds.minY} ${width} ${height}">${paper ? svgPaper(paper, bounds) : ''}${artwork}</svg>`;
}
