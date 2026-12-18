import RBush from 'rbush';
import { localSmoothingRadius, maximumStrokeRadius, smoothPoints } from '../engine/pressure';
import { computePointsBBox } from '../engine/spatialIndex';
import type { BBox, Stroke, StrokePoint } from '../types/ink';
import type { PreparedCenterlinePart, PreparedStrokeGeometry } from '../workers/inkGeometry';

interface PreparedSegment {
  source: StrokePoint[];
  offset: number;
  count: number;
  smoothing: number;
  points: StrokePoint[];
}

interface Segment extends BBox {
  start: number;
  end: number;
  source: StrokePoint[];
  offset: number;
  count: number;
  prepared?: PreparedSegment;
}

interface Layout {
  smoothing: number;
  radius: number;
  segments: Segment[];
  index: RBush<Segment>;
  views: Map<string, PreparedStrokeGeometry>;
}

const defaultSegmentSize = 64;
const cachedViewsPerStroke = 8;

export class StrokeSegmentCache {
  // 已提交笔迹按不可变数据处理，笔迹编辑替换点数组和发生变化的点。
  private layouts = new WeakMap<StrokePoint[], Layout>();
  private anchors = new WeakSet<StrokePoint>();
  private preparedByAnchor = new WeakMap<StrokePoint, PreparedSegment>();
  private hits = 0;
  private recomputations = 0;

  constructor(private readonly segmentSize = defaultSegmentSize) {}

  supports(stroke: Stroke, zoom: number): boolean {
    const { brush } = stroke;
    const localCenterline = brush.kind === 'neon' || (brush.kind === 'engineering' &&
      brush.engineeringSubMode !== 'dashed' && brush.engineeringSubMode !== 'dotted');
    // 轮廓填充、虚线相位及全局平滑继续使用整笔几何，保留原有外观。
    return localCenterline && !stroke.shape && !stroke.snappedShape && stroke.points.length > this.segmentSize &&
      brush.smoothing >= 0 && brush.smoothing <= .75 && (brush.smoothing === 0 || zoom >= .75);
  }

  get(stroke: Stroke, zoom: number, bounds?: BBox): PreparedStrokeGeometry | undefined {
    if (!this.supports(stroke, zoom)) return;
    const { points, brush } = stroke;
    const radius = maximumStrokeRadius(brush);
    let layout = this.layouts.get(points);
    if (!layout || layout.smoothing !== brush.smoothing || layout.radius !== radius) {
      layout = this.createLayout(points, brush.smoothing, radius);
      this.layouts.set(points, layout);
    }

    const segments = bounds ? layout.index.search(bounds).sort((a, b) => a.start - b.start) : layout.segments;
    // 同一组点可用于不同笔刷样式，带箭头的 Path2D 需单独缓存。
    const arrow = brush.kind === 'engineering' && brush.engineeringSubMode === 'arrow';
    const key = `${arrow ? 'arrow:' : ''}${segments.map(({ start }) => start).join(',')}`;
    let geometry = layout.views.get(key);
    if (geometry) {
      this.hits += segments.length;
      return geometry;
    }

    const parts: PreparedCenterlinePart[] = [];
    let previousEnd = -1;
    for (const segment of segments) {
      const { start, end } = segment;
      const prepared = this.prepare(segment, points[start], brush.smoothing);
      const startsPath = start <= 1;
      const endsPath = end === points.length;
      const part = previousEnd === start ? parts.at(-1) : undefined;
      if (part) {
        // 去掉前一段的右侧控制点和当前段的左侧控制点，拼回原始中心线。
        if (brush.smoothing > 0) part.points.pop();
        part.points.push(...prepared.points.slice(1));
        part.endsPath = endsPath;
      } else {
        parts.push({ points: prepared.points.slice(), startsPath, endsPath });
      }
      previousEnd = end;
    }
    geometry = { centerlineParts: parts };
    if (layout.views.size >= cachedViewsPerStroke) layout.views.delete(layout.views.keys().next().value!);
    layout.views.set(key, geometry);
    return geometry;
  }

  stats(): { hits: number; recomputations: number } {
    return { hits: this.hits, recomputations: this.recomputations };
  }

  clear(): void {
    this.layouts = new WeakMap();
    this.anchors = new WeakSet();
    this.preparedByAnchor = new WeakMap();
    this.hits = 0;
    this.recomputations = 0;
  }

  private createLayout(points: StrokePoint[], smoothing: number, radius: number): Layout {
    const halo = smoothing > 0 ? localSmoothingRadius(smoothing) : 0;
    const segments: Segment[] = [];
    for (let start = 0; start < points.length;) {
      const limit = Math.min(points.length, start + Math.max(2, this.segmentSize));
      let end = start + 1;
      // 擦除切分保留未修改的点对象，沿用原锚点以免分段整体移位。
      while (end < limit && !this.anchors.has(points[end])) end++;
      this.anchors.add(points[start]);
      const first = Math.max(0, start - 1);
      const last = Math.min(points.length, end + (smoothing > 0 ? 1 : 0));
      const sourceStart = Math.max(0, first - halo);
      const source = points.slice(sourceStart, last + halo);
      segments.push({ ...computePointsBBox(source, radius), start, end, source,
        offset: first - sourceStart, count: last - first });
      start = end;
    }
    return { smoothing, radius, segments, index: new RBush<Segment>().load(segments), views: new Map() };
  }

  private prepare(segment: Segment, anchor: StrokePoint, smoothing: number): PreparedSegment {
    const { source, offset, count } = segment;
    const cached = segment.prepared ?? this.preparedByAnchor.get(anchor);
    if (cached && cached.smoothing === smoothing && cached.offset === offset && cached.count === count &&
      cached.source.length === source.length && source.every((point, index) => cached.source[index] === point)) {
      this.hits++;
      segment.prepared = cached;
      return cached;
    }
    const prepared = { source, offset, count, smoothing,
      points: smoothPoints(source, smoothing, undefined, false).slice(offset, offset + count) };
    segment.prepared = prepared;
    this.preparedByAnchor.set(anchor, prepared);
    this.recomputations++;
    return prepared;
  }
}
