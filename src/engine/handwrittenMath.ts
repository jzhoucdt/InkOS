import { strokeBounds } from '../canvas/geometry';
import { useCollabStore } from '../store/collabStore';
import type { ShareAuthHeaders } from '../sync/syncClient';
import type { BBox, BrushPreset, CanvasTargetId, LayerId, Stroke } from '../types/ink';
import { answerGlyphs, glyphs, type Glyph } from './handwrittenGlyphs';
import { createLocalOcrProvider, getWorkspaceMathEvalEndpoints, isGuestMathAvailable, reportGuestMathServiceResponse, type getWorkspaceOcrBackend,
  type OcrCluster, type OcrTranscription } from './localOcr';
import {
  buildMathNoteResult, evaluateMathNote, formatDecimalApproximation, isIrreducibleSingleDivisionInput,
  type MathNoteResult, type MathResultFormat,
} from './mathNotes';
import type { PersonalGlyphBankData } from './personalGlyphTypes';
import { computePointsBBox } from './spatialIndex';

type Point = Pick<Stroke['points'][number], 'x' | 'y'>;

const width = (box: BBox) => box.maxX - box.minX;
const height = (box: BBox) => box.maxY - box.minY;
const centerX = (box: BBox) => (box.minX + box.maxX) / 2;
const centerY = (box: BBox) => (box.minY + box.maxY) / 2;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const join = (a: BBox, b: BBox): BBox => ({
  minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY),
  maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY),
});

function isHandwritten(stroke: Stroke): boolean {
  return !stroke.shape && stroke.points.length > 0 && stroke.brush.kind !== 'eraser' && stroke.brush.kind !== 'highlighter';
}

function fitLine(points: readonly Point[], axis: 'x' | 'y') {
  const across = axis === 'x' ? 'y' : 'x';
  const origin = points[0];
  let length = 0, sumAlong = 0, sumAcross = 0, sumSquares = 0, sumProducts = 0;
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1], end = points[i];
    const along = end[axis] - start[axis], cross = end[across] - start[across];
    const segmentLength = Math.hypot(along, cross);
    const middleAlong = start[axis] - origin[axis] + along / 2;
    const middleAcross = start[across] - origin[across] + cross / 2;
    // Integrate each segment so dense samples and pauses do not bias the fit.
    length += segmentLength;
    sumAlong += segmentLength * middleAlong;
    sumAcross += segmentLength * middleAcross;
    sumSquares += segmentLength * (middleAlong ** 2 + along ** 2 / 12);
    sumProducts += segmentLength * (middleAlong * middleAcross + along * cross / 12);
  }
  const meanAlong = sumAlong / length, meanAcross = sumAcross / length;
  const variance = sumSquares - sumAlong * meanAlong;
  if (!(variance > 0)) return null;
  const slope = (sumProducts - sumAlong * meanAcross) / variance;
  const at = (coordinate: number) => origin[across] + meanAcross + (coordinate - origin[axis] - meanAlong) * slope;
  const error = points.reduce((max, point) => Math.max(max, Math.abs(point[across] - at(point[axis]))), 0);
  return { slope, at, error };
}

function horizontalLine(stroke: Stroke) {
  if (!isHandwritten(stroke) || (stroke.snappedShape && stroke.snappedShape.kind !== 'line')) return null;
  const points = stroke.snappedShape?.points ?? stroke.points;
  if (points.length < 2) return null;
  const box = computePointsBBox(points);
  const span = width(box);
  if (span < Math.max(2, stroke.brush.size * .8)
    || height(box) > Math.max(span * .65, stroke.brush.size * 1.35)) return null;
  const fit = fitLine(points, 'x');
  if (!fit || Math.abs(fit.slope) > .42 || fit.error > Math.max(span * .22, stroke.brush.size * .7)) return null;
  return { box, slope: fit.slope, yAt: fit.at };
}

function boxesOverlap(a: BBox, b: BBox, padding: number): boolean {
  return a.maxX >= b.minX - padding && a.minX <= b.maxX + padding
    && a.maxY >= b.minY - padding && a.minY <= b.maxY + padding;
}

function hasEqualsInterference(
  strokes: readonly Stroke[], latest: Stroke, candidate: Stroke,
  current: NonNullable<ReturnType<typeof horizontalLine>>,
  previous: NonNullable<ReturnType<typeof horizontalLine>>,
): boolean {
  const barGap = Math.abs(centerY(current.box) - centerY(previous.box));
  const barWidth = Math.min(width(current.box), width(previous.box));
  const localPadding = Math.max(latest.brush.size, candidate.brush.size, 1) * .9;
  const spanMinX = Math.max(current.box.minX, previous.box.minX);
  const spanMaxX = Math.min(current.box.maxX, previous.box.maxX);
  const dotSizeLimit = Math.max(localPadding * 2.5, barWidth * .25);
  const dotGapLimit = Math.max(localPadding * 3, barGap * .85);
  for (const stroke of strokes) {
    if (stroke.id === latest.id || stroke.id === candidate.id
      || stroke.targetId !== latest.targetId || stroke.layerId !== latest.layerId || !isHandwritten(stroke)) continue;
    const box = computePointsBBox(stroke.points);
    if (boxesOverlap(box, current.box, localPadding) || boxesOverlap(box, previous.box, localPadding)) return true;

    // Dots in Chinese characters can sit just outside the bars without touching them.
    const x = centerX(box);
    if (x >= spanMinX && x <= spanMaxX && Math.max(width(box), height(box)) <= dotSizeLimit) {
      const currentY = current.yAt(x), previousY = previous.yAt(x);
      const outerGap = Math.max(Math.min(currentY, previousY) - box.maxY, box.minY - Math.max(currentY, previousY));
      if (outerGap > 0 && outerGap <= dotGapLimit) return true;
    }

    const line = horizontalLine(stroke);
    if (!line) continue;
    const overlapStart = Math.max(spanMinX, line.box.minX);
    const overlapEnd = Math.min(spanMaxX, line.box.maxX);
    if (overlapEnd - overlapStart < barWidth * .45) continue;
    const distance = Math.min(
      Math.abs(centerY(line.box) - centerY(current.box)),
      Math.abs(centerY(line.box) - centerY(previous.box)),
    );
    if (distance <= Math.max(localPadding * 2.2, barGap * .78)) return true;
  }
  return false;
}

export function detectTrailingEquals(strokes: readonly Stroke[], justAddedStrokeId: string): BBox | null {
  const index = strokes.findIndex((stroke) => stroke.id === justAddedStrokeId);
  if (index < 0) return null;
  const latest = strokes[index], current = horizontalLine(latest);
  if (!current) return null;
  let candidates = 0;
  for (let i = index - 1; i >= 0 && candidates < 5; i--) {
    const previous = strokes[i];
    if (previous.targetId !== latest.targetId || previous.layerId !== latest.layerId || !isHandwritten(previous)) continue;
    candidates++;
    const candidate = horizontalLine(previous);
    if (!candidate || Math.abs(current.slope - candidate.slope) > .38) continue;
    const a = current.box, b = candidate.box;
    const shorter = Math.min(width(a), width(b)), longer = Math.max(width(a), width(b));
    const overlapStart = Math.max(a.minX, b.minX), overlapEnd = Math.min(a.maxX, b.maxX);
    if (shorter < longer * .3 || overlapEnd - overlapStart < shorter * .45
      || Math.abs(centerX(a) - centerX(b)) > longer * .42) continue;
    const startGap = current.yAt(overlapStart) - candidate.yAt(overlapStart);
    const endGap = current.yAt(overlapEnd) - candidate.yAt(overlapEnd);
    const gap = Math.abs((startGap + endGap) / 2);
    if (startGap * endGap > 0 && gap >= Math.max(1, shorter * .08)
      && gap <= Math.max(longer * .95, shorter * 1.8)
      && !hasEqualsInterference(strokes, latest, previous, current, candidate)) return join(a, b);
  }
  return null;
}

function capHeight(equalsBounds: BBox): number {
  return Math.max(width(equalsBounds) * 1.35, height(equalsBounds) * 2.1, 1);
}

function percentile(values: number[], fraction: number): number {
  values.sort((a, b) => a - b);
  return values[Math.max(0, Math.ceil(values.length * fraction) - 1)] ?? 0;
}

export function collectLeftExpressionStrokes(strokes: readonly Stroke[], equalsBounds: BBox): Stroke[] {
  const equalsCap = capHeight(equalsBounds), middle = centerY(equalsBounds);
  const preceding = strokes.filter(isHandwritten)
    .map((stroke) => ({ stroke, box: computePointsBBox(stroke.points) }))
    .filter(({ box }) => box.maxX <= equalsBounds.minX + width(equalsBounds) * .045)
    .sort((a, b) => b.box.maxX - a.box.maxX);
  const nearbyHeights = preceding.filter(({ box }) => height(box) >= equalsCap * .2
    && box.minY <= middle + equalsCap * .6 && box.maxY >= middle - equalsCap * .6
    && equalsBounds.minX - box.maxX <= Math.max(equalsCap * 7, height(box) * 4))
    .slice(0, 12).map(({ box }) => height(box));
  const cap = Math.max(equalsCap, .8 * percentile(nearbyHeights, .65) + .2 * equalsCap);
  const expression = new Set<string>();
  const collectedBoxes: BBox[] = [];
  let left = equalsBounds.minX;
  let lineY = middle;
  let maxCollectedHeight = cap;
  const maxDrift = Math.max(cap * 2.5, 120);
  for (const { stroke, box } of preceding) {
    const strokeHeight = height(box);
    const maxGap = Math.max(cap * 2.8, Math.min(strokeHeight, cap * 3.5));
    if (left - box.maxX > maxGap) break;
    if (Math.abs(centerY(box) - lineY) > cap * 1.4
      && (box.minY > lineY + cap * .6 || box.maxY < lineY - cap * .6)) continue;
    expression.add(stroke.id);
    collectedBoxes.push(box);
    left = Math.min(left, box.minX);
    maxCollectedHeight = Math.max(maxCollectedHeight, strokeHeight);
    if (strokeHeight >= cap * .35 && strokeHeight <= cap * 2.6) {
      const nextY = lineY * .72 + centerY(box) * .28;
      lineY = Math.max(middle - maxDrift, Math.min(middle + maxDrift, nextY));
    }
  }

  const remaining = preceding.filter(({ stroke, box }) => !expression.has(stroke.id)
    && box.minX >= left - Math.max(cap * .9, maxCollectedHeight * .45) && box.maxX <= equalsBounds.minX);
  // Visit newly added boxes too, so a limit made of multiple strokes can join the expression.
  const proximityY = cap * .85;
  for (const collected of collectedBoxes) {
    const proximityX = Math.max(cap * .85, Math.min(height(collected) * .35, cap * 1.6));
    for (const { stroke, box } of remaining) {
      if (expression.has(stroke.id)) continue;
      const gapX = Math.max(box.minX - collected.maxX, collected.minX - box.maxX);
      const gapY = Math.max(box.minY - collected.maxY, collected.minY - box.maxY);
      if (gapX <= proximityX && gapY <= proximityY) {
        expression.add(stroke.id);
        collectedBoxes.push(box);
      }
    }
  }
  return strokes.filter((stroke) => expression.has(stroke.id));
}

const variants: Readonly<Record<string, readonly Glyph[]>> = {
  '0': [[[[.33, 0], [.12, .04], [0, .34], [0, .67], [.1, .92], [.3, 1], [.5, .92], [.63, .63], [.64, .29], [.53, .07], [.33, 0]]]],
  '1': [
    [[[0, 0], [0, 1]]],
    [[[.14, 0], [0, 1]]],
    [[[0, 0], [.19, 1]]],
    [[[0, .25], [.31, 0], [.28, 1]], [[0, 1], [.59, .98]]],
    [[[0, .28], [.37, 0], [.29, 1]]],
  ],
  '2': [
    [[[0, .22], [.12, .04], [.37, 0], [.58, .1], [.61, .27], [.48, .47], [.23, .69], [0, .98], [.64, 1]]],
    [[[0, .22], [.31, 0], [.64, .18], [0, 1], [.68, 1]]],
    [[[0, .16], [.19, 0], [.42, 0], [.58, .13], [.52, .32], [.3, .59], [.02, .85], [.08, 1], [.62, .94]]],
  ],
  '3': [
    [[[0, 0], [.63, 0], [.25, .43], [.53, .47], [.64, .67], [.6, .86], [.34, 1], [0, .93]]],
    [[[0, .1], [.31, 0], [.59, .17], [.49, .33], [.22, .45], [.51, .53], [.65, .71], [.56, .9], [.28, 1], [0, .88]]],
  ],
  '4': [
    [[[.32, 0], [0, .61], [.66, .61]], [[.52, .01], [.49, 1]]],
    [[[.43, 0], [0, .65], [.43, .65], [.43, 0], [.43, 1]]],
    [[[.025, 0], [0, .57], [.59, .57]], [[.54, 0], [.51, 1]]],
  ],
  '5': [
    [[[.63, 0], [.08, 0], [.03, .46], [.38, .39], [.65, .57], [.56, .85], [.32, 1], [0, .87]]],
    [[[.09, .03], [.03, .46], [.35, .39], [.6, .54], [.65, .76], [.43, .97], [.19, 1], [0, .89]], [[.09, .01], [.65, 0]]],
    [[[.05, .08], [0, .49], [.34, .45], [.6, .55], [.6, .79], [.39, .98], [.15, 1], [.015, .87]], [[.08, 0], [.67, .02]]],
  ],
  '6': [[[[.47, 0], [.21, .18], [.03, .5], [0, .74], [.12, .94], [.36, 1], [.59, .83], [.59, .6], [.44, .46], [.19, .48], [.02, .67]]]],
  '7': [
    [[[0, 0], [.65, .02], [.19, 1]], [[.12, .51], [.54, .5]]],
    [[[0, 0], [.66, .035], [.15, 1]]],
  ],
  '8': [
    [[[.31, .52], [.08, .4], [.03, .22], [.12, .06], [.32, 0], [.5, .09], [.56, .24], [.49, .41], [.31, .52]],
      [[.31, .52], [.08, .61], [0, .79], [.1, .95], [.33, 1], [.55, .94], [.65, .77], [.54, .6], [.31, .52]]],
    [[[.32, .51], [.04, .25], [.24, 0], [.54, .12], [.56, .28], [.32, .51], [0, .76], [.16, .98], [.5, 1], [.64, .77], [.32, .51]]],
  ],
  '9': [
    [[[.57, .3], [.49, .09], [.3, 0], [.1, .085], [0, .26], [.07, .46], [.27, .53], [.46, .46], [.57, .3]], [[.57, .2], [.55, 1]]],
    [[[.59, .3], [.42, .03], [.18, 0], [0, .24], [.07, .48], [.29, .54], [.59, .3], [.57, .65], [.42, .91], [.23, 1]]],
  ],
  '+': [
    [[[0, .5], [.68, .47]], [[.44, .09], [.37, .89]]],
    [[[0, .5], [.42, .47]], [[.25, .08], [.15, .92]]],
  ],
  '*': [
    [[[0, .28], [.66, .77]], [[.53, .15], [.1, .87]]],
    [[[.35, .09], [.34, .9]], [[.02, .3], [.65, .71]], [[.65, .28], [0, .71]]],
  ],
  '/': [
    [[[.38, 0], [0, 1]]],
    [[[.94, .08], [0, 1]]],
    [[[0, .5], [.63, .5]], [[.32, .21]], [[.32, .79]]],
  ],
  '(': [[[[.36, 0], [0, .5], [.34, 1]]], [[[.17, 0], [.03, .29], [0, .58], [.16, 1]]]],
  ')': [[[[0, 0], [.36, .5], [.02, 1]]], [[[0, 0], [.15, .29], [.17, .58], [0, 1]]]],
};

interface CharacterGroup {
  box: BBox;
  paths: Point[][];
  strokes: Stroke[];
}

function addToGroup(group: CharacterGroup, other: CharacterGroup): void {
  group.box = join(group.box, other.box);
  group.paths.push(...other.paths);
  group.strokes.push(...other.strokes);
}

export function segmentExpressionStrokes(strokes: readonly Stroke[]) {
  const pieces = strokes.filter(isHandwritten)
    .map((stroke) => ({ box: computePointsBBox(stroke.points), points: stroke.points, stroke }))
    .sort((a, b) => a.box.minX - b.box.minX);
  const heights = pieces.map(({ box }) => height(box)).filter((span) => span > 0);
  const cap = Math.max(percentile(heights, .7), 1);
  const groups: CharacterGroup[] = [];
  for (const piece of pieces) {
    const group = groups.at(-1);
    const next = { box: piece.box, paths: [piece.points], strokes: [piece.stroke] };
    if (group && belongsToGroup(group.box, piece.box, cap)) {
      addToGroup(group, next);
    } else {
      groups.push(next);
    }
  }

  const attached = new Set<CharacterGroup>();
  for (const dot of groups) {
    if (dot.paths.length !== 1 || !isStemDot(dot.box, cap)) continue;
    let best: CharacterGroup | undefined;
    let bestDistance = Infinity;
    for (const stem of groups) {
      if (Math.abs(centerX(dot.box) - centerX(stem.box)) > cap * .5 || !dotFitsStem(dot.box, stem.box, cap)) continue;
      const distance = Math.hypot(centerX(dot.box) - centerX(stem.box), stem.box.minY - dot.box.maxY);
      if (distance < bestDistance) {
        best = stem;
        bestDistance = distance;
      }
    }
    if (best) {
      addToGroup(best, dot);
      attached.add(dot);
    }
  }
  return { groups: groups.filter((group) => !attached.has(group)).sort((a, b) => a.box.minX - b.box.minX),
    pieces, cap, typicalHeight: percentile(heights, .5) };
}

function isStemDot(box: BBox, cap: number): boolean {
  return Math.max(width(box), height(box)) <= cap * .16;
}

function dotFitsStem(dot: BBox, stem: BBox, cap: number): boolean {
  const stemHeight = height(stem);
  const gap = stem.minY - dot.maxY;
  const distanceX = Math.max(0, stem.minX - dot.maxX, dot.minX - stem.maxX);
  return isStemDot(dot, cap) && stemHeight >= cap * .33 && width(stem) <= stemHeight * .55
    && gap >= 0 && gap <= Math.min(cap * .55, stemHeight * .68) && distanceX <= cap * .16;
}

function median(values: number[]): number | undefined {
  if (!values.length) return undefined;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2;
}

function lineSlant(strokes: readonly Stroke[], minSpan: number): number {
  const spans: { angle: number; weight: number }[] = [];
  for (const { points } of strokes) {
    let start = points[0];
    for (const point of points.slice(1)) {
      const dy = point.y - start.y;
      const dx = point.x - start.x;
      const weight = Math.abs(dy);
      if (Math.abs(dx) > Math.max(minSpan, weight) * .65) {
        start = point;
        continue;
      }
      if (weight < minSpan) continue;
      spans.push({ angle: Math.atan2(-dx * Math.sign(dy), weight) * 180 / Math.PI, weight });
      start = point;
    }
  }
  const middle = spans.reduce((total, { weight }) => total + weight, 0) / 2;
  let weightSoFar = 0;
  for (const span of spans.sort((a, b) => a.angle - b.angle)) {
    weightSoFar += span.weight;
    if (weightSoFar >= middle) return span.angle;
  }
  return 0;
}

export interface LineHandwritingStyle {
  brushSize: number;
  medianPressure: number;
  capHeight: number;
  spacingRatio: number;
  slantAngleDeg: number;
  lineMidY: number;
}

export function analyzeLineHandwritingStyle(
  expressionStrokes: readonly Stroke[], equalsBounds: BBox, fallbackBrush?: BrushPreset,
): LineHandwritingStyle {
  const handwritten = expressionStrokes.filter(isHandwritten);
  const { groups } = segmentExpressionStrokes(handwritten);
  const equalsCap = capHeight(equalsBounds);
  const body = groups.map(({ box }) => box)
    .filter((box) => height(box) >= equalsCap * .42 && height(box) <= equalsCap * 3);
  const cap = clamp(median(body.map(height)) ?? equalsCap, equalsCap * .65, equalsCap * 2.4);
  const gaps = groups.slice(1).map(({ box }, index) => box.minX - groups[index].box.maxX)
    .filter((gap) => gap > 0 && gap < cap * 1.1);
  const pressure = handwritten.flatMap(({ points }) => points.map((point) => point.pressure))
    .filter((value) => Number.isFinite(value) && value > 0);
  return {
    brushSize: median(handwritten.map(({ brush }) => brush.size)) ?? fallbackBrush?.size ?? 2.4,
    medianPressure: clamp(median(pressure) ?? .55, .12, .92),
    capHeight: cap,
    spacingRatio: clamp((median(gaps) ?? cap * .24) / cap, .16, .42),
    slantAngleDeg: clamp(lineSlant(handwritten, Math.max(4, cap * .28)), -14, 18),
    lineMidY: median(body.map(centerY)) ?? centerY(equalsBounds),
  };
}

function belongsToGroup(a: BBox, b: BBox, cap: number): boolean {
  if (width(join(a, b)) > cap * 1.22) return false;
  const verticalGap = Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY);
  if (verticalGap > cap * .43) return false;
  if (verticalGap > cap * .12 && Math.min(height(a), height(b)) > cap * .28) return false;
  const overlap = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const narrower = Math.min(width(a), width(b)), broader = Math.max(width(a), width(b));
  if (narrower > 0 && overlap >= narrower * .34) return true;
  if (narrower <= cap * .08 && broader >= cap * .15 && overlap >= -cap * .05) return true;
  // A separate top bar may start slightly to the right of the stem of a five.
  const [top, body] = a.minY <= b.minY ? [a, b] : [b, a];
  if (height(top) <= cap * .13 && width(top) >= cap * .25 && height(body) >= cap * .55
    && Math.abs(top.minX - body.minX) <= cap * .21 && verticalGap <= cap * .18) return true;
  // The dots of an obelus can sit just off the center of the bar.
  return Math.abs(centerX(a) - centerX(b)) <= cap * .1 && overlap >= -cap * .1
    && ((height(a) < cap * .15 && height(b) < cap * .15)
      || (height(a) >= cap * .15 && width(a) >= cap * .22 && height(b) < cap * .15));
}

const gridSize = 16;
interface Raster {
  pixels: number[];
  distances: number[];
  aspect: number;
}

function rasterize(paths: readonly (readonly Point[])[], box: BBox): Raster {
  const scale = 12 / (Math.max(width(box), height(box)) || 1);
  const middle = (gridSize - 1) / 2;
  const mark = (x: number, y: number) => Math.round(y) * gridSize + Math.round(x);
  const marks = new Set<number>();
  for (const path of paths) {
    const points = path.map(({ x, y }) => ({
      x: (x - centerX(box)) * scale + middle, y: (y - centerY(box)) * scale + middle,
    }));
    marks.add(mark(points[0].x, points[0].y));
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const samples = Math.ceil(2 * Math.hypot(b.x - a.x, b.y - a.y));
      for (let step = 1; step <= samples; step++) {
        marks.add(mark(a.x + (b.x - a.x) * step / samples, a.y + (b.y - a.y) * step / samples));
      }
    }
  }
  const pixels = [...marks];
  const distances = Array.from({ length: gridSize ** 2 }, (_, index) => {
    const x = index % gridSize, y = Math.floor(index / gridSize);
    let distance = Infinity;
    for (const pixel of pixels) {
      distance = Math.min(distance, (x - pixel % gridSize) ** 2 + (y - Math.floor(pixel / gridSize)) ** 2);
    }
    return Math.sqrt(distance);
  });
  return { pixels, distances, aspect: Math.atan2(width(box), height(box)) };
}

const templates = Object.entries(glyphs).filter(([char]) => char !== '.').flatMap(([char, glyph]) =>
  [glyph, ...(variants[char] ?? [])].flatMap((variant) => {
    const paths = variant.map((path) => path.map(([x, y]) => ({ x, y })));
    const forms = /[0235689]/.test(char)
      ? [paths, paths.map((path) => path.map(({ x, y }) => ({ x: x * .65 - y * .08, y })))]
      : [paths];
    return forms.map((form) => ({ char, raster: rasterize(form, computePointsBBox(form.flat())) }));
  }),
);

function axisLine(path: readonly Point[], axis: 'x' | 'y') {
  const box = computePointsBBox(path);
  const start = axis === 'x' ? box.minX : box.minY;
  const span = axis === 'x' ? width(box) : height(box);
  const drift = axis === 'x' ? height(box) : width(box);
  if (span === 0 || drift > span * .35 || Math.abs(path[path.length - 1][axis] - path[0][axis]) < span * .7) return null;
  const fit = fitLine(path, axis);
  if (!fit || fit.error > span * .13) return null;
  return { ...fit, span, start: start + span * .12, end: start + span * .88 };
}

function isPlus(first: readonly Point[], second: readonly Point[]): boolean {
  const horizontal = axisLine(first, 'x'), vertical = axisLine(second, 'y');
  if (!horizontal || !vertical) return false;
  const offset = vertical.at(horizontal.at(horizontal.start)) - horizontal.start;
  const denominator = 1 - horizontal.slope * vertical.slope;
  const crossingX = horizontal.start + offset / denominator;
  const crossingY = horizontal.at(crossingX);
  // Curved or smoothed strokes can move the fitted crossing towards a stroke end.
  const toleranceX = Math.min(horizontal.span * .05, (vertical.error + Math.abs(vertical.slope) * horizontal.error) / denominator);
  const toleranceY = Math.min(vertical.span * .05, (horizontal.error + Math.abs(horizontal.slope) * vertical.error) / denominator);
  return crossingX >= horizontal.start - toleranceX && crossingX <= horizontal.end + toleranceX
    && crossingY >= vertical.start - toleranceY && crossingY <= vertical.end + toleranceY;
}

interface GlyphMatch {
  char: string;
  confidence: number;
}

const maxGlyphDistance = 1.7;
export const HANDWRITTEN_MATH_CONFIDENCE_THRESHOLD = .65;

function classify(group: CharacterGroup, cap: number): GlyphMatch | null {
  if (Math.max(width(group.box), height(group.box)) <= cap * .12) return { char: '.', confidence: 1 };
  const [first, second] = group.paths;
  if (group.paths.length === 2 && (isPlus(first, second) || isPlus(second, first))) return { char: '+', confidence: 1 };
  if (group.paths.length === 1) {
    const span = height(group.box);
    const end = first[first.length - 1];
    const dy = end.y - first[0].y;
    if (span > 0 && Math.abs(dy) >= span * .8) {
      const slope = (end.x - first[0].x) / dy;
      const fit = fitLine(first, 'y');
      if (fit && fit.error <= span * .075) {
        if (span >= width(group.box) * 2.5 && Math.abs(slope) <= .36) return { char: '1', confidence: .94 };
        if (slope <= -.42 && slope >= -1.25) return { char: '/', confidence: .94 };
      }
    }
  }
  const input = rasterize(group.paths, group.box);
  const distances = new Map<string, number>();
  for (const { char, raster } of templates) {
    // Measure both directions so missing and extra ink are penalized.
    const toTemplate = input.pixels.reduce((sum, pixel) => sum + raster.distances[pixel], 0) / input.pixels.length;
    const fromTemplate = raster.pixels.reduce((sum, pixel) => sum + input.distances[pixel], 0) / raster.pixels.length;
    const score = (toTemplate + fromTemplate) / 2 + Math.abs(input.aspect - raster.aspect) * .5;
    distances.set(char, Math.min(score, distances.get(char) ?? Infinity));
  }
  const [[char, best], [, secondBest]] = [...distances].sort((a, b) => a[1] - b[1]);
  if (best > maxGlyphDistance) return null;
  return { char, confidence: Math.min(1 - best / 4.5, .5 + (secondBest - best) * 1.65) };
}

export function hasStackedMath({ groups, pieces, typicalHeight }: ReturnType<typeof segmentExpressionStrokes>): boolean {
  const bodyHeight = Math.max(typicalHeight, 1);
  const tallIntegral = pieces.some(({ box, points }) => {
    const span = height(box);
    if (span < bodyHeight * 1.5 || width(box) <= span * .09 || width(box) > span * .54 || points.length < 4) return false;
    const limits = pieces.filter(({ box: limit }) => height(limit) < span * .55
      && limit.minX >= box.minX && limit.minX <= box.maxX + span * .43);
    const hasLimits = limits.some(({ box: limit }) => centerY(limit) <= box.minY + span * .27)
      && limits.some(({ box: limit }) => centerY(limit) >= box.maxY - span * .27);
    const first = points[0], last = points[points.length - 1];
    const dx = last.x - first.x, dy = last.y - first.y;
    return hasLimits || (Math.abs(dx) >= width(box) * .68 && Math.abs(dy) >= span * .8
      && points.some(({ x, y }) => Math.abs(x - first.x - (y - first.y) * dx / dy) > width(box) * .18));
  });
  if (tallIntegral) return true;

  const digitPieces = pieces.map(({ box }) => box).filter((box) => height(box) > bodyHeight * .3);
  const hasFraction = pieces.some(({ box, points }) => axisLine(points, 'x') && width(box) >= bodyHeight * .75
    && digitPieces.some((upper) => upper.maxY < centerY(box) && centerY(box) - upper.maxY <= bodyHeight
      && centerX(upper) >= box.minX && centerX(upper) <= box.maxX)
    && digitPieces.some((lower) => lower.minY > centerY(box) && lower.minY - centerY(box) <= bodyHeight
      && centerX(lower) >= box.minX && centerX(lower) <= box.maxX));
  const boxes = groups.map(({ box }) => box).filter((box) => height(box) > bodyHeight * .3);
  return hasFraction || boxes.some((first) => {
    const sameRow = boxes.filter((box) => Math.abs(centerY(first) - centerY(box)) < bodyHeight * .35);
    if (sameRow.length < 2) return false;
    const lower = boxes.filter((box) => box.minY >= first.maxY && box.minY - first.maxY < bodyHeight * .85);
    return lower.some((box) => lower.some((other) => box !== other
      && Math.abs(centerY(box) - centerY(other)) < bodyHeight * .35));
  });
}

export interface HandwrittenMathAnalysis {
  expression: string | null;
  confidence: number;
  isComplex: boolean;
}

export function analyzeHandwrittenMathOffline(strokes: readonly Stroke[]): HandwrittenMathAnalysis {
  const segments = segmentExpressionStrokes(strokes);
  if (!segments.groups.length) return { expression: null, confidence: 0, isComplex: false };
  if (segments.groups.length > 64) return { expression: null, confidence: 0, isComplex: true };
  const matches = segments.groups.map((group) => classify(group, segments.cap));
  const confidence = Math.min(...matches.map((match) => match?.confidence ?? 0));
  const isComplex = hasStackedMath(segments)
    || (segments.pieces.length > 8 && confidence < HANDWRITTEN_MATH_CONFIDENCE_THRESHOLD);
  const expression = !isComplex && matches.every((match) => match !== null)
    ? matches.map((match) => match.char).join('') : null;
  return { expression, confidence, isComplex };
}

export function recognizeHandwrittenMathOffline(strokes: readonly Stroke[]): string | null {
  const { expression, confidence } = analyzeHandwrittenMathOffline(strokes);
  return confidence >= HANDWRITTEN_MATH_CONFIDENCE_THRESHOLD ? expression : null;
}

const numericLiteral = /^[+\-\u2212]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const irrationalOperation = /\b(?:sqrt|pi|sin|cos|tan|asin|acos|atan|ln|log|log10|exp)\b|[\u221a\u03c0]/i;
const plotInput = /^(?:(?:\\[\[(]|\$\$?|[=\uff1d])\s*)*(?:y|f\s*\(\s*x\s*\))\s*[=\uff1d]/i;
const sqrtCall = /\\?sqrt\s*\(([^()]*)\)/g;

export function hasHandwrittenMathOperation(expression: string): boolean {
  const bare = expression.replace(/\\(?:displaystyle|left|right)(?![a-z])|\\[\[\]()]|\s|\$/g, '')
    .replace(/^[=\uff1d(]+|[=\uff1d)]+$/g, '');
  if (numericLiteral.test(bare)) return false;
  return /[+\-*/^%\u00b2\u00b3\u00d7\u00f7\u2212\u221a\u222b\u2211\u2202]|\b(?:int|sum)(?=\b|_)|\b(?:frac|dfrac|tfrac|sqrt|sin|cos|tan|asin|acos|atan|sinh|cosh|tanh|log|log10|ln|abs|exp|diff|integrate|solve|det|times|cdot|div)\b/i.test(expression);
}

export function evaluateLocalHandwrittenMath(
  text: string | null | undefined, preferredFormat?: MathResultFormat,
): MathNoteResult | null {
  if (!text?.trim() || plotInput.test(text.trim()) || !hasHandwrittenMathOperation(text)) return null;
  const result = evaluateMathNote(text, preferredFormat) ?? evaluateMathNote(text.trim() + '=', preferredFormat);
  return result && !result.plotPoints && hasHandwrittenMathOperation(result.expression) ? result : null;
}

export function needsHandwrittenMathBackend(expression: string, local: MathNoteResult | null): boolean {
  if (!hasHandwrittenMathOperation(expression) || plotInput.test(expression.trim())) return false;
  if (!local) return true;
  const numeric = Number(local.exactText);
  return !local.plotPoints && !local.hasAlternateFormat && numericLiteral.test(local.exactText)
    && Number.isFinite(numeric) && !Number.isInteger(numeric) && irrationalOperation.test(expression);
}

function normalizeMathOperators(text: string): string {
  return text.replaceAll('\u2212', '-').replaceAll('\u00d7', '*').replaceAll('\u00f7', '/').replaceAll('\uff1d', '=');
}

function normalizeBackendLatex(expression: string): string {
  return normalizeMathOperators(expression).trim().replace(/^=\s*/, '')
    .replace(sqrtCall, '\\sqrt{$1}')
    .replace(/\u221a\s*(\d+(?:\.\d+)?|\([^()]+\))/g, (_, operand: string) => (
      '\\sqrt{' + (operand.startsWith('(') ? operand.slice(1, -1) : operand) + '}'
    ))
    .replace(/(?<![\\\w])pi\b/g, '\\pi')
    .replace(/(?<![\\\w])(sin|cos|tan|asin|acos|atan|ln|log10|log|exp)(?=\s*\()/g, (_, name: string) => {
      if (name === 'log10' || name === 'log') return '\\log_{10}';
      return '\\' + (name.startsWith('a') ? 'arc' + name.slice(1) : name);
    });
}

function sympyExactToLatex(exact: string): string {
  const latex = exact.replace(sqrtCall, '\\sqrt{$1}').replace(/\bpi\b/g, '\\pi').replaceAll('**', '^');
  const fraction = /^(-?)([\\\w.]+|\\sqrt\{[^{}]+\})\s*\/\s*([\\\w.]+|\\sqrt\{[^{}]+\})$/.exec(latex);
  return fraction ? fraction[1] + '\\frac{' + fraction[2] + '}{' + fraction[3] + '}' : latex;
}

function payloadText(value: unknown, formatNumber: (value: number) => string = String): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return formatNumber(value);
}

interface MathBackendOptions {
  backendUrl?: string;
  authToken?: string;
  shareHeaders?: ShareAuthHeaders;
  preferredFormat?: MathResultFormat;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  endpoints?: string[];
}

function parseMathPayload(
  payload: unknown, expression: string, preferredFormat: MathResultFormat | undefined,
): MathNoteResult | null {
  if (!payload || typeof payload !== 'object') return null;
  const fields = payload as Record<string, unknown>;

  // Check evalStatus for explicit failures
  const evalStatus = fields.evalStatus ?? fields.eval_status;
  const failureStatuses = ['unsolvable', 'timeout', 'syntax_error', 'uncomputable', 'parse_error'];
  if (typeof evalStatus === 'string' && failureStatuses.includes(evalStatus)) {
    return null;
  }

  // Handle approximate/numerical results
  const approximate = Boolean(fields.approximate ?? fields.isApproximate ?? fields.is_approximate);
  let exactText = payloadText(fields.exact_text ?? fields.exact);
  let exactLatex = payloadText(fields.exact_latex ?? fields.latex);
  const numeric = payloadText(fields.decimal_text ?? fields.numeric ?? fields.decimal ?? fields.approx, formatDecimalApproximation);

  // For numerical approximate results without exact, use numeric as the fallback
  if (!exactText && numeric && approximate) {
    exactText = numeric;
  }

  if (!exactText) return null;

  // If latex contains \approx, it's already formatted for display
  if (exactLatex?.includes('\\approx') && approximate) {
    // Use latex as-is for approximate results
  } else if (!exactLatex) {
    exactLatex = sympyExactToLatex(exactText);
  }

  return buildMathNoteResult({
    expression: expression.trim().replace(/^[=\uff1d]\s*|\s*[=\uff1d]$/g, ''),
    exactText,
    exactLatex,
    decimalText: numeric,
    preferDecimalByDefault: isIrreducibleSingleDivisionInput(expression),
    preferredFormat,
  });
}

export async function evaluateMathWithBackend(
  expression: string,
  { backendUrl, authToken, preferredFormat, signal, fetchImpl = fetch, endpoints, shareHeaders }: MathBackendOptions = {},
): Promise<MathNoteResult | null> {
  const latex = normalizeBackendLatex(expression);
  if (!latex) return null;
  const guest = useCollabStore.getState().mode === 'guest';
  const configured = getWorkspaceMathEvalEndpoints({ ocrBackendUrl: backendUrl, serverUrl: '', authToken: '' });
  const candidates = guest ? configured.endpoints : endpoints ?? configured.endpoints;
  const guestHeaders = guest ? configured.shareHeaders : shareHeaders;
  if (guestHeaders && !isGuestMathAvailable(guestHeaders)) return null;
  for (const [index, endpoint] of candidates.entries()) {
    if (signal?.aborted) return null;
    let payload: unknown;
    try {
      const headers = new Headers({ ...guestHeaders, 'Content-Type': 'application/json' });
      if (!guest && !guestHeaders && index === 0 && authToken) headers.set('Authorization', 'Bearer ' + authToken);
      const timeout = AbortSignal.timeout(10_000);
      const response = await fetchImpl(endpoint, {
        method: 'POST', headers, body: JSON.stringify({ latex }), credentials: 'omit', redirect: 'error',
        cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        ...(guestHeaders ? { referrerPolicy: 'no-referrer' } : {}),
      });
      if (!response.ok) {
        if (guestHeaders) reportGuestMathServiceResponse(response, guestHeaders);
        continue;
      }
      payload = await response.json();
    } catch {
      continue;
    }
    if (signal?.aborted) return null;
    return parseMathPayload(payload, expression, preferredFormat);
  }
  return null;
}

interface HandwrittenMathOptions extends Omit<MathBackendOptions, 'endpoints'> {
  serverUrl?: string;
  allowBackend?: boolean;
}

export async function evaluateHandwrittenMath(
  text: string | null | undefined,
  { preferredFormat, backendUrl, authToken = '', serverUrl = '', signal, fetchImpl, allowBackend = true }: HandwrittenMathOptions = {},
): Promise<MathNoteResult | null> {
  if (!text?.trim()) return null;
  const local = evaluateLocalHandwrittenMath(text, preferredFormat);
  if (!allowBackend || !needsHandwrittenMathBackend(text, local)) return local;
  const backend = getWorkspaceMathEvalEndpoints({ ocrBackendUrl: backendUrl, serverUrl, authToken });
  return await evaluateMathWithBackend(text, { ...backend, preferredFormat, signal, fetchImpl }) ?? local;
}

function sanitizeRecognizedExpression(text: string | undefined): string | undefined {
  const expression = text?.replace(/\$|\\[\[\]()]/g, '').trim()
    .replace(/[=\uff1d]+\s*$/, '').trim().replace(/\s+/g, ' ');
  if (!expression || expression.length > 120 || !/[\p{L}\d]/u.test(expression)
    || /[\ufffd\p{Cc}]|[!?]{2,}/u.test(expression)) return;
  const plain = expression.replace(/\\(?:begin|end)\{[a-z*]+\}|\\[a-z]+/gi, '')
    .replace(/\b(?:sqrt|sin|cos|tan|asin|acos|atan|log|log10|ln|exp|abs|pi|diff|solve|integrate)\b/gi, '');
  if (/[a-z]{3,}/i.test(plain)) return;
  return expression;
}

export async function resolveHandwrittenMathPipeline(
  cluster: OcrCluster,
  ocrBackend: ReturnType<typeof getWorkspaceOcrBackend> | undefined,
  options: HandwrittenMathOptions = {},
): Promise<{ answer: MathNoteResult | null; complexFallback: boolean; ocrAvailable: boolean; recognizedExpression?: string; evalStatus?: string; evalError?: string | null }> {
  const { signal } = options;
  signal?.throwIfAborted();
  let transcription: OcrTranscription | undefined;
  let evalStatus: string | undefined;
  let evalError: string | null | undefined;

  if (ocrBackend) {
    try {
      const provider = createLocalOcrProvider({ ...ocrBackend, engine: 'pix2text', mode: 'formula', evaluate: true });
      transcription = await provider.recognize(cluster, signal);
      evalStatus = transcription.evalStatus;
      evalError = transcription.evalError;
    } catch {
      // Continue with geometric recognition if OCR is unavailable.
    }
  }
  signal?.throwIfAborted();

  const latex = transcription?.latex?.trim();
  const text = transcription?.text.trim();
  const ocrAvailable = transcription?.provider === 'tauri-sidecar' || transcription?.provider === 'web-backend';
  const hasNeuralResult = ocrAvailable && Boolean(latex || text);
  const recognizedExpression = hasNeuralResult
    ? sanitizeRecognizedExpression(latex || text) ?? sanitizeRecognizedExpression(text) : undefined;
  const recognition = recognizedExpression ? { ocrAvailable, recognizedExpression, evalStatus, evalError } : { ocrAvailable, evalStatus, evalError };

  // If backend already evaluated with valid result via OCR endpoint
  if (hasNeuralResult && transcription?.evalStatus === 'ok' && transcription.evaluated) {
    const backendAnswer = parseMathPayload(transcription.evaluated, latex || text || '', options.preferredFormat);
    if (backendAnswer) return { answer: backendAnswer, complexFallback: false, ...recognition };
  }

  // Try evaluation via dedicated math eval endpoint
  if (hasNeuralResult) {
    let answer = await evaluateHandwrittenMath(latex, options);
    signal?.throwIfAborted();
    if (!answer && text !== latex) answer = await evaluateHandwrittenMath(text, options);
    signal?.throwIfAborted();
    if (answer) return { answer, complexFallback: false, ...recognition };
  }

  const analysis = analyzeHandwrittenMathOffline(cluster.strokes);
  const answer = !hasNeuralResult && !analysis.isComplex && analysis.confidence >= HANDWRITTEN_MATH_CONFIDENCE_THRESHOLD
    ? evaluateLocalHandwrittenMath(analysis.expression, options.preferredFormat) : null;
  return { answer, complexFallback: analysis.isComplex || Boolean(recognizedExpression), ...recognition };
}

const answerFunction = /^(?:sin|cos|tan|sec|csc|cot|arcsin|arccos|arctan|sinh|cosh|tanh|ln|log|exp|sqrt|abs)\b/;

function normalizeAnswerText(text: string): string {
  return normalizeMathOperators(text.trim()).replace(/\s+/g, ' ')
    .replaceAll('**', '^').replace(/\\(?:cdot|times)(?![a-zA-Z])/g, '*')
    .replace(sqrtCall, '\\sqrt{$1}')
    .replace(/\\sqrt\s*\{([^{}]+)\}/g, (_, radicand: string) => (
      '\u221a' + (/^\d+(?:\.\d+)?$/.test(radicand) ? radicand : '(' + radicand + ')')
    ))
    .replace(/\\?\bpi\b/g, '\u03c0').replace(/\\infty\b/g, '\u221e')
    .replace(/\\([a-z]+)\b/g, (command, name: string) => answerFunction.test(name) ? name : command);
}

function beautifyAnswerMultiplication(text: string): string {
  return text.replace(/ *\* */g, (operator, index: number) => {
    const before = text[index - 1] ?? '';
    const after = text.slice(index + operator.length);
    if (/[\d)]/.test(before) && /^(?:[a-zA-Z](?![\w])|[\u03c0\u221a(])/.test(after)) return '';
    if (/[\d)a-zA-Z\u03c0]/.test(before) && answerFunction.test(after)) return ' ';
    return '\u00b7';
  });
}

function topLevelAnswerOperators(text: string): number[] {
  const operators: number[] = [];
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth--;
    else if (depth === 0 && '+-*/\u00b7=,'.includes(char)) operators.push(index);
  }
  return operators;
}

function splitAnswerTerms(text: string): string[] {
  const terms: string[] = [];
  let start = 0;
  for (const index of topLevelAnswerOperators(text)) {
    if (text[index] !== '+' && text[index] !== '-') continue;
    const preceding = text.slice(start, index).trimEnd();
    if (!preceding || /[=+\-*/^\u00b7]$/.test(preceding)
      || /(?:^|[^\w.])(?:\d+(?:\.\d*)?|\.\d+)e$/i.test(preceding)) continue;
    terms.push(text.slice(start, index));
    start = index;
  }
  terms.push(text.slice(start));
  return terms;
}

function stripAnswerGrouping(text: string): string {
  let operand = text.trim();
  while (operand.startsWith('(') && operand.endsWith(')')) {
    let depth = 1;
    let index = 1;
    for (; index < operand.length && depth > 0; index++) {
      if (operand[index] === '(') depth++;
      else if (operand[index] === ')') depth--;
    }
    if (depth !== 0 || index !== operand.length) break;
    operand = operand.slice(1, -1).trim();
  }
  return operand;
}

function parseAnswerFraction(term: string) {
  const operators = topLevelAnswerOperators(term);
  const division = operators.find((index) => term[index] === '/');
  // Keep the original operator sequence when a division is followed by another product or quotient.
  if (division === undefined || operators.some((index) => '=,'.includes(term[index])
    || (index > division && '*/\u00b7'.includes(term[index])))) return null;
  const sign = /^ *(?:[+-] *)+/.exec(term)?.[0] ?? '';
  const numerator = stripAnswerGrouping(term.slice(sign.length, division));
  const denominator = stripAnswerGrouping(term.slice(division + 1));
  return numerator && denominator ? { sign, numerator, denominator } : null;
}

const exponentValue = '[+-]?(?:\\d+(?:\\.\\d+)?|[a-z\\u03c0](?![\\w]))';
const simpleExponent = new RegExp(`^(?:\\{(${exponentValue})\\}|\\((${exponentValue})\\)|(${exponentValue}))`, 'i');

type AnswerPoint = Point & { p?: number };
type AnswerGlyph = { paths: AnswerPoint[][]; advanceWidth: number };

function hashString(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

function answerGlyphRenderer(seed: string, slant: number, bank: PersonalGlyphBankData | undefined) {
  const occurrences = new Map<string, number>();
  return (char: string): AnswerGlyph => {
    const samples = bank?.[char];
    if (!samples?.length) {
      const glyph = answerGlyphs[char];
      const shear = Math.tan(slant * Math.PI / 180);
      return {
        paths: glyph.map((path) => path.map(([x, y]) => ({ x: x + (.5 - y) * shear, y }))),
        advanceWidth: Math.max(.14, ...glyph.flatMap((path) => path.map(([x]) => x))),
      };
    }

    const key = `${seed}:${char}`;
    const occurrence = occurrences.get(char) ?? 0;
    occurrences.set(char, occurrence + 1);
    const sample = samples[(hashString(key) + occurrence) % samples.length];
    const variation = (property: string) => hashString(`${property}:${key}:${occurrence}`) / 0xffffffff * 2 - 1;
    const scale = 1 + variation('scale') * .025;
    const rotation = variation('rotation') * 1.5 * Math.PI / 180;
    const jitter = variation('baseline') * .012;
    const shear = Math.tan(clamp(slant - sample.slantDeg, -10, 10) * Math.PI / 180);
    const sheared = sample.paths.map((path) => path.map(({ x, y, p }) => ({ x: x + (.5 - y) * shear, y, p })));
    const bounds = computePointsBBox(sheared.flat());
    const cx = centerX(bounds), cy = centerY(bounds);
    const cos = Math.cos(rotation), sin = Math.sin(rotation);
    return {
      advanceWidth: sample.advanceWidth * scale,
      paths: sheared.map((path) => path.map(({ x, y, p }) => ({
        x: cx + scale * ((x - cx) * cos - (y - cy) * sin),
        y: cy + scale * ((x - cx) * sin + (y - cy) * cos) + jitter,
        p,
      }))),
    };
  };
}

function layoutAnswerLine(text: string, cap: number, spacing: number, renderGlyph: (char: string) => AnswerGlyph) {
  const paths: AnswerPoint[][] = [];
  let advance = 0;
  const append = (char: string, size: number, top: number) => {
    const glyph = renderGlyph(char);
    const bounds = computePointsBBox(glyph.paths.flat());
    const inset = Math.max(0, -bounds.minX);
    for (const path of glyph.paths) {
      paths.push(path.map(({ x, y, p }) => ({ x: advance + (x + inset) * size, y: top + y * size, p })));
    }
    advance += size * (Math.max(glyph.advanceWidth, bounds.maxX) + inset + spacing);
  };

  const line = beautifyAnswerMultiplication(text);
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === ' ') {
      advance += cap * .3;
      continue;
    }
    if (char === '^' && /[\da-zA-Z\u03c0)\]]/.test(line[index - 1] ?? '')) {
      const exponent = simpleExponent.exec(line.slice(index + 1));
      if (exponent && line[index + 1 + exponent[0].length] !== '^') {
        for (const symbol of exponent[1] ?? exponent[2] ?? exponent[3]) append(symbol, cap * .55, -cap * .12);
        index += exponent[0].length;
        continue;
      }
    }
    append(char === '{' ? '(' : char === '}' ? ')' : char, cap, 0);
  }
  return { paths, advance };
}

export interface BuildAnswerStrokesOptions {
  expressionStrokes?: readonly Stroke[];
  style?: Partial<LineHandwritingStyle>;
  personalGlyphs?: PersonalGlyphBankData;
  seed?: string;
}

export function buildAnswerStrokes(
  answerText: string, equalsBounds: BBox, brush: BrushPreset, targetId: CanvasTargetId, layerId: LayerId,
  options?: BuildAnswerStrokesOptions,
): Stroke[] {
  const text = normalizeAnswerText(answerText);
  if ([...text].some((char) => !' {}'.includes(char) && !answerGlyphs[char])) return [];
  const style = options?.expressionStrokes || options?.style
    ? { ...analyzeLineHandwritingStyle(options.expressionStrokes ?? [], equalsBounds, brush), ...options.style }
    : undefined;
  const cap = style?.capHeight ?? capHeight(equalsBounds);
  const midY = style?.lineMidY ?? centerY(equalsBounds), top = midY - cap / 2;
  const spacing = style?.spacingRatio ?? .22;
  const pressure = style?.medianPressure ?? .65;
  const effectiveBrush = style ? { ...brush, size: style.brushSize } : brush;
  const renderGlyph = answerGlyphRenderer(options?.seed ?? text, style?.slantAngleDeg ?? 0, options?.personalGlyphs);
  const emptyBounds = strokeBounds({ brush: effectiveBrush, pointerType: 'pen', points: [{
    x: 0, y: 0, pressure, tiltX: 0, tiltY: 0, timestamp: 0,
  }] });
  const fractionSpacing = Math.max(cap * .22, width(emptyBounds) + cap * .02);
  let left = equalsBounds.maxX + cap * .26 - emptyBounds.minX;
  const now = Date.now();
  const strokes: Stroke[] = [];
  function draw(paths: AnswerPoint[][], xOffset: number, yOffset: number) {
    for (const path of paths) {
      // A straight built-in stroke still needs a midpoint to show the pressure ramp.
      const [first, last] = path;
      const samples = style && path.length === 2 && first.p === undefined
        ? [first, { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 }, last] : path;
      const points = samples.map(({ x, y, p }, i) => ({
        x: xOffset + x, y: yOffset + y,
        pressure: p !== undefined ? clamp(pressure * p, .12, .95)
          : style && samples.length > 1 ? pressure * (.82 + .18 * Math.sin(Math.PI * i / (samples.length - 1))) : pressure,
        tiltX: 0, tiltY: 0, timestamp: now + i,
      }));
      const stroke = { brush: { ...effectiveBrush }, points, pointerType: 'pen' as const };
      strokes.push({
        ...stroke, id: crypto.randomUUID(), targetId, layerId, bbox: strokeBounds(stroke),
        cluster_id: null, dirty: true, createdAt: now, updatedAt: now,
      });
    }
  }

  for (const term of splitAnswerTerms(text)) {
    const fraction = parseAnswerFraction(term);
    if (!fraction) {
      const line = layoutAnswerLine(term, cap, spacing, renderGlyph);
      draw(line.paths, left, top);
      left += line.advance;
      continue;
    }

    const sign = layoutAnswerLine(fraction.sign, cap, spacing, renderGlyph);
    if (sign.paths.length) {
      draw(sign.paths, left, top);
      left += Math.max(sign.advance, computePointsBBox(sign.paths.flat()).maxX + fractionSpacing);
    }

    const subCap = cap * .74;
    const subSpacing = Math.max(spacing * 1.15, .26);
    const numerator = layoutAnswerLine(fraction.numerator, subCap, subSpacing, renderGlyph);
    const denominator = layoutAnswerLine(fraction.denominator, subCap, subSpacing, renderGlyph);
    const numBounds = computePointsBBox(numerator.paths.flat());
    const denBounds = computePointsBBox(denominator.paths.flat());
    const barWidth = Math.max(width(numBounds), width(denBounds)) + subCap * .46;
    const barGap = Math.max(cap * .20, effectiveBrush.size * 1.35);
    const barCenter = left + barWidth / 2;
    draw(numerator.paths, barCenter - centerX(numBounds), midY - barGap - Math.max(subCap, numBounds.maxY));
    draw([[{ x: 0, y: 0 }, { x: barWidth / 2, y: 0 }, { x: barWidth, y: 0 }]], left, midY);
    draw(denominator.paths, barCenter - centerX(denBounds), midY + barGap - denBounds.minY);
    left += barWidth + Math.max(fractionSpacing, cap * (term.endsWith(' ') ? .52 : .22));
  }
  return strokes;
}
