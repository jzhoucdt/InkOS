import RBush from 'rbush';
import { maximumStrokeRadius } from '../engine/pressure';
import type { StrokeSpatialIndex } from '../engine/spatialIndex';
import { getIncrementalStrokeChanges } from '../store/useInkStore';
import type { BBox, LayerId, Stroke } from '../types/ink';
import { prepareStrokeGeometry, prepareStrokeGeometryBatch } from '../workers/inkGeometryClient';
import type { PreparedStrokeGeometry } from '../workers/inkGeometryClient';
import { canRasterizeInWorker, getInkRasterWorkerStats, rasterizeInkTileIncrementally, releaseRasterStrokes } from '../workers/inkRasterClient';
import { boundsTouch, combineBounds, mergeDirtyRects } from './dirtyRects';
import type { Camera } from './geometry';
import { strokeBounds, strokeDisplayBounds } from './geometry';
import { StrokeSegmentCache } from './strokeSegmentCache';
import { drawStroke } from './strokeRenderer';
import { strokeFadeOpacity } from '../sync/workspaceSyncUiState';

const tileSize = 512;
const pixelBudget = 32_000_000;
const globalPixelBudget = 128_000_000;
const maxBitmapSize = 4096;
const maxBatch = 256;
const maxTilesPerPaint = 512;
// Give the rasterizer room to antialias paths crossing a tile boundary.
const bitmapGutter = 32;
const maxQueryPadding = 16;

function geometryZoomBucket(cameraZoom: number): number {
  if (cameraZoom >= .75) return 1;
  if (cameraZoom >= .5) return .5;
  if (cameraZoom >= .25) return .25;
  if (cameraZoom >= .125) return .125;
  return .0625;
}

function queryPaddingForScale(screenScale: number): number {
  const needed = Math.min(maxQueryPadding, 1 / screenScale);
  if (needed <= 1) return 1;
  if (needed <= 2) return 2;
  if (needed <= 4) return 4;
  if (needed <= 8) return 8;
  return maxQueryPadding;
}

function tileBitmapDimensions(scale: number, gutter: number): { width: number; height: number } {
  const size = Math.ceil(tileSize * scale) + 2 * gutter;
  return { width: size, height: size };
}

function tileWorldBounds(tile: Pick<Tile, 'x' | 'y'>, scale: number, gutter: number): BBox {
  const pad = gutter / scale;
  return { minX: tile.x - pad, minY: tile.y - pad, maxX: tile.x + tileSize + pad, maxY: tile.y + tileSize + pad };
}

interface Content {
  strokes: readonly Stroke[];
  index: StrokeSpatialIndex;
  order: ReadonlyMap<string, number>;
  layers: ReadonlySet<LayerId>;
  layerOrder?: ReadonlyMap<LayerId, number>;
  layerOpacity?: ReadonlyMap<LayerId, number>;
  strokeOpacity?: (stroke: Stroke) => number;
  resolveLayer?: (stroke: Stroke) => LayerId;
  hidden: ReadonlySet<string>;
  fade?: { ids: ReadonlySet<string>; startedAt: number; bounds: BBox[] };
  darkPaper: boolean;
  previewLegacyWithV2?: boolean;
}

function layerId(content: Content, stroke: Stroke): LayerId {
  return content.resolveLayer?.(stroke) ?? stroke.layerId;
}

function compareStrokes(content: Content, a: Stroke, b: Stroke): number {
  const rank = (stroke: Stroke) => content.layerOrder?.get(layerId(content, stroke)) ?? -1;
  const aOrder = content.order.get(a.id) ?? Infinity;
  const bOrder = content.order.get(b.id) ?? Infinity;
  return rank(a) - rank(b) || (aOrder === bOrder ? 0 : aOrder - bOrder);
}

function drawLayerStroke(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, content: Content,
  stroke: Stroke, geometry?: PreparedStrokeGeometry, cache = true, dimmed = false): boolean {
  const authorOpacity = content.strokeOpacity?.(stroke) ?? 1;
  let opacity = content.layerOpacity?.get(layerId(content, stroke));
  if (authorOpacity !== 1) opacity = (opacity ?? 1) * authorOpacity;
  if (content.fade?.ids.has(stroke.id)) {
    opacity = (opacity ?? 1) * strokeFadeOpacity(content.fade.startedAt, performance.now());
  }
  if (opacity !== undefined && opacity <= 0) return false;
  if (dimmed) drawStroke(ctx, stroke, content.darkPaper, cache, geometry, opacity ?? 1, true);
  else if (opacity === undefined) drawStroke(ctx, stroke, content.darkPaper, cache, geometry);
  else drawStroke(ctx, stroke, content.darkPaper, cache, geometry, opacity);
  return true;
}

interface Bitmap {
  canvas: HTMLCanvasElement | OffscreenCanvas | ImageBitmap;
  scale: number;
  gutter: number;
  zoom: number;
}

interface Tile {
  x: number;
  y: number;
  bounds: BBox;
  padding: number;
  strokes: Stroke[];
  glowRadius: number;
  bitmap?: Bitmap;
  rasterPending?: boolean;
  split?: { at: number; before?: Bitmap; after?: Bitmap; replayFrom: number };
}

interface ViewportInk {
  bounds: BBox;
  revision: number;
  index: RBush<BBox & { stroke: Stroke }>;
  scanned: number;
  hit: number;
}

interface TilePlacement {
  left: number;
  top: number;
  width: number;
  height: number;
  exactX: number;
  exactY: number;
  gutter: number;
}

interface VisibleTile {
  tile: Tile;
  placement: TilePlacement;
}

interface PaintedFrame {
  screenScale: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  zoom: number;
  rasterZoom: number;
  zoomSettled: boolean;
  visible: VisibleTile[];
  ink: ViewportInk;
  focused?: ReadonlySet<string>;
}

const maxRasterJobs = 4;

function emptyFrameStats() {
  return { indexScanned: 0, indexHit: 0, indexHitRate: 0, drawStrokeCalls: 0, repaintPixels: 0 };
}

interface LiveInk {
  stroke: Stroke;
  points: Stroke['points'];
  samples: number;
  snappedShape: Stroke['snappedShape'];
  rulerSnap: Stroke['rulerSnap'];
  final: boolean;
  bounds: BBox;
  geometry: PreparedStrokeGeometry;
}

interface MountedCacheEntry {
  invalidate: () => void;
  offscreen: boolean;
  lastUsedAt: number;
  lastUsedSeq: number;
}

let cacheAccessSeq = 0;
const mountedCaches = new Map<InkTileCache, MountedCacheEntry>();

function touchMountedCache(cache: InkTileCache): void {
  const entry = mountedCaches.get(cache);
  if (!entry) return;
  entry.lastUsedAt = performance.now();
  entry.lastUsedSeq = ++cacheAccessSeq;
}

export function setTileCacheVisibility(cache: InkTileCache, offscreen: boolean): void {
  const entry = mountedCaches.get(cache);
  if (!entry) return;
  entry.offscreen = offscreen;
  if (!offscreen) {
    entry.lastUsedAt = performance.now();
    entry.lastUsedSeq = ++cacheAccessSeq;
  }
}

export function enforceGlobalPixelBudget(): void {
  let total = 0;
  for (const cache of mountedCaches.keys()) total += cache.stats().bytes / 4;
  if (total <= globalPixelBudget) return;
  const ordered = [...mountedCaches.entries()].sort(([, a], [, b]) =>
    Number(b.offscreen) - Number(a.offscreen) ||
    a.lastUsedAt - b.lastUsedAt ||
    a.lastUsedSeq - b.lastUsedSeq
  );
  for (const [cache] of ordered) {
    if (total <= globalPixelBudget) break;
    const before = cache.stats().bytes / 4;
    if (before <= 0) continue;
    cache.evictToPixelBudget(Math.max(0, Math.floor(before - (total - globalPixelBudget))));
    total -= before - cache.stats().bytes / 4;
  }
}

export function registerTileCache(cache: InkTileCache, invalidate: () => void, offscreen = false): () => void {
  mountedCaches.set(cache, {
    invalidate,
    offscreen,
    lastUsedAt: performance.now(),
    lastUsedSeq: ++cacheAccessSeq,
  });
  return () => { mountedCaches.delete(cache); cache.clear(); };
}

export function getTileCacheStats(): { entries: number; bytes: number } {
  let entries = 0, bytes = 0;
  for (const cache of mountedCaches.keys()) {
    const stats = cache.stats();
    entries += stats.entries;
    bytes += stats.bytes;
  }
  return { entries, bytes };
}

export function getCanvasRenderStats() {
  return [...mountedCaches.keys()].map((cache) => cache.renderStats());
}

export function clearTileCaches(): void {
  for (const [cache, { invalidate }] of mountedCaches) {
    cache.clear();
    invalidate();
  }
}

function tilePlacement(tile: Tile, scale: number, offsetX: number, offsetY: number): TilePlacement {
  const exactX = tile.x * scale + offsetX;
  const exactY = tile.y * scale + offsetY;
  // Integer edges assign device pixels to a single tile; source offsets in blit preserve exact subpixel alignment.
  const left = Math.round(exactX);
  const top = Math.round(exactY);
  return {
    left, top,
    width: Math.round((tile.x + tileSize) * scale + offsetX) - left,
    height: Math.round((tile.y + tileSize) * scale + offsetY) - top,
    exactX,
    exactY,
    gutter: Math.max(bitmapGutter, Math.ceil(tile.glowRadius * scale)),
  };
}

function rasterize(tile: Tile, placement: TilePlacement, scale: number, zoom: number, content: Content,
  geometry: (stroke: Stroke) => PreparedStrokeGeometry | undefined, previous: Bitmap['canvas'] | null | undefined = tile.bitmap?.canvas,
  onDraw = () => {},
  start = 0, end = tile.strokes.length): Bitmap | undefined {
  const { gutter } = placement;
  let canvas = previous && 'getContext' in previous ? previous : undefined;
  const { width: bitmapWidth, height: bitmapHeight } = tileBitmapDimensions(scale, gutter);
  if (canvas?.width !== bitmapWidth || canvas.height !== bitmapHeight) {
    canvas = undefined;
  }
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;
  try {
    canvas ??= typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(bitmapWidth, bitmapHeight) : undefined;
    ctx = canvas?.getContext('2d');
  } catch { /* 2D 不可用时尝试 DOM 画布。 */ }
  if (!ctx) {
    canvas = document.createElement('canvas');
    canvas.width = bitmapWidth;
    canvas.height = bitmapHeight;
    ctx = canvas.getContext('2d');
  }
  if (!ctx || !canvas) return;
  if (canvas === previous) {
    ctx.resetTransform();
    ctx.clearRect(0, 0, bitmapWidth, bitmapHeight);
  }
  ctx.setTransform(scale, 0, 0, scale, gutter - tile.x * scale, gutter - tile.y * scale);
  for (let i = start; i < end; i++) {
    const stroke = tile.strokes[i];
    if (drawLayerStroke(ctx, content, stroke, geometry(stroke))) onDraw();
  }
  return { canvas, scale, gutter, zoom };
}

function releaseCanvas(canvas: Bitmap['canvas'] | undefined): void {
  if (!canvas) return;
  if ('close' in canvas) { canvas.close(); return; }
  canvas.width = 0;
  canvas.height = 0;
}

function releaseTile(tile: Tile): void {
  releaseSplit(tile);
  releaseCanvas(tile.bitmap?.canvas);
  tile.bitmap = undefined;
}

function releaseSplit(tile: Tile): void {
  releaseCanvas(tile.split?.before?.canvas);
  if (tile.split?.after !== tile.bitmap) releaseCanvas(tile.split?.after?.canvas);
  tile.split = undefined;
}

function tilePixelCount(tile: Tile): number {
  const pixels = (bitmap: Bitmap | undefined) => bitmap ? bitmap.canvas.width * bitmap.canvas.height : 0;
  return pixels(tile.bitmap) + pixels(tile.split?.before) + (tile.split?.after === tile.bitmap ? 0 : pixels(tile.split?.after));
}

function matchesPlacement(bitmap: Bitmap | undefined, placement: TilePlacement, scale: number, zoom: number): boolean {
  if (!bitmap || bitmap.scale !== scale || bitmap.zoom !== zoom || bitmap.gutter !== placement.gutter) return false;
  const { width, height } = tileBitmapDimensions(scale, placement.gutter);
  return bitmap.canvas.width === width && bitmap.canvas.height === height;
}

function canBlitScaled(bitmap: Bitmap | undefined, placement: TilePlacement, screenScale: number): bitmap is Bitmap {
  if (!bitmap || bitmap.scale <= 0 || screenScale <= 0) return false;
  const ratio = bitmap.scale / screenScale;
  const sx = bitmap.gutter + (placement.left - placement.exactX) * ratio;
  const sy = bitmap.gutter + (placement.top - placement.exactY) * ratio;
  const sw = placement.width * ratio;
  const sh = placement.height * ratio;
  return sx >= 0 && sy >= 0 && sx + sw <= bitmap.canvas.width && sy + sh <= bitmap.canvas.height;
}

function intersect(a: BBox, b: BBox): BBox | undefined {
  const minX = Math.max(a.minX, b.minX), maxX = Math.min(a.maxX, b.maxX);
  const minY = Math.max(a.minY, b.minY), maxY = Math.min(a.maxY, b.maxY);
  return maxX > minX && maxY > minY ? { minX, maxX, minY, maxY } : undefined;
}

function sameVisualStroke(before: Stroke, after: Stroke): boolean {
  return before.id === after.id && before.layerId === after.layerId && before.points === after.points &&
    before.brush === after.brush && before.bbox === after.bbox && before.snappedShape === after.snappedShape &&
    before.rulerSnap === after.rulerSnap && before.shape === after.shape && before.engineVersion === after.engineVersion;
}

function reorderedStrokes(previous: readonly Stroke[], current: readonly Stroke[]): Stroke[] {
  const previousPosition = new Map(previous.map(({ id }, index) => [id, index]));
  const common = current.flatMap((stroke) => {
    const index = previousPosition.get(stroke.id);
    return index === undefined ? [] : [{ stroke, index }];
  });
  const tails: number[] = [];
  const tailIndices: number[] = [];
  const previousIndices = new Array<number>(common.length);
  for (let i = 0; i < common.length; i++) {
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (tails[middle] < common[i].index) low = middle + 1;
      else high = middle;
    }
    tails[low] = common[i].index;
    previousIndices[i] = low ? tailIndices[low - 1] : -1;
    tailIndices[low] = i;
  }
  const stable = new Set<number>();
  let cursor = tailIndices.at(-1) ?? -1;
  while (cursor >= 0) {
    stable.add(cursor);
    cursor = previousIndices[cursor];
  }
  return common.flatMap(({ stroke }, index) => stable.has(index) ? [] : [stroke]);
}

function isPureTailDelta(
  previous: readonly Stroke[],
  current: readonly Stroke[],
  changes: { removed: readonly Stroke[]; inserted: readonly Stroke[] },
): boolean {
  const { removed, inserted } = changes;
  if (!removed.length && inserted.length > 0 && previous.length + inserted.length === current.length) {
    for (let i = 0; i < inserted.length; i++) {
      if (current[previous.length + i] !== inserted[i]) return false;
    }
    return true;
  }
  if (!inserted.length && removed.length > 0 && previous.length - removed.length === current.length) {
    for (let i = 0; i < removed.length; i++) {
      if (previous[current.length + i] !== removed[i]) return false;
    }
    return true;
  }
  return false;
}

type InkFootprint = Pick<LiveInk, 'stroke' | 'geometry' | 'bounds' | 'snappedShape' | 'rulerSnap'>;

export function overlayDamage(before: InkFootprint, after: InkFootprint): BBox | undefined {
  const { brush } = after.stroke;
  if (brush.kind === 'pencil' || before.snappedShape || after.snappedShape || after.stroke.shape) {
    return combineBounds(before.bounds, after.bounds);
  }
  const a = before.geometry.outline, b = after.geometry.outline;
  if (a?.length && b?.length) {
    const equal = (p: number[], q: number[]) => p[0] === q[0] && p[1] === q[1];
    const shared = Math.min(a.length, b.length);
    let prefix = 0, suffix = 0;
    while (prefix < shared && equal(a[prefix], b[prefix])) prefix++;
    if (prefix === a.length && prefix === b.length) return;
    while (suffix < shared - prefix && equal(a[a.length - 1 - suffix], b[b.length - 1 - suffix])) suffix++;
    const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    // Include the neighboring control points for the midpoint quadratic joins at both ends.
    for (const points of [a, b]) for (let i = prefix - 1; i <= points.length - suffix; i++) {
      const [x, y] = points[(i + points.length) % points.length];
      bounds.minX = Math.min(bounds.minX, x);
      bounds.minY = Math.min(bounds.minY, y);
      bounds.maxX = Math.max(bounds.maxX, x);
      bounds.maxY = Math.max(bounds.maxY, y);
    }
    return bounds;
  }
  const oldLine = before.geometry.centerline, line = after.geometry.centerline;
  if (oldLine?.length && line?.length && !before.rulerSnap && !after.rulerSnap) {
    let prefix = 0;
    while (prefix < Math.min(oldLine.length, line.length) && oldLine[prefix].x === line[prefix].x &&
      oldLine[prefix].y === line[prefix].y) prefix++;
    if (prefix === oldLine.length && prefix === line.length) return;
    const start = Math.max(0, prefix - 2);
    return combineBounds(strokeBounds({ ...after.stroke, points: oldLine.slice(start) }),
      strokeBounds({ ...after.stroke, points: line.slice(start) }));
  }
  return combineBounds(before.bounds, after.bounds);
}

export function pixelBounds(frame: Pick<PaintedFrame, 'screenScale' | 'offsetX' | 'offsetY'>, box: BBox): BBox {
  const { screenScale: scale, offsetX, offsetY } = frame;
  return {
    minX: Math.floor(box.minX * scale + offsetX) - 2, minY: Math.floor(box.minY * scale + offsetY) - 2,
    maxX: Math.ceil(box.maxX * scale + offsetX) + 2, maxY: Math.ceil(box.maxY * scale + offsetY) + 2,
  };
}

function placementBounds({ left, top, width, height }: TilePlacement): BBox {
  return { minX: left, minY: top, maxX: left + width, maxY: top + height };
}

function worldBounds(frame: Pick<PaintedFrame, 'screenScale' | 'offsetX' | 'offsetY'>, region: BBox, pad = 2): BBox {
  const { screenScale, offsetX, offsetY } = frame;
  return { minX: (region.minX - offsetX - pad) / screenScale, minY: (region.minY - offsetY - pad) / screenScale,
    maxX: (region.maxX - offsetX + pad) / screenScale, maxY: (region.maxY - offsetY + pad) / screenScale };
}

function isSubsequence(subset: readonly Stroke[], superset: readonly Stroke[]): boolean {
  if (subset.length > superset.length) return false;
  let j = 0;
  for (let i = 0; i < subset.length; i++) {
    const target = subset[i];
    while (j < superset.length && superset[j] !== target) j++;
    if (j === superset.length) return false;
    j++;
  }
  return true;
}

function sameBounds(a: BBox, b: BBox): boolean {
  return a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY;
}

function sameLayerSet(a: ReadonlySet<LayerId>, b: ReadonlySet<LayerId>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function sameBandLayerOpacity(
  before: ReadonlyMap<LayerId, number> | undefined,
  after: ReadonlyMap<LayerId, number> | undefined,
  layers: ReadonlySet<LayerId>,
): boolean {
  if (before === after) return true;
  for (const id of layers) {
    if ((before?.get(id) ?? 1) !== (after?.get(id) ?? 1)) return false;
  }
  return true;
}

function contentShown(content: Content, stroke: Stroke): boolean {
  const layer = layerId(content, stroke);
  return content.layers.has(layer) && (content.layerOpacity?.get(layer) ?? 1) > 0 && !content.hidden.has(stroke.id);
}

function viewportInk(content: Content, bounds: BBox, revision: number, old?: ViewportInk): ViewportInk {
  if (old?.revision === revision && sameBounds(old.bounds, bounds)) return old;
  const candidates = content.index.queryViewport(bounds);
  const visible = candidates.filter((stroke) => contentShown(content, stroke) &&
    boundsTouch(strokeDisplayBounds(stroke, content.previewLegacyWithV2 ?? false), bounds));
  // 瓦片和局部重放共用这一份视口候选，边缘瓦片也不会准备离屏笔迹。
  const index = new RBush<BBox & { stroke: Stroke }>().load(visible.map((stroke) => ({
    ...strokeDisplayBounds(stroke, content.previewLegacyWithV2 ?? false), stroke,
  })));
  return { bounds, index, revision, scanned: candidates.length, hit: visible.length };
}

function blit(ctx: CanvasRenderingContext2D, bitmap: Bitmap, placement: TilePlacement, screenScale: number,
  region = placementBounds(placement)): void {
  const { minX: x, minY: y, maxX, maxY } = region;
  const width = maxX - x, height = maxY - y;
  const ratio = bitmap.scale === screenScale ? 1 : bitmap.scale / screenScale;
  const sx = bitmap.gutter + (x - placement.exactX) * ratio;
  const sy = bitmap.gutter + (y - placement.exactY) * ratio;
  const sw = width * ratio;
  const sh = height * ratio;
  ctx.drawImage(bitmap.canvas, sx, sy, sw, sh, x, y, width, height);
}

function exposedRegions(viewport: BBox, covered: BBox): BBox[] {
  return [
    { ...viewport, maxY: covered.minY },
    { ...viewport, minY: covered.maxY },
    { ...covered, minX: viewport.minX, maxX: covered.minX },
    { ...covered, minX: covered.maxX, maxX: viewport.maxX },
  ].filter((box) => box.maxX > box.minX && box.maxY > box.minY);
}

/** The static ink layer is tiled independently from paper, objects and live ink. */
export class InkTileCache {
  private readonly tiles = new Map<string, Tile>();
  private readonly segments = new StrokeSegmentCache();
  private content?: Content;
  private orderedStrokes: readonly Stroke[] = [];
  private readonly geometryByZoom = new Map<number, WeakMap<Stroke, PreparedStrokeGeometry>>();
  private geometry = new WeakMap<Stroke, PreparedStrokeGeometry>();
  private geometryZoom = -1;
  private queryPadding = 0;
  private pending = false;
  private rasterJobs = 0;
  private contentRevision = 0;
  private contentDirty?: BBox[];
  private frame?: PaintedFrame;
  private live: LiveInk[] = [];
  private frameStats = emptyFrameStats();
  private readonly countDraw = () => { this.frameStats.drawStrokeCalls++; };

  renderStats() {
    return { ...this.frameStats, segments: this.segments.stats(), raster: getInkRasterWorkerStats() };
  }

  invalidateSurface(): void {
    this.frame = undefined;
    this.live = [];
    this.contentDirty = undefined;
    this.frameStats = emptyFrameStats();
  }

  stats(): { entries: number; bytes: number } {
    let bytes = 0;
    for (const tile of this.tiles.values()) bytes += 4 * tilePixelCount(tile);
    return { entries: this.tiles.size, bytes };
  }

  clear(): void {
    releaseRasterStrokes(this.orderedStrokes);
    for (const tile of this.tiles.values()) releaseTile(tile);
    this.tiles.clear();
    this.geometryByZoom.clear();
    this.geometry = new WeakMap();
    this.geometryZoom = -1;
    this.queryPadding = 0;
    this.segments.clear();
    this.invalidateSurface();
  }

  setContent(content: Content, strokeChanges?: { removed: readonly Stroke[]; inserted: readonly Stroke[] }): BBox[] {
    const before = this.content;
    this.content = content;
    const changes = strokeChanges ?? (before && getIncrementalStrokeChanges(before.strokes, content.strokes));
    if (changes?.removed.length) releaseRasterStrokes(changes.removed);
    if (!before || before.darkPaper !== content.darkPaper || before.previewLegacyWithV2 !== content.previewLegacyWithV2 ||
      before.layerOrder !== content.layerOrder ||
      !sameLayerSet(before.layers, content.layers) ||
      !sameBandLayerOpacity(before.layerOpacity, content.layerOpacity, content.layers) ||
      before.strokeOpacity !== content.strokeOpacity || before.resolveLayer !== content.resolveLayer) {
      for (const tile of this.tiles.values()) releaseTile(tile);
      this.tiles.clear();
      if (before && before.previewLegacyWithV2 !== content.previewLegacyWithV2) {
        this.geometryByZoom.clear();
        this.geometry = new WeakMap();
        this.geometryZoom = -1;
      }
      this.contentRevision++;
      this.contentDirty = undefined;
      this.orderedStrokes = content.strokes;
      return [];
    }
    const changed: BBox[] = [];
    if (before.fade && before.fade !== content.fade) changed.push(...before.fade.bounds);
    if (before.hidden === content.hidden) {
      const { inserted, removed } = changes!;
      if (inserted.length || removed.length) this.contentRevision++;
      for (const stroke of inserted) if (contentShown(content, stroke)) changed.push(stroke.bbox);
      for (const stroke of removed) if (contentShown(before, stroke)) changed.push(stroke.bbox);
    } else {
      this.contentRevision++;
      const afterById = new Map(content.strokes.map((stroke) => [stroke.id, stroke]));
      for (const previous of before.strokes) {
        const next = afterById.get(previous.id);
        const wasShown = contentShown(before, previous);
        const isShown = next !== undefined && contentShown(content, next);
        const visualChanged = next !== undefined && !sameVisualStroke(previous, next);
        if (wasShown && (!isShown || visualChanged)) changed.push(previous.bbox);
        if (next && isShown && (!wasShown || visualChanged)) changed.push(next.bbox);
        afterById.delete(previous.id);
      }
      for (const stroke of afterById.values()) if (contentShown(content, stroke)) changed.push(stroke.bbox);
    }
    if (before.strokes !== content.strokes) {
      const trustedDelta = Boolean(strokeChanges || (changes && 'recorded' in changes && changes.recorded));
      if (!(trustedDelta && changes && isPureTailDelta(this.orderedStrokes, content.strokes, changes))) {
        const moved = reorderedStrokes(this.orderedStrokes, content.strokes);
        if (moved.length) {
          this.contentRevision++;
          for (const stroke of moved) changed.push(stroke.bbox);
        }
      }
      this.orderedStrokes = content.strokes;
    }
    for (const box of changed) this.contentDirty?.push(box);
    if (!changed.length || !this.tiles.size) return changed;
    const ranges = changed.map((box) => ({
      minX: Math.ceil((box.minX - this.queryPadding) / tileSize) - 1,
      minY: Math.ceil((box.minY - this.queryPadding) / tileSize) - 1,
      maxX: Math.floor((box.maxX + this.queryPadding) / tileSize),
      maxY: Math.floor((box.maxY + this.queryPadding) / tileSize),
    }));
    const count = ranges.reduce((total, { minX, minY, maxX, maxY }) =>
      total + (maxX - minX + 1) * (maxY - minY + 1), 0);
    if (count <= this.tiles.size && ranges.every((range) => Object.values(range).every(Number.isSafeInteger))) {
      for (const { minX, minY, maxX, maxY } of ranges) {
        for (let row = minY; row <= maxY; row++) {
          for (let col = minX; col <= maxX; col++) {
            const key = `${col}:${row}`;
            const tile = this.tiles.get(key);
            if (!tile) continue;
            releaseTile(tile);
            this.tiles.delete(key);
          }
        }
      }
      return changed;
    }
    const dirty = changed.length > 4 ? new RBush<BBox>().load(changed) : undefined;
    for (const [key, tile] of this.tiles) {
      const { bounds } = tile;
      const intersects = dirty ? dirty.collides(bounds) : changed.some((box) =>
        box.minX <= bounds.maxX && box.maxX >= bounds.minX && box.minY <= bounds.maxY && box.maxY >= bounds.minY);
      if (intersects) { releaseTile(tile); this.tiles.delete(key); }
    }
    return changed;
  }

  paint(ctx: CanvasRenderingContext2D, camera: Camera, dpr: number, rasterZoom: number, onReady: () => void,
    overlay: readonly Stroke[] = [], focusedStrokes?: ReadonlySet<string>, liveStroke?: Stroke, dirty?: readonly BBox[]): void {
    const content = this.content;
    this.frameStats = emptyFrameStats();
    ctx.resetTransform();
    const { width, height } = ctx.canvas;
    const oldFrame = this.frame;
    const oldLive = this.live;
    this.frame = undefined;
    this.live = [];
    if (!content || !width || !height) {
      ctx.clearRect(0, 0, width, height);
      return;
    }

    const zoom = geometryZoomBucket(camera.zoom);
    if (this.geometryZoom !== zoom) {
      this.geometryZoom = zoom;
      let bucket = this.geometryByZoom.get(zoom);
      if (!bucket) {
        bucket = new WeakMap();
        this.geometryByZoom.set(zoom, bucket);
      }
      this.geometry = bucket;
    }
    const screenScale = camera.zoom * dpr;
    const offsetX = camera.x * dpr, offsetY = camera.y * dpr;
    const damage = this.contentDirty;
    this.contentDirty = [];
    const partial = damage && oldFrame && oldFrame.screenScale === screenScale && oldFrame.offsetX === offsetX &&
      oldFrame.offsetY === offsetY && oldFrame.width === width && oldFrame.height === height && oldFrame.focused === focusedStrokes;
    const tilePixels = screenScale * tileSize;
    if (!Number.isFinite(tilePixels) || tilePixels <= 0) {
      ctx.clearRect(0, 0, width, height);
      return;
    }
    const startX = Math.floor(-offsetX / tilePixels);
    const startY = Math.floor(-offsetY / tilePixels);
    const endX = Math.ceil((ctx.canvas.width - offsetX) / tilePixels);
    const endY = Math.ceil((ctx.canvas.height - offsetY) / tilePixels);
    if (![startX, startY, endX, endY].every(Number.isFinite)) {
      ctx.clearRect(0, 0, width, height);
      return;
    }
    // Include strokes that cover a device pixel whose tile edge rounds beyond its world bounds.
    const padding = queryPaddingForScale(screenScale);
    if (padding > this.queryPadding) this.queryPadding = padding;
    const maxVisible = (Math.ceil(ctx.canvas.width / tilePixels) + 1) * (Math.ceil(ctx.canvas.height / tilePixels) + 1);
    const maxTilePixels = Math.ceil(tilePixels) + 2 * bitmapGutter;
    const zoomSettled = camera.zoom === rasterZoom;
    // Transient alpha stays out of worker and bitmap caches.
    let canRasterize = !content.fade && zoomSettled && maxTilePixels <= maxBitmapSize &&
      maxTilePixels ** 2 * maxVisible <= pixelBudget;

    const viewport = { minX: 0, minY: 0, maxX: width, maxY: height };
    const bounds = worldBounds({ screenScale, offsetX, offsetY }, viewport);
    const ink = viewportInk(content, bounds, this.contentRevision, oldFrame?.ink);
    this.recordIndex(ink);
    const viewportChanged = !oldFrame || !sameBounds(oldFrame.ink.bounds, bounds);
    const visible: VisibleTile[] = [];
    let visibleBitmapPixels = 0;
    let visitedTiles = 0;
    outer: for (let row = startY; row < endY; row++) {
      for (let col = startX; col < endX; col++) {
        if (visitedTiles++ >= maxTilesPerPaint) break outer;
        const key = `${col}:${row}`;
        const x = col * tileSize, y = row * tileSize;
        let tile = this.tiles.get(key);
        if (!tile || viewportChanged || tile.padding !== padding) {
          const tileBounds = { minX: x - padding, minY: y - padding,
            maxX: x + tileSize + padding, maxY: y + tileSize + padding };
          const strokes = ink.index.search(tileBounds).map(({ stroke }) => stroke)
            .sort((a, b) => compareStrokes(content, a, b));
          if (!tile || !isSubsequence(strokes, tile.strokes)) {
            if (tile) releaseTile(tile);
            const glowRadius = strokes.reduce((radius, { brush }) =>
              brush.kind === 'neon' ? Math.max(radius, maximumStrokeRadius(brush)) : radius, 0);
            tile = { x, y, bounds: tileBounds, padding, strokes, glowRadius };
          } else {
            tile.bounds = tileBounds;
            tile.padding = padding;
          }
        }
        this.tiles.delete(key);
        this.tiles.set(key, tile);
        if (!tile.strokes.length) continue;
        const placement = tilePlacement(tile, screenScale, offsetX, offsetY);
        if (!placement.width || !placement.height) continue;
        visible.push({ tile, placement });
        const { width: bitmapWidth, height: bitmapHeight } = tileBitmapDimensions(screenScale, placement.gutter);
        visibleBitmapPixels += bitmapWidth * bitmapHeight;
        canRasterize &&= Math.max(bitmapWidth, bitmapHeight) <= maxBitmapSize;
        const nextCol = col + 1;
        if (nextCol === col) break outer;
      }
      const nextRow = row + 1;
      if (nextRow === row) break;
    }
    canRasterize &&= visibleBitmapPixels <= pixelBudget;
    const frame = { screenScale, offsetX, offsetY, width, height, zoom, rasterZoom, zoomSettled, visible, ink, focused: focusedStrokes };
    this.frame = frame;
    this.live = this.prepareOverlay(frame, overlay, liveStroke, oldFrame?.zoom === zoom ? oldLive : []);
    const zoomSettledNow = partial && zoomSettled && oldFrame.rasterZoom !== rasterZoom;
    const scrolled = damage?.length === 0 && oldFrame?.ink.revision === ink.revision && !oldLive.length &&
      !this.live.length && !focusedStrokes ? this.scrollFrame(ctx, oldFrame, frame, viewport) : undefined;
    const regions = partial && !zoomSettledNow ? this.regions(frame, [...(dirty ?? []), ...damage, ...this.overlayChanges(oldLive, this.live)]) :
      scrolled ?? [viewport];
    const needsBitmap = ({ tile, placement }: VisibleTile) => !matchesPlacement(tile.bitmap, placement, screenScale, zoom);
    const useWorker = canRasterize && !focusedStrokes && visible.some(needsBitmap) && canRasterizeInWorker();
    const rasterTiles = partial && !zoomSettledNow && !useWorker ? visible.filter(({ placement }) =>
      regions.some((region) => intersect(placementBounds(placement), region))) : visible;
    const missing = new Set<Stroke>();
    if (!useWorker && zoomSettled && (canRasterize || zoom !== 1)) {
      for (const { tile, placement } of rasterTiles) {
        if (!matchesPlacement(tile.bitmap, placement, screenScale, zoom)) {
          for (const stroke of tile.strokes) {
            if (!this.segments.supports(stroke, zoom) && !this.geometry.has(stroke)) missing.add(stroke);
          }
        }
      }
    }

    if (missing.size) {
      const batch = [...missing];
      if (batch.length <= 24 && batch.reduce((total, stroke) => total + stroke.points.length, 0) <= 1800) {
        for (const stroke of batch) this.geometry.set(stroke, prepareStrokeGeometry(stroke, zoom, {
          previewLegacyWithV2: content.previewLegacyWithV2,
        }));
      } else if (!this.pending) {
        const request = batch.slice(0, maxBatch);
        const geometry = this.geometry;
        this.pending = true;
        void prepareStrokeGeometryBatch(request, zoom, {
          previewLegacyWithV2: content.previewLegacyWithV2,
        }).then((results) => {
          request.forEach((stroke, i) => geometry.set(stroke, results[i]));
        }).finally(() => {
          this.pending = false;
          if (this.frame) {
            this.markPendingTilesDirty(this.frame);
            onReady();
          }
        });
      }
    }

    if (canRasterize && !focusedStrokes) for (const { tile, placement } of rasterTiles) {
      if (matchesPlacement(tile.bitmap, placement, screenScale, zoom)) continue;
      if (useWorker && canRasterizeInWorker()) {
        this.queueRaster(tile, placement, frame, onReady);
        continue;
      }
      if (!tile.strokes.every((stroke) => this.geometry.has(stroke) || this.segments.supports(stroke, zoom))) continue;
      const previous = tile.bitmap;
      releaseSplit(tile);
      tile.bitmap = rasterize(tile, placement, screenScale, zoom, content, this.tileGeometry(tile, frame, placement),
        previous?.canvas, this.countDraw);
      if (previous?.canvas !== tile.bitmap?.canvas) releaseCanvas(previous?.canvas);
    }
    for (const region of regions) this.paintRegion(ctx, frame, region, this.live);
    if (!this.live.length && oldLive.length) for (const tile of this.tiles.values()) releaseSplit(tile);
    this.evict(Math.max(64, Math.min(4096, (endX - startX) * (endY - startY) + 16)));
    touchMountedCache(this);
    enforceGlobalPixelBudget();
  }

  private recordIndex(ink: ViewportInk): void {
    this.frameStats.indexScanned = ink.scanned;
    this.frameStats.indexHit = ink.hit;
    this.frameStats.indexHitRate = ink.scanned ? ink.hit / ink.scanned : 0;
  }

  private tileGeometry(tile: Tile, frame: PaintedFrame, placement: TilePlacement): (stroke: Stroke) => PreparedStrokeGeometry | undefined {
    const bounds = tileWorldBounds(tile, frame.screenScale, placement.gutter);
    return (stroke) => this.segments.get(stroke, frame.zoom, bounds) ?? this.geometry.get(stroke);
  }

  private strokeGeometry(stroke: Stroke, zoom: number, bounds: BBox): PreparedStrokeGeometry | undefined {
    const segmented = this.segments.get(stroke, zoom, bounds);
    if (segmented) return segmented;
    const cached = this.geometry.get(stroke);
    if (cached) return cached;
    if (zoom === 1 && !this.content?.previewLegacyWithV2) return undefined;
    const prepared = prepareStrokeGeometry(stroke, zoom, { previewLegacyWithV2: this.content?.previewLegacyWithV2 });
    this.geometry.set(stroke, prepared);
    return prepared;
  }

  private markPendingTilesDirty(frame: PaintedFrame): void {
    for (const { tile, placement } of frame.visible) {
      if (!matchesPlacement(tile.bitmap, placement, frame.screenScale, frame.zoom)) this.contentDirty?.push(tile.bounds);
    }
  }

  private scrollFrame(ctx: CanvasRenderingContext2D, before: PaintedFrame, after: PaintedFrame, viewport: BBox): BBox[] | undefined {
    if (before.screenScale !== after.screenScale || before.width !== after.width || before.height !== after.height || before.focused ||
      !after.visible.some(({ tile, placement }) => matchesPlacement(tile.bitmap, placement, after.screenScale, after.zoom))) return;
    const dx = after.offsetX - before.offsetX, dy = after.offsetY - before.offsetY;
    if (!Number.isInteger(dx) || !Number.isInteger(dy) || (!dx && !dy)) return;
    const covered = intersect(viewport, { minX: dx, minY: dy, maxX: after.width + dx, maxY: after.height + dy });
    if (!covered) return;
    // 整像素平移保留交叠区域，只恢复露出的边缘。copy 避免半透明墨迹叠加到旧位置。
    const width = covered.maxX - covered.minX, height = covered.maxY - covered.minY;
    ctx.save();
    ctx.beginPath();
    ctx.rect(covered.minX, covered.minY, width, height);
    ctx.clip();
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(ctx.canvas, covered.minX - dx, covered.minY - dy, width, height,
      covered.minX, covered.minY, width, height);
    ctx.restore();
    return exposedRegions(viewport, covered);
  }

  private queueRaster(tile: Tile, placement: TilePlacement, frame: PaintedFrame, onReady: () => void): void {
    if (tile.rasterPending || this.rasterJobs >= maxRasterJobs) return;
    const { screenScale: scale, zoom } = frame;
    const { gutter } = placement;
    const { width, height } = tileBitmapDimensions(scale, gutter);
    const content = this.content!;
    const { layerOpacity } = content;
    const request = rasterizeInkTileIncrementally({
      tile: {
        width, height, scale,
        translateX: gutter - tile.x * scale, translateY: gutter - tile.y * scale,
        darkPaper: content.darkPaper, zoom, bounds: tileWorldBounds(tile, scale, gutter),
        previewLegacyWithV2: content.previewLegacyWithV2,
        opacities: tile.strokes.map((stroke) => (layerOpacity?.get(layerId(content, stroke)) ?? 1) * (content.strokeOpacity?.(stroke) ?? 1)),
      },
      strokes: tile.strokes,
    });
    if (!request) return;
    tile.rasterPending = true;
    this.rasterJobs++;
    void request.then((canvas) => {
      this.rasterJobs--;
      tile.rasterPending = false;
      const current = this.frame;
      if (!current) { canvas?.close(); return; }
      const visible = current.visible.find((item) => item.tile === tile);
      const bitmap = canvas && { canvas, scale, gutter, zoom };
      if (bitmap && visible && matchesPlacement(bitmap, visible.placement, current.screenScale, current.zoom) &&
        this.tiles.get(`${tile.x / tileSize}:${tile.y / tileSize}`) === tile) {
        // 只接受仍属于当前内容和缩放尺度的位图，过时结果立即释放。
        releaseTile(tile);
        tile.bitmap = bitmap;
        this.contentDirty?.push(tile.bounds);
        touchMountedCache(this);
        enforceGlobalPixelBudget();
      } else {
        canvas?.close();
        if (!canvas) this.markPendingTilesDirty(current);
        else if (visible) this.contentDirty?.push(tile.bounds);
      }
      onReady();
    });
  }

  /** Restore the affected pixels from the last static frame, then composite the live ink in layer order. */
  paintOverlay(ctx: CanvasRenderingContext2D, strokes: readonly Stroke[], liveStroke?: Stroke): void {
    const frame = this.frame;
    if (!frame || frame.width !== ctx.canvas.width || frame.height !== ctx.canvas.height) return;
    touchMountedCache(this);
    this.frameStats = emptyFrameStats();
    this.recordIndex(frame.ink);
    const before = this.live;
    const after = this.prepareOverlay(frame, strokes, liveStroke, before);
    this.live = after;
    for (const region of this.regions(frame, this.overlayChanges(before, after))) this.paintRegion(ctx, frame, region, after);
    if (!after.length && before.length) for (const tile of this.tiles.values()) releaseSplit(tile);
  }

  private overlayChanges(before: readonly LiveInk[], after: readonly LiveInk[]): BBox[] {
    const changed = before.filter((ink) => !after.some(({ stroke }) => ink.stroke === stroke)).map(({ bounds }) => bounds);
    for (const ink of after) {
      const previous = before.find(({ stroke }) => stroke === ink.stroke);
      if (previous === ink) continue;
      const bounds = previous ? overlayDamage(previous, ink) : ink.bounds;
      if (bounds) changed.push(bounds);
    }
    return changed;
  }

  private regions(frame: PaintedFrame, bounds: readonly BBox[]): BBox[] {
    const viewport = { minX: 0, minY: 0, maxX: frame.width, maxY: frame.height };
    const areas = bounds.flatMap((box) => intersect(pixelBounds(frame, box), viewport) ?? []);
    // 批量导入或删除时限制裁剪次数，小范围交互保留独立脏矩形。
    if (areas.length > 128) return [areas.reduce(combineBounds)];
    return mergeDirtyRects(areas);
  }

  private prepareOverlay(frame: PaintedFrame, strokes: readonly Stroke[], liveStroke: Stroke | undefined,
    previous: readonly LiveInk[]): LiveInk[] {
    const content = this.content!;
    return strokes.filter((stroke) => contentShown(content, stroke)).flatMap((stroke) => {
      const { points, snappedShape, rulerSnap } = stroke;
      const final = stroke !== liveStroke;
      const before = previous.find((ink) => ink.stroke === stroke);
      if (before?.points === points && before.samples === points.length && before.snappedShape === snappedShape &&
        before.rulerSnap === rulerSnap && before.final === final) return boundsTouch(before.bounds, frame.ink.bounds) ? [before] : [];
      const appending = before && before.points === points && before.samples < points.length && !rulerSnap &&
        !before.rulerSnap && !snappedShape && !before.snappedShape && !stroke.shape;
      const bounds = appending ? combineBounds(before.bounds, strokeBounds({ ...stroke, points: points.slice(before.samples) })) :
        strokeBounds(stroke);
      if (!boundsTouch(bounds, frame.ink.bounds)) return [];
      return [{ stroke, points, samples: points.length, snappedShape, rulerSnap, final, bounds,
        geometry: prepareStrokeGeometry(stroke, frame.zoom, {
          isFinal: final, previewLegacyWithV2: content.previewLegacyWithV2,
        }, appending ? before.geometry : undefined) }];
    }).sort((a, b) => compareStrokes(content, a.stroke, b.stroke));
  }

  private paintRegion(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox, live: readonly LiveInk[]): void {
    const { screenScale, zoom, rasterZoom, zoomSettled, focused } = frame;
    const content = this.content!;
    const active = live.filter(({ bounds }) => intersect(pixelBounds(frame, bounds), region));
    const visible = frame.visible.filter(({ placement }) => intersect(placementBounds(placement), region));
    ctx.resetTransform();
    const width = region.maxX - region.minX, height = region.maxY - region.minY;
    ctx.clearRect(region.minX, region.minY, width, height);
    this.frameStats.repaintPixels += width * height;
    const top = active[0]?.stroke;
    if (!focused && !content.fade) {
      const aboveAllStatic = !top || visible.every(({ tile }) => compareStrokes(content, tile.strokes.at(-1)!, top) <= 0);
      if (aboveAllStatic) {
        const matched: { bitmap: Bitmap; placement: TilePlacement; covered: BBox }[] = [];
        const missing: { tile: Tile; covered: BBox }[] = [];
        for (const { tile, placement } of visible) {
          const covered = intersect(placementBounds(placement), region)!;
          if (matchesPlacement(tile.bitmap, placement, screenScale, zoom)) {
            matched.push({ bitmap: tile.bitmap!, placement, covered });
          } else if (rasterZoom > 0 && (!zoomSettled || Boolean(tile.rasterPending) || this.pending) &&
            canBlitScaled(tile.bitmap, placement, screenScale)) {
            matched.push({ bitmap: tile.bitmap, placement, covered });
          } else {
            missing.push({ tile, covered });
          }
        }
        if (matched.length || !missing.length) {
          for (const { bitmap, placement, covered } of matched) blit(ctx, bitmap, placement, screenScale, covered);
          if (missing.length) {
            const strokes = missing.length === 1 ? missing[0].tile.strokes :
              [...new Set(missing.flatMap(({ tile }) => tile.strokes))].sort((a, b) => compareStrokes(content, a, b));
            const missingBounds = worldBounds(frame, missing.map(({ covered }) => covered).reduce(combineBounds));
            ctx.save();
            ctx.beginPath();
            for (const { covered } of missing) {
              ctx.rect(covered.minX, covered.minY, covered.maxX - covered.minX, covered.maxY - covered.minY);
            }
            ctx.clip();
            ctx.setTransform(screenScale, 0, 0, screenScale, frame.offsetX, frame.offsetY);
            for (const stroke of strokes) {
              if (drawLayerStroke(ctx, content, stroke, this.strokeGeometry(stroke, zoom, missingBounds))) this.countDraw();
            }
            ctx.restore();
            ctx.resetTransform();
          }
          if (top) this.drawLive(ctx, frame, region, active);
          return;
        }
      } else if (active.length === 1 &&
        visible.every(({ tile, placement }) => matchesPlacement(tile.bitmap, placement, screenScale, zoom)) &&
        this.paintSplit(ctx, frame, region, visible, active[0])) {
        return;
      }
    }

    // A clipped direct pass also handles selection dimming and tiles waiting for geometry.
    const bounds = worldBounds(frame, region);
    const committed = frame.ink.index.search(bounds).map(({ stroke }) => stroke).filter((stroke) => !focused?.has(stroke.id));
    const activeByStroke = new Map(active.map((ink) => [ink.stroke, ink]));
    // Selected ink is already on its own canvas. Live ink goes above the dimmed remainder.
    const compare = (a: Stroke, b: Stroke) => compareStrokes(content, a, b);
    const ordered = focused ? [...committed.sort(compare), ...activeByStroke.keys()] :
      [...committed, ...activeByStroke.keys()].sort(compare);
    const clipped = this.beginRegion(ctx, frame, region);
    for (const stroke of ordered) {
      const moving = activeByStroke.get(stroke);
      if (moving) {
        if (drawLayerStroke(ctx, content, stroke, moving.geometry, false)) this.countDraw();
      }
      else {
        const geometry = this.strokeGeometry(stroke, zoom, bounds);
        if (drawLayerStroke(ctx, content, stroke, geometry, true, Boolean(focused))) this.countDraw();
      }
    }
    if (clipped) ctx.restore();
    ctx.resetTransform();
  }

  private beginRegion(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox): boolean {
    const clipped = region.minX > 0 || region.minY > 0 || region.maxX < frame.width || region.maxY < frame.height;
    if (clipped) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(region.minX, region.minY, region.maxX - region.minX, region.maxY - region.minY);
      ctx.clip();
    }
    ctx.setTransform(frame.screenScale, 0, 0, frame.screenScale, frame.offsetX, frame.offsetY);
    return clipped;
  }

  private drawLive(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox, live: readonly LiveInk[]): void {
    const clipped = this.beginRegion(ctx, frame, region);
    for (const { stroke, geometry } of live) {
      if (drawLayerStroke(ctx, this.content!, stroke, geometry, false)) this.countDraw();
    }
    if (clipped) ctx.restore();
    ctx.resetTransform();
  }

  private paintSplit(ctx: CanvasRenderingContext2D, frame: PaintedFrame, region: BBox, visible: readonly VisibleTile[], live: LiveInk): boolean {
    const content = this.content!;
    const { screenScale, zoom } = frame;
    const placements: { placement: TilePlacement; region: BBox; tile: Tile; split: Tile['split'] }[] = [];
    for (const { placement, tile } of visible) {
      const covered = intersect(placementBounds(placement), region)!;
      if (!intersect(pixelBounds(frame, live.bounds), covered) || compareStrokes(content, tile.strokes.at(-1)!, live.stroke) <= 0) {
        placements.push({ tile, placement, region: covered, split: undefined });
        continue;
      }
      let left = 0, right = tile.strokes.length;
      while (left < right) {
        const middle = Math.floor((left + right) / 2);
        if (compareStrokes(content, tile.strokes[middle], live.stroke) <= 0) left = middle + 1;
        else right = middle;
      }
      if (tile.split?.at !== left) {
        releaseSplit(tile);
        let replayFrom = left;
        while (replayFrom < tile.strokes.length) {
          const stroke = tile.strokes[replayFrom];
          // Backdrop-dependent operations need the live ink beneath them at draw time.
          if (!stroke.shape && (stroke.brush.kind === 'highlighter' || stroke.brush.kind === 'neon')) break;
          replayFrom++;
        }
        const bitmap = tile.bitmap!.canvas;
        const reuse = left === 0 && replayFrom === tile.strokes.length;
        const extra = bitmap.width * bitmap.height * (Number(left > 0) + Number(replayFrom > left && !reuse));
        let otherPixels = 0;
        for (const cache of mountedCaches.keys()) if (cache !== this) otherPixels += cache.stats().bytes / 4;
        if (this.stats().bytes / 4 + extra > Math.min(pixelBudget, globalPixelBudget - otherPixels)) return false;
        const geometry = this.tileGeometry(tile, frame, placement);
        const before = left > 0 ? rasterize(tile, placement, screenScale, zoom, content, geometry, null, this.countDraw, 0, left) : undefined;
        const after = reuse ? tile.bitmap : replayFrom > left ?
          rasterize(tile, placement, screenScale, zoom, content, geometry, null, this.countDraw, left, replayFrom) : undefined;
        if ((left && !before) || (replayFrom > left && !after)) {
          releaseCanvas(before?.canvas);
          if (!reuse) releaseCanvas(after?.canvas);
          return false;
        }
        tile.split = { at: left, before, after, replayFrom };
      }
      placements.push({ tile, placement, region: covered, split: tile.split });
    }

    // The live path is drawn once across all tiles so the rasterizer sees its original outline.
    for (const { tile, placement, region: covered, split } of placements) {
      const bitmap = split ? split.before : tile.bitmap;
      if (bitmap) blit(ctx, bitmap, placement, screenScale, covered);
    }
    this.drawLive(ctx, frame, region, [live]);
    for (const { tile, placement, region: covered, split } of placements) {
      if (!split) continue;
      if (split.after) blit(ctx, split.after, placement, screenScale, covered);
      if (split.replayFrom === tile.strokes.length) continue;
      const clipped = this.beginRegion(ctx, frame, covered);
      const bounds = worldBounds(frame, covered);
      for (let i = split.replayFrom; i < tile.strokes.length; i++) {
        const stroke = tile.strokes[i];
        if (intersect(pixelBounds(frame, stroke.bbox), covered) &&
          drawLayerStroke(ctx, content, stroke, this.segments.get(stroke, zoom, bounds) ??
            this.geometry.get(stroke))) this.countDraw();
      }
      if (clipped) ctx.restore();
      ctx.resetTransform();
    }
    return true;
  }

  evictToPixelBudget(limit: number): void {
    let pixels = 0;
    for (const tile of this.tiles.values()) pixels += tilePixelCount(tile);
    for (const [key, tile] of this.tiles) {
      if (pixels <= limit) break;
      pixels -= tilePixelCount(tile);
      releaseTile(tile);
      this.tiles.delete(key);
    }
  }

  private evict(limit: number): void {
    let pixels = 0;
    for (const tile of this.tiles.values()) pixels += tilePixelCount(tile);
    for (const [key, tile] of this.tiles) {
      if (this.tiles.size <= limit && pixels <= pixelBudget) break;
      pixels -= tilePixelCount(tile);
      releaseTile(tile);
      this.tiles.delete(key);
    }
    let maxPadding = 0;
    for (const tile of this.tiles.values()) if (tile.padding > maxPadding) maxPadding = tile.padding;
    this.queryPadding = maxPadding;
  }
}
