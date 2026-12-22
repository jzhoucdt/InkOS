import type { ArtboardConfig, ArtboardPreset, BBox, PaperConfig, PaperPattern, PaperTone } from '../types/ink';
import type { Camera, Point } from './geometry';

type FixedPaperTone = Exclude<PaperTone, 'auto'>;

export const paperColors: Record<PaperTone, string> = {
  auto: '#FFFFFF',
  kokuyo: '#F8F7F0',
  cream: '#F6EFE0',
  white: '#FFFFFF',
  mist: '#F1F2F4',
  sage: '#EEF4EC',
  ice: '#EEF4F9',
  blush: '#FAF2F3',
  kraft: '#EADCC4',
  dark: '#0F1012',
  chalkboard: '#1D2B24',
  blueprint: '#16325B',
  sepia: '#F8F3E6',      // legacy
  'soft-gray': '#F1F2F4', // legacy
};

export const paperLineColors: Record<PaperTone, string> = {
  auto: '#ECEEF2',
  kokuyo: '#CFDCE2',
  cream: '#DFD3BD',
  white: '#ECEEF2',
  mist: '#D8DCE3',
  sage: '#CFE0CC',
  ice: '#CFDDE9',
  blush: '#E8D4D8',
  kraft: '#CEBA98',
  dark: '#22252C',
  chalkboard: '#30453B',
  blueprint: '#3A649E',
  sepia: '#DFD3BD',      // legacy
  'soft-gray': '#D8DCE3', // legacy
};

/** Tone presets for the UI. */
export interface PaperTonePreset {
  label: string;
  dark: boolean;
  recommended?: boolean;
}

export const PAPER_TONE_PRESETS: Record<PaperTone, PaperTonePreset> = {
  auto: { label: '跟随外观', dark: false, recommended: true },
  kokuyo: { label: '国誉米白', dark: false },
  cream: { label: '巴川暖纸', dark: false },
  white: { label: '纯净素白', dark: false },
  mist: { label: '雾凇浅灰', dark: false },
  sage: { label: '豆沙护眼绿', dark: false },
  ice: { label: '工程淡蓝', dark: false },
  blush: { label: '樱花浅粉', dark: false },
  kraft: { label: '复古牛皮纸', dark: false },
  dark: { label: '深色石墨', dark: true },
  chalkboard: { label: '经典黑板绿', dark: true },
  blueprint: { label: '建筑蓝图', dark: true },
  sepia: { label: '(旧) 米色', dark: false },
  'soft-gray': { label: '(旧) 浅灰', dark: false },
};

function isValidHex(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const value = raw.trim().replace(/^#/, '');
  return /^[0-9a-f]{3}$/i.test(value) || /^[0-9a-f]{6}$/i.test(value);
}

export function resolvePaperTone(tone: PaperTone = 'auto', dark = false): FixedPaperTone {
  return tone === 'auto' ? dark ? 'dark' : 'white' : tone;
}

export function resolvePaperForTheme(paper: PaperConfig, dark: boolean): PaperConfig {
  return paper.tone === 'auto' ? { ...paper, tone: resolvePaperTone(paper.tone, dark) } : paper;
}

export function resolvePaperBackground(paper?: Partial<PaperConfig>, dark = false): string {
  if (paper?.customBgColor && isValidHex(paper.customBgColor)) return paper.customBgColor;
  return paperColors[resolvePaperTone(paper?.tone, dark) as FixedPaperTone] ?? paperColors.white;
}

export function resolvePaperLineColor(paper?: Partial<PaperConfig>, dark = false): string {
  if (paper?.customLineColor && isValidHex(paper.customLineColor)) return paper.customLineColor;
  return paperLineColors[resolvePaperTone(paper?.tone, dark) as FixedPaperTone] ?? paperLineColors.white;
}

/** Checks if paper background (preset or custom) is dark, requiring dark-paper stroke blending. */
export function isDarkPaper(paper?: Partial<PaperConfig>): boolean {
  const bg = resolvePaperBackground(paper);
  const hex = bg.trim().replace(/^#/, '');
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
}

export function resolveVirtualPagePaper(page: { paper: PaperPattern; paperConfig?: PaperConfig }): PaperConfig {
  if (page.paperConfig) return page.paperConfig;
  return { pattern: page.paper, tone: 'kokuyo', spacing: 28, opacity: 0.85 };
}

export const artboardPresets = {
  infinite: { label: '无限无界', width: 0, height: 0 },
  'a4-portrait': { label: 'A4 纵向', width: 794, height: 1123 },
  'a4-landscape': { label: 'A4 横向', width: 1123, height: 794 },
  'a3-portrait': { label: 'A3 纵向', width: 1123, height: 1587 },
  '16:9': { label: '16:9', width: 1920, height: 1080 },
  '4:3': { label: '4:3', width: 1600, height: 1200 },
  custom: { label: '自定义', width: 1200, height: 800 },
} satisfies Record<ArtboardPreset, { label: string; width: number; height: number }>;

export function makeArtboard(preset: ArtboardPreset, width?: number, height?: number): ArtboardConfig {
  const size = artboardPresets[preset];
  const dimension = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) ? Math.min(100_000, Math.max(1, Math.round(value))) : fallback;
  return {
    preset, width: preset === 'custom' ? dimension(width, size.width) : size.width,
    height: preset === 'custom' ? dimension(height, size.height) : size.height,
  };
}

export function getArtboardBounds(artboard?: ArtboardConfig): BBox | undefined {
  if (!artboard || artboard.preset === 'infinite' || artboard.width <= 0 || artboard.height <= 0) return;
  const { x = 0, y = 0, width, height } = artboard;
  if (![x, y, width, height].every(Number.isFinite)) return;
  return { minX: x, minY: y, maxX: x + width, maxY: y + height };
}

function getArtboardPixelRect(artboard: ArtboardConfig, camera: Camera, dpr: number) {
  const bounds = getArtboardBounds(artboard);
  if (!bounds) return;
  const scale = dpr * camera.zoom;
  return {
    x: Math.floor(dpr * camera.x + bounds.minX * scale) + .5,
    y: Math.floor(dpr * camera.y + bounds.minY * scale) + .5,
    width: Math.max(1, Math.round(artboard.width * scale)),
    height: Math.max(1, Math.round(artboard.height * scale)),
  };
}

const crispPaperPosition = (position: number) => Math.round(position) + .5;
const paperDotSize = (dpr: number) => Math.max(1, Math.round(1.45 * dpr));
const paperDotStart = (position: number, size: number) => Math.floor(position - size / 2);
const maxPaperIterations = 512;
const MAX_DOT_TILE_STEP = 512;
const MAX_DOT_PATTERN_CACHE_ENTRIES = 8;

const dotPatternCache = new WeakMap<CanvasRenderingContext2D, Map<string, CanvasPattern>>();

type DotTileContext = Pick<CanvasRenderingContext2D, 'fillStyle' | 'fillRect'>;
type DotTileOffscreenCtor = new (width: number, height: number) => CanvasImageSource & {
  getContext(contextId: '2d'): DotTileContext | null;
};

function createDotTileCanvas(step: number): {
  canvas: CanvasImageSource;
  ctx: DotTileContext;
} | undefined {
  try {
    const OffscreenCtor = (globalThis as { OffscreenCanvas?: DotTileOffscreenCtor }).OffscreenCanvas;
    if (typeof OffscreenCtor === 'function') {
      const offscreen = new OffscreenCtor(step, step);
      const offscreenCtx = offscreen.getContext('2d');
      if (offscreenCtx) return { canvas: offscreen, ctx: offscreenCtx };
    }
  } catch {}
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const domCanvas = document.createElement('canvas');
    domCanvas.width = step;
    domCanvas.height = step;
    const domCtx = domCanvas.getContext('2d');
    if (domCtx) return { canvas: domCanvas, ctx: domCtx };
  }
  return undefined;
}

function getCachedDotPattern(
  ctx: CanvasRenderingContext2D,
  step: number,
  dotSize: number,
  fillStyle: string,
): CanvasPattern | null {
  let cache = dotPatternCache.get(ctx);
  const key = `${step}:${dotSize}:${fillStyle}`;
  const cached = cache?.get(key);
  if (cached && cache) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  const tile = createDotTileCanvas(step);
  if (!tile) return null;
  tile.ctx.fillStyle = fillStyle;
  tile.ctx.fillRect(0, 0, dotSize, dotSize);
  let pattern: CanvasPattern | null = null;
  try {
    pattern = ctx.createPattern(tile.canvas, 'repeat');
  } catch {
    return null;
  }
  if (!pattern) return null;

  if (!cache) {
    cache = new Map();
    dotPatternCache.set(ctx, cache);
  }
  if (cache.size >= MAX_DOT_PATTERN_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, pattern);
  return pattern;
}

function drawDotGrid(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  originX: number,
  originY: number,
  step: number,
  dotSize: number,
  fillStyle: string,
  each: (origin: number, extent: number, callback: (position: number, index: number) => void) => void,
): void {
  if (!Number.isFinite(originX) || !Number.isFinite(originY) || width <= 0 || height <= 0) return;

  if (
    Number.isInteger(step) &&
    step >= 1 &&
    step <= MAX_DOT_TILE_STEP &&
    typeof ctx.createPattern === 'function' &&
    typeof ctx.translate === 'function'
  ) {
    const pattern = getCachedDotPattern(ctx, step, dotSize, fillStyle);
    if (pattern) {
      const phaseX = ((originX % step) + step) % step;
      const phaseY = ((originY % step) + step) % step;
      const tx = ((paperDotStart(crispPaperPosition(phaseX), dotSize) % step) + step) % step;
      const ty = ((paperDotStart(crispPaperPosition(phaseY), dotSize) % step) + step) % step;
      ctx.save();
      ctx.translate(tx, ty);
      ctx.fillStyle = pattern;
      ctx.fillRect(-tx, -ty, width, height);
      ctx.restore();
      return;
    }
  }

  ctx.fillStyle = fillStyle;
  if (typeof Path2D === 'function') {
    const path = new Path2D();
    let hasDots = false;
    each(originX, width, (px) => {
      const dx = paperDotStart(px, dotSize);
      each(originY, height, (py) => {
        path.rect(dx, paperDotStart(py, dotSize), dotSize, dotSize);
        hasDots = true;
      });
    });
    if (hasDots) ctx.fill(path);
    return;
  }

  let hasDots = false;
  ctx.beginPath();
  each(originX, width, (px) => {
    const dx = paperDotStart(px, dotSize);
    each(originY, height, (py) => {
      ctx.rect(dx, paperDotStart(py, dotSize), dotSize, dotSize);
      hasDots = true;
    });
  });
  if (hasDots) ctx.fill();
}

function getPaperLattice(spacing: number, zoom: number, dpr: number) {
  const raw = spacing * zoom * dpr;
  if (!Number.isFinite(raw) || raw <= 0) return;
  const density = Math.max(1, 2 ** Math.ceil(Math.log2(9 * dpr / raw)));
  const step = raw * density;
  if (Number.isFinite(step)) return { density, step };
}

export function createPaperSnapResolver(paper: PaperConfig | undefined, camera: Camera, dpr: number,
  artboard?: ArtboardConfig): ((axis: 'x' | 'y', start: Point, end: Point) => number | undefined) | undefined {
  if (!paper || !['ruled', 'dot-ruled', 'grid', 'dot'].includes(paper.pattern)) return;
  const lattice = getPaperLattice(paper.spacing, camera.zoom, dpr);
  const scale = camera.zoom * dpr;
  if (!lattice || !Number.isFinite(scale) || scale <= 0) return;

  const { step } = lattice;
  const rect = artboard && getArtboardPixelRect(artboard, camera, dpr);
  const dots = paper.pattern === 'dot';
  const size = dots ? paperDotSize(dpr) : 0;
  const center = (position: number) => dots ? paperDotStart(position, size) + size / 2 : position;
  const centerOffset = center(.5);
  const origin = { x: camera.x * dpr, y: camera.y * dpr };
  const indexRange = (axis: 'x' | 'y') => {
    if (!rect) return { min: -Infinity, max: Infinity };
    const span = axis === 'x' ? rect.width : rect.height;
    const firstCenter = Math.ceil(rect[axis] - centerOffset);
    const lastCenter = Math.floor(rect[axis] + span - centerOffset);
    // Invert Math.round to find the lattice indices whose centers survive clipping.
    return {
      min: Math.ceil((firstCenter - .5 - origin[axis]) / step),
      max: Math.ceil((lastCenter + .5 - origin[axis]) / step) - 1,
    };
  };

  const ranges = { x: indexRange('x'), y: indexRange('y') };
  return (axis, start, end) => {
    if (axis === 'x' && paper.pattern !== 'grid' && !dots) return;
    const across = axis === 'x' ? 'y' : 'x';
    if (rect) {
      const lower = rect[across];
      const upper = lower + (across === 'x' ? rect.width : rect.height);
      const first = origin[across] + Math.min(start[across], end[across]) * scale;
      const last = origin[across] + Math.max(start[across], end[across]) * scale;
      if (last < lower || first > upper || (dots && ranges[across].min > ranges[across].max)) return;
    }

    const { min, max } = ranges[axis];
    if (min > max) return;
    const target = origin[axis] + start[axis] * scale;
    const index = (target - centerOffset - origin[axis]) / step;
    const position = (candidate: number) => {
      const bounded = Math.max(min, Math.min(max, candidate));
      return center(crispPaperPosition(origin[axis] + bounded * step));
    };
    const before = position(Math.floor(index));
    const after = position(Math.ceil(index));
    const nearest = Math.abs(before - target) <= Math.abs(after - target) ? before : after;
    return (nearest - origin[axis]) / scale;
  };
}

export function renderArtboard(ctx: CanvasRenderingContext2D, artboard: ArtboardConfig, camera: Camera, paper?: PaperConfig,
  pixelRatio?: number): void {
  const dpr = pixelRatio ?? ctx.canvas.width / (ctx.canvas.clientWidth || 1);
  const rect = getArtboardPixelRect(artboard, camera, dpr);
  if (!rect) return;
  const { x, y, width, height } = rect;
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.fillStyle = isDarkPaper(paper) ? '#24262a' : '#e8e9ed';
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.save();
  ctx.shadowColor = '#1118272b';
  ctx.shadowBlur = 12 * dpr;
  ctx.shadowOffsetY = 3 * dpr;
  ctx.fillStyle = resolvePaperBackground(paper);
  ctx.fillRect(x, y, width, height);
  ctx.restore();
  if (paper) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.clip();
    renderPaper(ctx, paper, camera, dpr);
    ctx.restore();
  }
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#7b829d';
  ctx.strokeRect(x, y, width, height);
  const label = `${artboard.width} × ${artboard.height}`;
  ctx.font = `${11 * dpr}px system-ui`;
  ctx.fillStyle = isDarkPaper(paper) ? '#e5e7eb' : '#41475a';
  ctx.fillText(label, x + 5 * dpr, y >= 17 * dpr ? y - 5 * dpr : y + 15 * dpr);
}

export function renderPaper(ctx: CanvasRenderingContext2D, paper: PaperConfig, camera: Camera, pixelRatio?: number): void {
  const { width, height } = ctx.canvas;
  ctx.clearRect(0, 0, width, height);
  const bgColor = resolvePaperBackground(paper);
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, width, height);
  if (paper.pattern === 'blank') return;

  const dpr = pixelRatio ?? width / (ctx.canvas.clientWidth || width);
  const lattice = getPaperLattice(paper.spacing, camera.zoom, dpr);
  if (!lattice) return;
  const { density, step } = lattice;
  const x = camera.x * dpr, y = camera.y * dpr;
  const each = (origin: number, extent: number, callback: (position: number, index: number) => void) => {
    const first = Math.floor(-origin / step), last = Math.ceil((extent - origin) / step);
    if (!Number.isFinite(first) || !Number.isFinite(last) || step <= 0 || last < first) return;
    const boundedLast = Math.min(last, first + maxPaperIterations - 1);
    for (let i = first; i <= boundedLast; i++) {
      callback(crispPaperPosition(origin + i * step), i * density);
      const next = i + 1;
      if (next === i) break;
    }
  };

  const lineColorHex = resolvePaperLineColor(paper);
  const lineRgb = (() => {
    const hex = lineColorHex.trim().replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(hex)) {
      return [
        Number.parseInt(hex[0] + hex[0], 16),
        Number.parseInt(hex[1] + hex[1], 16),
        Number.parseInt(hex[2] + hex[2], 16),
      ];
    }
    if (/^[0-9a-f]{6}$/i.test(hex)) {
      const n = Number.parseInt(hex, 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    return [131, 143, 170]; // fallback
  })();

  const baseAlpha = Math.max(0.08, Math.min(1, paper.opacity));
  const line = (x1: number, y1: number, x2: number, y2: number) => {
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  };

  ctx.lineWidth = 1;

  // Pattern: dot
  if (paper.pattern === 'dot') {
    const fillStyle = `rgba(${lineRgb.join(',')},${baseAlpha})`;
    drawDotGrid(ctx, width, height, x, y, step, paperDotSize(dpr), fillStyle, each);
    return;
  }

  // Pattern: ruled (pure horizontal lines, NO vertical red line!)
  if (paper.pattern === 'ruled') {
    ctx.beginPath();
    each(y, height, (py) => line(0, py, width, py));
    ctx.strokeStyle = `rgba(${lineRgb.join(',')},${baseAlpha})`;
    ctx.stroke();
    return;
  }

  // Pattern: dot-ruled (Kokuyo signature: horizontal lines + micro-dots on each line)
  if (paper.pattern === 'dot-ruled') {
    ctx.beginPath();
    each(y, height, (py) => line(0, py, width, py));
    ctx.strokeStyle = `rgba(${lineRgb.join(',')},${baseAlpha})`;
    ctx.stroke();
    // Refined dots on each horizontal line
    const dotSize = Math.max(1, Math.round(1.15 * dpr));
    const fillStyle = `rgba(${lineRgb.join(',')},${Math.min(1, baseAlpha * 1.25)})`;
    drawDotGrid(ctx, width, height, x, y, step, dotSize, fillStyle, each);
    return;
  }

  // Pattern: grid (uniform square grid)
  if (paper.pattern === 'grid') {
    ctx.beginPath();
    each(y, height, (py) => line(0, py, width, py));
    each(x, width, (px) => line(px, 0, px, height));
    ctx.strokeStyle = `rgba(${lineRgb.join(',')},${baseAlpha})`;
    ctx.stroke();
    return;
  }

  // Pattern: engineering (5×5 coordinate graph paper)
  if (paper.pattern === 'engineering') {
    // Minor lines
    ctx.beginPath();
    each(y, height, (py, i) => { if (i % 5 !== 0) line(0, py, width, py); });
    each(x, width, (px, i) => { if (i % 5 !== 0) line(px, 0, px, height); });
    ctx.strokeStyle = `rgba(${lineRgb.join(',')},${baseAlpha * 0.65})`;
    ctx.stroke();
    // Major lines (every 5th)
    ctx.beginPath();
    each(y, height, (py, i) => { if (i % 5 === 0) line(0, py, width, py); });
    each(x, width, (px, i) => { if (i % 5 === 0) line(px, 0, px, height); });
    ctx.lineWidth = Math.max(1, Math.round(1.15 * dpr));
    ctx.strokeStyle = `rgba(${lineRgb.join(',')},${Math.min(1, baseAlpha * 1.35)})`;
    ctx.stroke();
    ctx.lineWidth = 1;
    return;
  }

  // Pattern: isometric (60°/120° triangular grid)
  if (paper.pattern === 'isometric') {
    ctx.beginPath();
    const slope = Math.sqrt(3);
    each(x, width, (px) => line(px, 0, px, height));
    const offset = (origin: number) => ((origin % step) + step) % step;
    const rise = width * slope;
    for (const direction of [-1, 1]) {
      const origin = offset(y - direction * x * slope);
      const first = origin - Math.ceil(rise / step) * step;
      const count = Math.min(maxPaperIterations, Math.max(0, Math.ceil((height + rise - first) / step) + 1));
      for (let n = 0; n < count; n++) {
        const i = first + n * step;
        if (!Number.isFinite(i)) break;
        line(0, crispPaperPosition(i), width, crispPaperPosition(i + direction * rise));
      }
    }
    ctx.strokeStyle = `rgba(${lineRgb.join(',')},${baseAlpha})`;
    ctx.stroke();
    return;
  }

  // Pattern: cornell (horizontal ruled lines + ONE left margin cue column)
  if (paper.pattern === 'cornell') {
    ctx.beginPath();
    each(y, height, (py) => line(0, py, width, py));
    ctx.strokeStyle = `rgba(${lineRgb.join(',')},${baseAlpha})`;
    ctx.stroke();
    // Subtle cue column margin line
    const margin = crispPaperPosition(x + 140 * camera.zoom * dpr);
    const cueAlpha = isDarkPaper(paper) ? baseAlpha * 0.78 : baseAlpha * 0.72;
    const cueColor = isDarkPaper(paper) ? lineRgb.join(',') : '196,108,112'; // subtle coral-rose on light paper
    ctx.beginPath();
    line(margin, 0, margin, height);
    ctx.strokeStyle = `rgba(${cueColor},${cueAlpha})`;
    ctx.stroke();
    return;
  }
}
