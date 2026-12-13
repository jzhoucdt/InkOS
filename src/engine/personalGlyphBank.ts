import { inkDb } from '../db/inkDb';
import type { BBox, Stroke, StrokePoint } from '../types/ink';
import { answerGlyphs } from './handwrittenGlyphs';
import { hasStackedMath, segmentExpressionStrokes } from './handwrittenMath';
import { computePointsBBox } from './spatialIndex';

export const PERSONAL_GLYPH_CHARS = [...'0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+-().'] as readonly string[];
export const PERSONAL_GLYPH_BANK_KEY = 'personal-glyph-bank-v1';
export const MAX_SAMPLES_PER_GLYPH = 6;

const glyphChars = new Set(PERSONAL_GLYPH_CHARS);
const alignmentChars = new Set([...glyphChars, '*', '/']);
const maxPointsPerPath = 36;
const maxAdvanceWidth = 3.2;

export interface PersonalGlyphPoint {
  x: number;
  y: number;
  p: number;
}

export interface PersonalGlyphSample {
  id: string;
  paths: PersonalGlyphPoint[][];
  advanceWidth: number;
  slantDeg: number;
  createdAt: number;
  source: 'auto' | 'manual';
}

export type PersonalGlyphBankData = Record<string, PersonalGlyphSample[]>;

interface GlyphCapture {
  char: string;
  sample: PersonalGlyphSample;
}

const width = (box: BBox) => box.maxX - box.minX;
const height = (box: BBox) => box.maxY - box.minY;
const midX = (box: BBox) => box.minX + width(box) / 2;
const midY = (box: BBox) => box.minY + height(box) / 2;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2;
}

const canonicalBoxes = new Map(Object.entries(answerGlyphs).map(([char, paths]) => {
  const box = computePointsBBox(paths.flatMap((path) => path.map(([x, y]) => ({ x, y }))));
  // Round the templates' hand-drawn variation around the common writing guides.
  const minY = box.minY < .03 ? 0 : Math.abs(box.minY - .42) <= .025 ? .42 : box.minY;
  const maxY = Math.abs(box.maxY - 1) <= .025 ? 1 : box.maxY;
  return [char, { ...box, minY, maxY }] as const;
}));

export function getPersonalGlyphVerticalBounds(char: string): { minY: number; maxY: number } {
  if (char === '.') return { minY: .96, maxY: .96 };
  const { minY = 0, maxY = 1 } = canonicalBoxes.get(char) ?? {};
  return { minY, maxY };
}

function validInkStroke(stroke: Stroke): boolean {
  return !stroke.snappedShape && stroke.brush.kind !== 'eraser' && stroke.brush.kind !== 'highlighter'
    && stroke.points.length > 0 && stroke.points.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y));
}

function estimateSlant(paths: readonly PersonalGlyphPoint[][], glyphHeight: number): number {
  const spans = paths.flatMap((path) => {
    let top = path[0], bottom = path[0];
    for (const point of path) {
      if (point.y < top.y) top = point;
      if (point.y > bottom.y) bottom = point;
    }
    const dy = bottom.y - top.y, dx = top.x - bottom.x;
    if (dy < Math.max(.1, glyphHeight * .4) || Math.abs(dx) > dy * .55) return [];
    return [{ angle: Math.atan2(dx, dy) * 180 / Math.PI, weight: dy }];
  }).sort((a, b) => a.angle - b.angle);
  let half = spans.reduce((sum, span) => sum + span.weight, 0) / 2;
  for (const { angle, weight } of spans) {
    half -= weight;
    if (half <= 0) return clamp(angle, -18, 18);
  }
  return 0;
}

function simplifyPath(path: PersonalGlyphPoint[]): PersonalGlyphPoint[] {
  if (path.length <= maxPointsPerPath) return path;
  const extrema = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  for (let i = 1; i < path.length; i += 1) {
    if (path[i].x < path[extrema.minX].x) extrema.minX = i;
    if (path[i].x > path[extrema.maxX].x) extrema.maxX = i;
    if (path[i].y < path[extrema.minY].y) extrema.minY = i;
    if (path[i].y > path[extrema.maxY].y) extrema.maxY = i;
  }
  // Retain geometric extrema and refine the worst remaining corner or pressure change first.
  const keep = [...new Set([0, ...Object.values(extrema), path.length - 1])].sort((a, b) => a - b);
  while (keep.length < maxPointsPerPath) {
    let worst = -1, insertAt = 0, largestError = .001 ** 2;
    for (let j = 1; j < keep.length; j += 1) {
      const start = keep[j - 1], end = keep[j];
      const a = path[start], b = path[end];
      const dx = b.x - a.x, dy = b.y - a.y, squaredLength = dx * dx + dy * dy;
      for (let i = start + 1; i < end; i += 1) {
        const point = path[i];
        const t = squaredLength > 0 ? clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / squaredLength, 0, 1)
          : (i - start) / (end - start);
        const error = (point.x - a.x - t * dx) ** 2 + (point.y - a.y - t * dy) ** 2
          + ((point.p - a.p - t * (b.p - a.p)) * .035) ** 2;
        if (error > largestError) {
          worst = i;
          insertAt = j;
          largestError = error;
        }
      }
    }
    if (worst < 0) break;
    keep.splice(insertAt, 0, worst);
  }
  return keep.map((index) => path[index]);
}

function normalizedPressure(point: StrokePoint, samplePressure: number): number {
  return point.pressure > 0 && Number.isFinite(point.pressure) ? clamp(point.pressure / samplePressure, .45, 1.55) : 1;
}

// A narrow handwritten stem can be perfectly vertical, just as a minus can be perfectly horizontal.
const narrowGlyphs = new Set('1ijlI()');

export function normalizeStrokesToPersonalGlyph(
  char: string, strokes: readonly Stroke[], source: PersonalGlyphSample['source'] = 'manual',
): PersonalGlyphSample | null {
  if (!glyphChars.has(char) || strokes.length === 0 || !strokes.every(validInkStroke)) return null;
  const points = strokes.flatMap((stroke) => stroke.points);
  const box = computePointsBBox(points);
  const w = width(box), h = height(box);
  if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
  const vertical = getPersonalGlyphVerticalBounds(char);
  let scale: number, originY: number, offsetY: number;
  if (char === '.') {
    if (strokes.length !== 1) return null;
    scale = Math.max(w, h) > 0 ? .08 / Math.max(w, h) : 1;
    originY = midY(box);
    offsetY = vertical.minY;
  } else if (char === '-') {
    if (w <= 0 || h > w * .32) return null;
    scale = width(canonicalBoxes.get(char)!) / w;
    originY = midY(box);
    offsetY = vertical.minY;
  } else {
    if (h <= 0 || w > h * 3.2 || (!narrowGlyphs.has(char) && w < h * .07)) return null;
    scale = (vertical.maxY - vertical.minY) / h;
    originY = box.minY;
    offsetY = vertical.minY;
  }
  const pressures = points.map((point) => point.pressure).filter((pressure) => pressure > 0 && Number.isFinite(pressure));
  const samplePressure = pressures.length ? median(pressures) : .55;
  const paths = strokes.map((stroke) => stroke.points.map((point) => ({
    x: (point.x - box.minX) * scale,
    y: offsetY + (point.y - originY) * scale,
    p: normalizedPressure(point, samplePressure),
  })));
  if (!paths.every((path) => path.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)))) return null;
  return {
    id: crypto.randomUUID(),
    paths: paths.map(simplifyPath),
    advanceWidth: clamp(w * scale + .035, char === '.' ? .18 : .12, maxAdvanceWidth),
    slantDeg: estimateSlant(paths, vertical.maxY - vertical.minY),
    createdAt: Date.now(),
    source,
  };
}

export function appendGlyphSampleToBank(bank: PersonalGlyphBankData, char: string, sample: PersonalGlyphSample): PersonalGlyphBankData {
  if (!glyphChars.has(char)) return bank;
  const samples = (bank[char] ?? []).filter(({ id }) => id !== sample.id);
  return { ...bank, [char]: [...samples, sample].slice(-MAX_SAMPLES_PER_GLYPH) };
}

const linearCommands: Readonly<Record<string, string>> = {
  sin: 'sin', cos: 'cos', tan: 'tan', ln: 'ln', log: 'log', exp: 'exp', times: '*', cdot: '*', div: '/',
};

function safeAlignmentChars(expression: string): string[] {
  const normalized = expression.replace(/\\([a-z]+)/gi, (token, command: string) =>
    Object.hasOwn(linearCommands, command) ? linearCommands[command] : token)
    .replace(/[\u00d7\u00b7\u22c5]/g, '*').replace(/\u00f7/g, '/').replace(/\u2212/g, '-')
    .replace(/\s+/g, '').replace(/=$/, '');
  const chars = [...normalized];
  return chars.every((char) => alignmentChars.has(char)) ? chars : [];
}

type CharacterGroup = ReturnType<typeof segmentExpressionStrokes>['groups'][number];

function inkLength(group: CharacterGroup): number {
  return group.paths.reduce((total, path) => total + path.reduce((length, point, index) => {
    const previous = path[index - 1];
    return previous ? length + Math.hypot(point.x - previous.x, point.y - previous.y) : length;
  }, 0), 0);
}

function reasonableGlyph(char: string, group: CharacterGroup, cap: number): boolean {
  const w = width(group.box), h = height(group.box), count = group.strokes.length;
  if (count < 1 || count > 4 || inkLength(group) > (w + h) * 4.5) return false;
  if (char === '.') return count === 1 && Math.max(w, h) <= cap * .19;
  if (char === '-') return count === 1 && w >= cap * .15 && w <= cap * 1.25 && h <= w * .32;
  const { minY, maxY } = getPersonalGlyphVerticalBounds(char);
  const expectedHeight = (maxY - minY) * cap;
  if (h < expectedHeight * .54 || h > expectedHeight * 1.65 || w > cap * 1.55 || w > h * 2.4) return false;
  if (char === '/') return count === 1 ? w >= h * .19 : count === 3 && w >= h * .5;
  if (char === '*' || char === '+') return w >= h * .38 && w >= cap * .16;
  if (char === 'i' || char === 'j') {
    const boxes = group.paths.map((path) => computePointsBBox(path));
    if (!boxes.some((dot) => Math.max(width(dot), height(dot)) < cap * .19 && dot.maxY < midY(group.box))) return false;
  }
  return narrowGlyphs.has(char) || w >= h * .12;
}

export function extractSafeGlyphSamplesFromExpression(expression: string, expressionStrokes: readonly Stroke[]): GlyphCapture[] {
  const chars = safeAlignmentChars(expression);
  if (chars.length === 0 || !expressionStrokes.every(validInkStroke)) return [];
  const segmentation = segmentExpressionStrokes(expressionStrokes);
  const { groups } = segmentation;
  if (groups.length !== chars.length || hasStackedMath(segmentation)) return [];

  const slots = groups.map((group, index) => ({ group, char: chars[index], ...getPersonalGlyphVerticalBounds(chars[index]) }));
  const heights = slots.flatMap(({ group, minY, maxY }) => maxY > minY ? [height(group.box) / (maxY - minY)] : []);
  const cap = heights.length ? median(heights) : 0;
  if (!Number.isFinite(cap) || cap <= 0) return [];

  const origins = slots.map(({ group, minY, maxY }) => midY(group.box) - (minY + maxY) * cap / 2);
  const lineTop = median([...origins]);
  if (slots.some(({ group, char }, index) => (index > 0 && midX(group.box) <= midX(groups[index - 1].box))
    || Math.abs(origins[index] - lineTop) > cap * .32 || height(group.box) > cap * 1.8 || width(group.box) > cap * 1.8
    || (!glyphChars.has(char) && !reasonableGlyph(char, group, cap)))) return [];

  return slots.flatMap(({ group, char }) => {
    if (!glyphChars.has(char) || !reasonableGlyph(char, group, cap)) return [];
    const sample = normalizeStrokesToPersonalGlyph(char, group.strokes, 'auto');
    return sample ? [{ char, sample }] : [];
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const inRange = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && value >= min && value <= max;

function validSample(value: unknown): value is PersonalGlyphSample {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0
    && (value.source === 'auto' || value.source === 'manual')
    && inRange(value.createdAt, 0, Number.MAX_SAFE_INTEGER) && inRange(value.slantDeg, -18, 18)
    && inRange(value.advanceWidth, .12, maxAdvanceWidth)
    && Array.isArray(value.paths) && value.paths.length > 0 && value.paths.every((path: unknown) =>
      Array.isArray(path) && path.length > 0 && path.length <= maxPointsPerPath && path.every((point: unknown) =>
        isRecord(point) && inRange(point.x, 0, maxAdvanceWidth) && inRange(point.y, -.25, 1.5) && inRange(point.p, .45, 1.55)));
}

function sanitizeBank(value: unknown): PersonalGlyphBankData {
  if (!isRecord(value)) return {};
  const bank: PersonalGlyphBankData = {};
  for (const char of PERSONAL_GLYPH_CHARS) {
    if (!Object.hasOwn(value, char)) continue;
    const stored = value[char];
    if (!Array.isArray(stored)) continue;
    const byId = new Map(stored.filter(validSample).map((sample) => [sample.id, sample]));
    if (byId.size) bank[char] = [...byId.values()].slice(-MAX_SAMPLES_PER_GLYPH);
  }
  return bank;
}

let cache: PersonalGlyphBankData = {};
let pending = Promise.resolve();
const listeners = new Set<() => void>();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const operation = pending.then(work);
  pending = operation.then(() => undefined, () => undefined);
  return operation;
}

function updateCache(bank: PersonalGlyphBankData): PersonalGlyphBankData {
  cache = bank;
  for (const listener of listeners) listener();
  return cache;
}

export function getCachedPersonalGlyphBank(): PersonalGlyphBankData {
  return cache;
}

export function subscribePersonalGlyphBank(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function loadPersonalGlyphBank(): Promise<PersonalGlyphBankData> {
  return enqueue(async () => {
    if (!globalThis.indexedDB) return cache;
    const bank = await inkDb.kv.get(PERSONAL_GLYPH_BANK_KEY).then((row) => sanitizeBank(row?.value), () => cache);
    return updateCache(bank);
  });
}

async function persistBankEdit(edit: (bank: PersonalGlyphBankData) => PersonalGlyphBankData): Promise<void> {
  const next = await inkDb.transaction('rw', inkDb.kv, async () => {
    const row = await inkDb.kv.get(PERSONAL_GLYPH_BANK_KEY);
    const bank = edit(sanitizeBank(row?.value));
    await inkDb.kv.put({ key: PERSONAL_GLYPH_BANK_KEY, value: bank });
    return bank;
  });
  updateCache(next);
}

export function savePersonalGlyphBank(bank: PersonalGlyphBankData): Promise<void> {
  return enqueue(() => persistBankEdit(() => sanitizeBank(bank)));
}

async function persistSamples(samples: readonly GlyphCapture[]): Promise<void> {
  const valid = samples.filter(({ char, sample }) => glyphChars.has(char) && validSample(sample));
  if (!valid.length) return;
  await persistBankEdit((bank) => valid.reduce((next, { char, sample }) => appendGlyphSampleToBank(next, char, sample), bank));
}

export function recordPersonalGlyphSamples(samples: readonly GlyphCapture[]): Promise<void> {
  return enqueue(() => persistSamples(samples));
}

export async function recordPersonalGlyphFromStrokes(
  char: string, strokes: readonly Stroke[], source: PersonalGlyphSample['source'],
): Promise<PersonalGlyphSample | null> {
  const sample = normalizeStrokesToPersonalGlyph(char, strokes, source);
  if (sample) await recordPersonalGlyphSamples([{ char, sample }]);
  return sample;
}

export function deletePersonalGlyph(char: string): Promise<void> {
  return enqueue(() => persistBankEdit((bank) => {
    delete bank[char];
    return bank;
  }));
}

export function deletePersonalGlyphSample(char: string, sampleId: string): Promise<void> {
  return enqueue(() => persistBankEdit((bank) => {
    if (!glyphChars.has(char)) return bank;
    const remaining = bank[char]?.filter((sample) => sample.id !== sampleId);
    if (remaining?.length) bank[char] = remaining;
    else delete bank[char];
    return bank;
  }));
}

export function clearPersonalGlyphBank(): Promise<void> {
  return savePersonalGlyphBank({});
}

export function learnHandwritingFromAcceptedMath(expression: string, expressionStrokes: readonly Stroke[]): Promise<void> {
  return enqueue(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await persistSamples(extractSafeGlyphSamplesFromExpression(expression, expressionStrokes));
  });
}
