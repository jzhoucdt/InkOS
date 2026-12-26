import RBush, { type BBox } from 'rbush';
import type { V2BrushProfile, V2OutlineResult } from './types';

type Point = { x: number; y: number };
type NibSample = Point & { radius: number; isCornerPin?: boolean };
type Circle = NibSample & { keep: boolean };
type Rail = { start: Point; end: Point; normal: Point };
type Bitangents = { left: Rail; right: Rail; direction: Point };
type Segment = BBox & { start: Point; end: Point; index: number };

const epsilon = 1e-8;
const maxArcStep = Math.PI / 10;
const fullTurn = 2 * Math.PI;

function subtract(a: Point, b: Point): Point {
  return { x: a.x - b.x, y: a.y - b.y };
}

function cross(a: Point, b: Point): number {
  return a.x * b.y - a.y * b.x;
}

function dot(a: Point, b: Point): number {
  return a.x * b.x + a.y * b.y;
}

function at(start: Point, direction: Point, length: number): Point {
  return { x: start.x + direction.x * length, y: start.y + direction.y * length };
}

function nearby(a: Point, b: Point): boolean {
  return Math.abs(a.x - b.x) <= epsilon && Math.abs(a.y - b.y) <= epsilon;
}

function toT(point: Point, origin: Point, cosine: number, sine: number, aspect: number): Point {
  const relative = subtract(point, origin);
  return {
    x: cosine * relative.x + sine * relative.y,
    y: (-sine * relative.x + cosine * relative.y) / aspect,
  };
}

function fromT(point: Point, origin: Point, cosine: number, sine: number, aspect: number): Point {
  const scaledY = point.y * aspect;
  return {
    x: origin.x + cosine * point.x - sine * scaledY,
    y: origin.y + sine * point.x + cosine * scaledY,
  };
}

function circlePolygon(circle: Circle, count: number): Point[] {
  return Array.from({ length: count }, (_, index) => {
    const theta = -fullTurn * index / count;
    return at(circle, { x: Math.cos(theta), y: Math.sin(theta) }, circle.radius);
  });
}

const cullEpsilon = 1e-4;

function cullContainedCircles(circles: readonly Circle[]): Circle[] {
  const kept: Circle[] = [];
  for (const circle of circles) {
    let contained = false;
    let previous = kept.at(-1);
    while (previous) {
      const distance = Math.hypot(circle.x - previous.x, circle.y - previous.y);
      if (distance + circle.radius <= previous.radius + cullEpsilon) {
        contained = true;
        break;
      }
      if (distance + previous.radius > circle.radius + cullEpsilon) break;
      kept.pop();
      previous = kept.at(-1);
    }
    if (!contained) kept.push(circle);
  }
  return kept;
}

function externalBitangents(start: Circle, end: Circle): Bitangents | undefined {
  const delta = subtract(end, start);
  const distance = Math.hypot(delta.x, delta.y);
  const radiusDelta = start.radius - end.radius;
  if (distance <= Math.abs(radiusDelta) + epsilon) return;

  const direction = { x: delta.x / distance, y: delta.y / distance };
  const across = { x: -direction.y, y: direction.x };
  const alongNormal = radiusDelta / distance;
  const acrossNormal = Math.sqrt(1 - alongNormal * alongNormal);
  const rail = (side: number): Rail => {
    const normal = at({
      x: direction.x * alongNormal,
      y: direction.y * alongNormal,
    }, across, acrossNormal * side);
    return { start: at(start, normal, start.radius), end: at(end, normal, end.radius), normal };
  };
  return { left: rail(1), right: rail(-1), direction };
}

function normalSweep(start: Point, end: Point): number {
  return Math.atan2(cross(start, end), dot(start, end));
}

/** Append the interior vertices of an arc. Its callers own both tangent endpoints. */
function appendArc(points: Point[], circle: Circle, start: Point, sweep: number): void {
  const steps = Math.ceil(Math.abs(sweep) / maxArcStep);
  const angle = Math.atan2(start.y, start.x);
  for (let index = 1; index < steps; index++) {
    const theta = angle + sweep * index / steps;
    points.push(at(circle, { x: Math.cos(theta), y: Math.sin(theta) }, circle.radius));
  }
}

function appendCap(points: Point[], circle: Circle, start: Point, end: Point): void {
  const sweep = normalSweep(start, end);
  appendArc(points, circle, start, sweep < 0 ? sweep : sweep - fullTurn);
}

function innerJoin(circle: Circle, incoming: Rail, outgoing: Rail, reverse: boolean): Point | undefined {
  const start = reverse ? incoming.end : incoming.start;
  const next = reverse ? outgoing.end : outgoing.start;
  const before = subtract(reverse ? incoming.start : incoming.end, start);
  const after = subtract(reverse ? outgoing.start : outgoing.end, next);
  const determinant = cross(before, after);
  if (Math.abs(determinant) <= epsilon) return;

  const offset = subtract(next, start);
  const t = cross(offset, after) / determinant;
  const u = cross(offset, before) / determinant;
  if (t < 0 || t > 1 || u < 0 || u > 1) return;

  const point = at(start, before, t);
  if (Math.hypot(point.x - circle.x, point.y - circle.y) <= Math.max(circle.radius * 1.6, 2)) return point;
}

function intersectSegments(a0: Point, a1: Point, b0: Point, b1: Point): Point | undefined {
  const da = subtract(a1, a0);
  const db = subtract(b1, b0);
  const determinant = cross(da, db);
  if (Math.abs(determinant) <= epsilon) return;
  const offset = subtract(b0, a0);
  const t = cross(offset, db) / determinant;
  const u = cross(offset, da) / determinant;
  if (t < 0 || t > 1 || u < 0 || u > 1) return;
  return at(a0, da, t);
}

function appendRail(points: Point[], circles: readonly Circle[], rails: readonly Rail[], reverse: boolean): boolean {
  const railStartIndex = points.length;
  const last = rails.length - 1;
  const step = reverse ? -1 : 1;
  const end = reverse ? 0 : last;
  let index = reverse ? last : 0;
  points.push(reverse ? rails[index].end : rails[index].start);
  while (index !== end) {
    const incoming = rails[index];
    const outgoing = rails[index + step];
    const circle = circles[reverse ? index : index + 1];
    const sweep = normalSweep(incoming.normal, outgoing.normal);
    if (sweep > epsilon) {
      const incomingEnd = reverse ? incoming.start : incoming.end;
      const outStart = reverse ? outgoing.end : outgoing.start;
      const outEnd = reverse ? outgoing.start : outgoing.end;
      const maxMiterDist = Math.max(circle.radius * 1.6, 2);
      const activeStart = points[points.length - 1];
      const directHit = intersectSegments(activeStart, incomingEnd, outStart, outEnd);
      if (directHit && Math.hypot(directHit.x - circle.x, directHit.y - circle.y) <= maxMiterDist) {
        points.push(directHit);
      } else {
        let trimmed = false;
        const limit = Math.max(railStartIndex, points.length - 8);
        for (let k = points.length - 1; k > limit; k--) {
          const hit = intersectSegments(points[k - 1], points[k], outStart, outEnd);
          if (hit && Math.hypot(hit.x - circle.x, hit.y - circle.y) <= maxMiterDist) {
            points.length = k;
            points.push(hit);
            trimmed = true;
            break;
          }
        }
        if (!trimmed) {
          const miter = innerJoin(circle, incoming, outgoing, reverse);
          points.push(miter ?? {
            x: (incomingEnd.x + outStart.x) * 0.5,
            y: (incomingEnd.y + outStart.y) * 0.5,
          });
        }
      }
    } else {
      points.push(reverse ? incoming.start : incoming.end);
      appendArc(points, circle, incoming.normal, sweep);
      points.push(reverse ? outgoing.end : outgoing.start);
    }
    index += step;
  }
  points.push(reverse ? rails[end].start : rails[end].end);
  return true;
}

function railPolygon(circles: readonly Circle[], brushSize: number, flickStrength: number): Point[] | undefined {
  const left: Rail[] = [];
  const right: Rail[] = [];
  let direction: Point = { x: 0, y: 0 };
  for (let index = 1; index < circles.length; index++) {
    const pair = externalBitangents(circles[index - 1], circles[index]);
    if (!pair) return;
    left.push(pair.left);
    right.push(pair.right);
    direction = pair.direction;
  }
  const points: Point[] = [];
  if (!appendRail(points, circles, left, false)) return;

  const last = circles[circles.length - 1];
  if (flickStrength > 0.65 && last.radius < 0.35 * brushSize) {
    points.push(at(last, direction, last.radius));
  } else {
    appendCap(points, last, left[left.length - 1].normal, right[right.length - 1].normal);
  }
  if (!appendRail(points, circles, right, true)) return;
  appendCap(points, circles[0], right[0].normal, left[0].normal);
  return points;
}

function cleanPolygon(points: readonly Point[]): Point[] {
  const clean: Point[] = [];
  for (const point of points) {
    const previous = clean.at(-1);
    if (!previous || !nearby(previous, point)) clean.push(point);
  }
  if (clean.length > 1 && nearby(clean[0], clean[clean.length - 1])) clean.pop();
  return clean;
}

function segment(start: Point, end: Point, index: number): Segment {
  return {
    start,
    end,
    index,
    minX: Math.min(start.x, end.x),
    minY: Math.min(start.y, end.y),
    maxX: Math.max(start.x, end.x),
    maxY: Math.max(start.y, end.y),
  };
}

function polygonArea(points: readonly Point[]): number {
  const origin = points[0];
  let area = 0;
  for (let index = 1; index + 1 < points.length; index++) {
    area += cross(subtract(points[index], origin), subtract(points[index + 1], origin));
  }
  return area / 2;
}

function oppositeOrCollinear(a: number, b: number): boolean {
  return Math.min(a, b) <= epsilon && Math.max(a, b) >= -epsilon;
}

// The bounding-box test is done by the sweep before checking orientations.
function intersect(a: Segment, b: Segment): boolean {
  const first = subtract(a.end, a.start);
  const second = subtract(b.end, b.start);
  return oppositeOrCollinear(cross(first, subtract(b.start, a.start)), cross(first, subtract(b.end, a.start))) &&
    oppositeOrCollinear(cross(second, subtract(a.start, b.start)), cross(second, subtract(a.end, b.start)));
}

function simplePolygon(points: readonly Point[]): boolean {
  if (points.length < 3 || !(Math.abs(polygonArea(points)) > epsilon)) return false;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const edges = points.map((point, index) => {
    const edge = segment(point, points[(index + 1) % points.length], index);
    minX = Math.min(minX, edge.minX);
    maxX = Math.max(maxX, edge.maxX);
    minY = Math.min(minY, edge.minY);
    maxY = Math.max(maxY, edge.maxY);
    return edge;
  });
  const horizontal = maxX - minX >= maxY - minY;
  const min = horizontal ? 'minX' : 'minY';
  const max = horizontal ? 'maxX' : 'maxY';
  const crossMin = horizontal ? 'minY' : 'minX';
  const crossMax = horizontal ? 'maxY' : 'maxX';
  edges.sort((a, b) => a[min] - b[min]);

  for (let index = 0; index < edges.length; index++) {
    const edge = edges[index];
    for (let otherIndex = index + 1; otherIndex < edges.length; otherIndex++) {
      const other = edges[otherIndex];
      if (other[min] > edge[max]) break;
      if (other[crossMin] > edge[crossMax] || edge[crossMin] > other[crossMax]) continue;
      const consecutive = (edge.index + 1) % edges.length === other.index;
      const reversed = (other.index + 1) % edges.length === edge.index;
      if (consecutive || reversed) {
        const first = consecutive ? edge : other;
        const second = consecutive ? other : edge;
        const before = subtract(first.end, first.start);
        const after = subtract(second.end, second.start);
        if (Math.abs(cross(before, after)) <= epsilon && dot(before, after) < 0) return false;
      } else if (intersect(edge, other)) {
        return false;
      }
    }
  }
  return true;
}

type Capsule = BBox & { points: Point[]; index: number };
type Interval = { start: number; end: number };

/** Clip a directed boundary edge against a clockwise convex capsule. */
function hiddenInterval(edge: Segment, capsule: Capsule, owner: Capsule): Interval | undefined {
  const direction = subtract(edge.end, edge.start);
  let start = 0;
  let end = 1;
  for (let index = 0; index < capsule.points.length; index++) {
    const vertex = capsule.points[index];
    const side = subtract(capsule.points[(index + 1) % capsule.points.length], vertex);
    const offset = cross(side, subtract(edge.start, vertex));
    const slope = cross(side, direction);
    if (Math.abs(slope) <= epsilon) {
      if (offset > epsilon) return;
      // Coincident edges facing the same way belong to one capsule. Opposite
      // directions mark a seam with ink on both sides, so both edges disappear.
      if (Math.abs(offset) <= epsilon && dot(side, direction) > 0 && owner.index < capsule.index) return;
    } else {
      const intersection = -offset / slope;
      if (slope < 0) start = Math.max(start, intersection);
      else end = Math.min(end, intersection);
      if (start >= end) return;
    }
  }
  return { start, end };
}

function visibleEdges(capsule: Capsule, tree: RBush<Capsule>): Segment[] {
  const visible: Segment[] = [];
  for (let index = 0; index < capsule.points.length; index++) {
    const edge = segment(capsule.points[index], capsule.points[(index + 1) % capsule.points.length], index);
    const intervals: Interval[] = [];
    for (const other of tree.search(edge)) {
      if (other === capsule) continue;
      const interval = hiddenInterval(edge, other, capsule);
      if (interval) intervals.push(interval);
    }
    intervals.sort((a, b) => a.start - b.start);
    const direction = subtract(edge.end, edge.start);
    let start = 0;
    for (const interval of intervals) {
      if (interval.start > start) {
        visible.push(segment(at(edge.start, direction, start), at(edge.start, direction, interval.start), index));
      }
      start = Math.max(start, interval.end);
    }
    if (start < 1) visible.push(segment(at(edge.start, direction, start), edge.end, index));
  }
  return visible;
}

/** Recover the exterior of the sampled capsule union after a rail crosses itself. */
function exteriorOfSweep(circles: readonly Circle[], brushSize: number, flickStrength: number): Point[] | undefined {
  const capsules: Capsule[] = [];
  for (let index = 1; index < circles.length; index++) {
    const start = circles[index - 1];
    const end = circles[index];
    const pair = railPolygon([start, end], brushSize, index === circles.length - 1 ? flickStrength : 0);
    const points = pair ?? circlePolygon(start.radius >= end.radius ? start : end, 20);
    capsules.push({
      points,
      index,
      minX: Math.min(start.x - start.radius, end.x - end.radius),
      minY: Math.min(start.y - start.radius, end.y - end.radius),
      maxX: Math.max(start.x + start.radius, end.x + end.radius),
      maxY: Math.max(start.y + start.radius, end.y + end.radius),
    });
  }
  const tree = new RBush<Capsule>().load(capsules);
  const locations = new Map<string, Point>();
  const outgoing = new Map<Point, Point>();

  // Two independently clipped segments can differ by roundoff at a shared
  // intersection. Join those endpoints within a tiny T-space tolerance.
  function snap(point: Point): Point {
    const x = Math.floor(point.x / epsilon);
    const y = Math.floor(point.y / epsilon);
    for (let gx = x - 1; gx <= x + 1; gx++) {
      for (let gy = y - 1; gy <= y + 1; gy++) {
        const candidate = locations.get(`${gx},${gy}`);
        if (candidate && nearby(candidate, point)) return candidate;
      }
    }
    locations.set(`${x},${y}`, point);
    return point;
  }

  for (const capsule of capsules) {
    for (const edge of visibleEdges(capsule, tree)) {
      if (nearby(edge.start, edge.end)) continue;
      const start = snap(edge.start);
      const end = snap(edge.end);
      const previous = outgoing.get(start);
      if (previous && previous !== end) return;
      outgoing.set(start, end);
    }
  }

  let exterior: Point[] | undefined;
  let exteriorArea = 0;
  for (const start of outgoing.keys()) {
    const ring = [start];
    let current = start;
    for (;;) {
      const next = outgoing.get(current);
      if (!next) return;
      outgoing.delete(current);
      if (next === start) break;
      ring.push(next);
      current = next;
    }
    const area = polygonArea(ring);
    if (area < exteriorArea) {
      exterior = ring;
      exteriorArea = area;
    }
  }
  return exterior;
}

/** A conservative last resort when the sampled exterior touches at a single point. */
function convexEnvelope(circles: readonly Circle[]): Point[] {
  const points = circles.flatMap((circle) => circlePolygon(circle, 20));
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  function halfHull(ordered: readonly Point[]): Point[] {
    const hull: Point[] = [];
    for (const point of ordered) {
      while (hull.length >= 2 &&
        cross(subtract(hull[hull.length - 1], hull[hull.length - 2]), subtract(point, hull[hull.length - 1])) <= 0) {
        hull.pop();
      }
      hull.push(point);
    }
    hull.pop();
    return hull;
  }
  return cleanPolygon(halfHull(points).concat(halfHull(points.reverse())));
}

export function buildEllipticalNibOutline(
  samples: readonly NibSample[],
  profile: Pick<V2BrushProfile, 'aspect' | 'nibAngleDeg'>,
  brushSize: number,
  flickStrength: number,
): V2OutlineResult {
  const valid = samples.filter(({ x, y, radius }) =>
    Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(radius) && radius > 0);
  const origin = valid[0];
  if (!origin) return { outline: [], outlineMode: 'polyline' };

  const phi = profile.nibAngleDeg * Math.PI / 180;
  const cosine = Math.cos(phi);
  const sine = Math.sin(phi);
  const alpha = profile.aspect;
  const circles = cullContainedCircles(valid.map((sample, index) => {
    const { x, y } = toT(sample, origin, cosine, sine, alpha);
    return {
      x,
      y,
      radius: sample.radius,
      keep: index === 0 || index === valid.length - 1 || !!sample.isCornerPin,
    };
  }));
  const largest = circles.reduce((a, b) => b.radius > a.radius ? b : a);
  const coincident = circles.every((circle) => nearby(circle, largest));
  let points: Point[];
  if (coincident) {
    points = circlePolygon(largest, 16);
  } else {
    const outline = railPolygon(circles, brushSize, flickStrength);
    points = outline ? cleanPolygon(outline) : [];
    if (!simplePolygon(points)) {
      const exterior = exteriorOfSweep(circles, brushSize, flickStrength);
      points = exterior ? cleanPolygon(exterior) : [];
      if (!simplePolygon(points)) points = convexEnvelope(circles);
    }
  }
  const outline = points.map((point) => {
    const world = fromT(point, origin, cosine, sine, alpha);
    return [world.x, world.y];
  });
  return { outline, outlineMode: 'polyline' };
}
