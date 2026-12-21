import mammoth from 'mammoth';
import './docxContent.css';
import contentStyles from './docxContent.css?raw';

export const DOCX_PAGE_WIDTH = 794;
export const DOCX_PAGE_HEIGHT = 1123;
export const DOCX_PAGE_PADDING = 56;
export const DOCX_CONTENT_STYLES = contentStyles;

export interface ConvertedDocx {
  pages: string[];
  warnings: string[];
}

const allowedTags = new Set([
  'A', 'B', 'BLOCKQUOTE', 'BR', 'CAPTION', 'CODE', 'DD', 'DIV', 'DL', 'DT', 'EM', 'FIGCAPTION', 'FIGURE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'I', 'IMG', 'LI', 'OL', 'P', 'PRE', 'S', 'SPAN',
  'STRONG', 'SUB', 'SUP', 'TABLE', 'TBODY', 'TD', 'TH', 'THEAD', 'TR', 'U', 'UL',
]);
const discardTags = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH']);
const rasterType = /^image\/(?:png|jpe?g|gif|webp|bmp)$/i;
const rasterUrl = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
const pageBreakClass = 'ink-docx-break';
let wordSegmenter: Intl.Segmenter | null | undefined;

function getWordSegmenter(): Intl.Segmenter | null {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return null;
  if (wordSegmenter === undefined) {
    try {
      wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
    } catch {
      wordSegmenter = null;
    }
  }
  return wordSegmenter;
}

function segmentWords(text: string): Array<{ index: number; segment: string }> {
  const segmenter = getWordSegmenter();
  if (segmenter) return [...segmenter.segment(text)];
  const segments: Array<{ index: number; segment: string }> = [];
  const pattern = /\s+|\S+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    segments.push({ index: match.index, segment: match[0] });
  }
  return segments;
}

function safeAttribute(element: Element, attribute: Attr): boolean {
  const { name, value } = attribute;
  const tag = element.tagName;
  switch (name) {
    case 'id': return /^[a-z0-9_-]+$/i.test(value);
    case 'href': return tag === 'A' && /^(?:https?:\/\/|mailto:|#[a-z0-9_-]+$)/i.test(value);
    case 'src': return tag === 'IMG' && rasterUrl.test(value);
    case 'alt': return tag === 'IMG';
    case 'colspan':
    case 'rowspan': return (tag === 'TH' || tag === 'TD') && /^[1-9]\d{0,2}$/.test(value);
    case 'start': return tag === 'OL' && /^-?\d{1,8}$/.test(value);
    case 'class': return tag === 'BR' && value === pageBreakClass;
    default: return false;
  }
}

function sanitize(html: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const element of template.content.querySelectorAll('*')) {
    if (discardTags.has(element.tagName) || element.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      element.remove();
      continue;
    }
    if (!allowedTags.has(element.tagName)) {
      element.replaceWith(...element.childNodes);
      continue;
    }
    for (const attribute of [...element.attributes]) {
      if (!safeAttribute(element, attribute)) element.removeAttribute(attribute.name);
    }
    if (element.tagName === 'IMG' && !element.hasAttribute('src')) element.remove();
    if (element.tagName === 'A' && !element.getAttribute('href')?.startsWith('#')) {
      element.setAttribute('target', '_blank');
      element.setAttribute('rel', 'noopener noreferrer');
    }
  }
  return template.content;
}

async function sizeImages(fragment: DocumentFragment) {
  await Promise.all([...fragment.querySelectorAll('img')].map(async (element) => {
    const image = new Image();
    image.src = element.src;
    try {
      await image.decode();
      const scale = Math.min(1, (DOCX_PAGE_WIDTH - DOCX_PAGE_PADDING * 2) / image.naturalWidth, 966 / image.naturalHeight);
      element.width = Math.max(1, Math.round(image.naturalWidth * scale));
      element.height = Math.max(1, Math.round(image.naturalHeight * scale));
    } catch {
      element.remove();
    }
  }));
}

interface Breakpoint {
  node: Node;
  offset: number;
}

function clonePart(block: HTMLElement, start?: Breakpoint, end?: Breakpoint): HTMLElement {
  const range = document.createRange();
  range.selectNodeContents(block);
  if (start) range.setStart(start.node, start.offset);
  if (end) range.setEnd(end.node, end.offset);
  const next = block.cloneNode(false) as HTMLElement;
  next.append(range.cloneContents());
  return next;
}

function afterNode(node: Node): Breakpoint {
  const parent = node.parentNode!;
  return { node: parent, offset: Array.prototype.indexOf.call(parent.childNodes, node) + 1 };
}

function forcedBreaks(block: HTMLElement): Array<HTMLElement | null> {
  const pieces: Array<HTMLElement | null> = [];
  let marker = block.querySelector(`.${pageBreakClass}`);
  while (marker) {
    const after = afterNode(marker);
    pieces.push(clonePart(block, undefined, { ...after, offset: after.offset - 1 }), null);
    block = clonePart(block, after);
    marker = block.querySelector(`.${pageBreakClass}`);
  }
  pieces.push(block);
  return pieces;
}

function flowBreakpoints(block: HTMLElement): Breakpoint[] {
  const candidates: Breakpoint[] = [];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text) {
      for (const { index, segment } of segmentWords(node.data)) {
        // A long unbroken run still wraps in the page and needs possible split points.
        for (let offset = 64; offset < segment.length; offset += 64) {
          if (!/[\uDC00-\uDFFF]/u.test(segment[offset])) candidates.push({ node, offset: index + offset });
        }
        candidates.push({ node, offset: index + segment.length });
      }
    } else if (node instanceof HTMLImageElement || node instanceof HTMLBRElement) {
      candidates.push(afterNode(node));
    }
  }
  return candidates;
}

function splitBlock(block: HTMLElement, fits: (prefix: HTMLElement) => boolean): [HTMLElement, HTMLElement] | undefined {
  const rows = block instanceof HTMLTableElement ? [...block.rows] :
    (block instanceof HTMLOListElement || block instanceof HTMLUListElement) ? [...block.children] : [];
  const structured = rows.slice(0, -1).map(afterNode);
  for (const getCandidates of [() => structured, () => flowBreakpoints(block)]) {
    const candidates = getCandidates();
    let start = 0;
    let end = candidates.length - 1;
    let best = -1;
    while (start <= end) {
      const middle = Math.floor((start + end) / 2);
      if (fits(clonePart(block, undefined, candidates[middle]))) {
        best = middle;
        start = middle + 1;
      } else {
        end = middle - 1;
      }
    }
    if (best < 0) continue;
    const prefix = clonePart(block, undefined, candidates[best]);
    const suffix = clonePart(block, candidates[best]);
    if (!isContent(prefix) || !isContent(suffix)) continue;
    if (prefix instanceof HTMLOListElement && suffix instanceof HTMLOListElement) {
      suffix.start = (block instanceof HTMLOListElement ? block.start : 1) + prefix.children.length;
    }
    suffix.removeAttribute('id');
    return [prefix, suffix];
  }
  return undefined;
}

function isContent(element: HTMLElement): boolean {
  return Boolean(element.textContent.trim() || element.matches('br,img,hr,table') || element.querySelector('br,img,hr,table'));
}

async function paginate(fragment: DocumentFragment): Promise<string[]> {
  const staging = document.createElement('div');
  staging.className = 'docx-page-content';
  Object.assign(staging.style, { position: 'fixed', inset: '0 auto auto -10000px', visibility: 'hidden', pointerEvents: 'none' });
  staging.setAttribute('aria-hidden', 'true');
  document.body.append(staging);
  const pages: string[] = [];
  const flush = () => {
    pages.push(staging.innerHTML);
    staging.replaceChildren();
  };
  const fits = (block: HTMLElement) => {
    staging.append(block);
    const fitsOnPage = staging.scrollHeight <= DOCX_PAGE_HEIGHT;
    block.remove();
    return fitsOnPage;
  };
  try {
    for (const node of [...fragment.childNodes]) {
      if (!(node instanceof HTMLElement) && !node.textContent?.trim()) continue;
      const wrapper = node instanceof HTMLElement && !node.matches('img,br,a,span') ? node : document.createElement('p');
      if (wrapper !== node) wrapper.append(node);
      for (let block of forcedBreaks(wrapper)) {
        if (block === null) {
          flush();
          continue;
        }
        if (!isContent(block)) continue;
        if (!fits(block) && staging.childElementCount) {
          const currentPage = document.createDocumentFragment();
          currentPage.append(...staging.childNodes);
          const fitsOnFreshPage = fits(block);
          staging.append(currentPage);
          if (fitsOnFreshPage) flush();
        }
        while (!fits(block)) {
          const parts = splitBlock(block, fits);
          if (!parts) {
            if (!staging.childElementCount) break;
            flush();
            continue;
          }
          staging.append(parts[0]);
          flush();
          block = parts[1];
          if (pages.length % 8 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
        staging.append(block);
      }
    }
    if (staging.childElementCount || !pages.length) flush();
    return pages;
  } finally {
    staging.remove();
  }
}

export async function convertDocx(bytes: Uint8Array): Promise<ConvertedDocx> {
  const result = await mammoth.convertToHtml({ arrayBuffer: Uint8Array.from(bytes).buffer }, {
    externalFileAccess: false,
    includeEmbeddedStyleMap: false,
    styleMap: [`br[type='page'] => br.${pageBreakClass}:fresh`],
    convertImage: mammoth.images.imgElement(async (image) => {
      if (!rasterType.test(image.contentType)) return { src: '' };
      return { src: `data:${image.contentType};base64,${await image.readAsBase64String()}` };
    }),
  });
  const fragment = sanitize(result.value);
  await sizeImages(fragment);
  return { pages: await paginate(fragment), warnings: result.messages.map((message) => message.message) };
}
