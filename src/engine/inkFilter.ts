import type { StrokePoint } from '../types/ink'

type ScreenSample = Pick<PointerEvent, 'clientX' | 'clientY' | 'timeStamp'>
export type PositionSample = { x: number; y: number; timestamp?: number }

export interface OneEuroOptions {
  minCutoff?: number
  beta?: number
  dCutoff?: number
  cornerAngleDeg?: number
  cornerBoost?: number
}

type MotionSample = Pick<PointerEvent, 'type' | 'clientX' | 'clientY' | 'pressure' | 'tiltX' | 'tiltY'>

export function filterCoalescedMicroNoise<T extends MotionSample>(samples: readonly T[]): T[] {
  const kept: T[] = []
  for (const sample of samples) {
    const previous = kept.at(-1)
    if (previous && sample.type === 'pointermove' && sample !== samples.at(-1) &&
      Math.hypot(sample.clientX - previous.clientX, sample.clientY - previous.clientY) < 0.35 &&
      Math.abs(sample.pressure - previous.pressure) < 0.015 &&
      Math.hypot(sample.tiltX - previous.tiltX, sample.tiltY - previous.tiltY) < 1) continue
    kept.push(sample)
  }
  return kept
}

export function appendStrokeContactPoint(
  points: StrokePoint[],
  event: Pick<PointerEvent, 'type'>,
  sample: () => StrokePoint,
): void {
  if (event.type !== 'pointerdown' && event.type !== 'pointermove') return
  const point = sample()
  const last = points.at(-1)
  if (!last || point.x !== last.x || point.y !== last.y || point.pressure !== last.pressure ||
    point.tiltX !== last.tiltX || point.tiltY !== last.tiltY || point.timestamp !== last.timestamp) points.push(point)
}

/** Validate a raw sample before projecting from screen pixels into target coordinates. */
export function isValidCoalescedPoint(
  point: ScreenSample,
  previous?: ScreenSample | null,
  mainEvent?: ScreenSample | null,
): boolean {
  const { clientX, clientY, timeStamp } = point
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return false

  const fromPrevious = previous ? Math.hypot(clientX - previous.clientX, clientY - previous.clientY) : 0
  const fromMain = mainEvent ? Math.hypot(clientX - mainEvent.clientX, clientY - mainEvent.clientY) : 0
  if (clientX === 0 && clientY === 0 && (fromPrevious > 24 || fromMain > 24)) return false
  if (previous && fromPrevious > 240 && Math.abs(timeStamp - previous.timeStamp) < 12) return false
  return !mainEvent || (fromPrevious <= 300 && fromMain <= 300)
}

export function sampleIntervalMs(previous: PositionSample, point: PositionSample): number {
  const elapsed = (point.timestamp ?? NaN) - (previous.timestamp ?? NaN)
  return elapsed > 0 && elapsed <= 100 ? elapsed : 8
}

function alpha(cutoff: number, elapsed: number): number {
  const frequency = 2 * Math.PI * cutoff * elapsed
  return frequency / (frequency + 1)
}

const cornerCosine = Math.cos(42 * Math.PI / 180)

/** Number of samples retained on either side of a macro-corner lookahead. */
export const MACRO_CORNER_LOOKAHEAD = 8

export interface MacroCornerOptions {
  /** Minimum accumulated arc length used to form each macro chord. */
  minArc?: number
  /** Minimum incoming and outgoing chord length required for a corner. */
  minChord?: number
  /** Maximum number of samples walked in either direction. */
  maxSteps?: number
  /** Cosine threshold below which a point is considered a corner. */
  threshold?: number
}

function pointDistance(a: PositionSample, b: PositionSample): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function macroCornerVectors(
  points: readonly PositionSample[],
  index: number,
  options: Omit<MacroCornerOptions, 'threshold'> = {},
): { cosine: number; cross: number } {
  const minArc = Math.max(0, options.minArc ?? 6)
  const minChord = Math.max(0, options.minChord ?? 4.5)
  const maxSteps = Math.max(1, Math.floor(options.maxSteps ?? 6))
  if (index <= 0 || index >= points.length - 1) return { cosine: 1, cross: 0 }

  let backIndex = index
  let backArc = 0
  for (let step = 0; step < maxSteps && backIndex > 0 && backArc < minArc; step += 1) {
    backArc += pointDistance(points[backIndex], points[backIndex - 1])
    backIndex -= 1
  }

  let forwardIndex = index
  let forwardArc = 0
  for (let step = 0; step < maxSteps && forwardIndex < points.length - 1 && forwardArc < minArc; step += 1) {
    forwardArc += pointDistance(points[forwardIndex], points[forwardIndex + 1])
    forwardIndex += 1
  }

  const backX = points[index].x - points[backIndex].x
  const backY = points[index].y - points[backIndex].y
  const forwardX = points[forwardIndex].x - points[index].x
  const forwardY = points[forwardIndex].y - points[index].y
  const backLength = Math.hypot(backX, backY)
  const forwardLength = Math.hypot(forwardX, forwardY)
  if (backLength < minChord || forwardLength < minChord) return { cosine: 1, cross: 0 }
  if (backArc > 0 && backLength / backArc < 0.82) return { cosine: 1, cross: 0 }
  if (forwardArc > 0 && forwardLength / forwardArc < 0.82) return { cosine: 1, cross: 0 }
  const norm = backLength * forwardLength
  return {
    cosine: (backX * forwardX + backY * forwardY) / norm,
    cross: (backX * forwardY - backY * forwardX) / norm,
  }
}

/**
 * Compute the cosine between macro-scale incoming and outgoing chords at an
 * index. Short pixel-grid steps are skipped until a useful arc length has
 * accumulated, which keeps quantization jitter from being mistaken for a
 * stroke fold.
 */
export function macroCornerCosine(
  points: readonly PositionSample[],
  index: number,
  options: Omit<MacroCornerOptions, 'threshold'> = {},
): number {
  return macroCornerVectors(points, index, options).cosine
}

/** Detect macro-scale folds, suppressing adjacent detections and alternating sawtooth noise. */
export function detectMacroCorners(
  points: readonly PositionSample[],
  options: MacroCornerOptions = {},
): number[] {
  const corners = Array<number>(points.length).fill(0)
  if (points.length < 3) return corners
  const threshold = options.threshold ?? 0.55
  const metrics = points.map((_, index) => macroCornerVectors(points, index, options))
  const isAlternating = (a: number, b: number) =>
    a > 0 && a < points.length - 1 && b > 0 && b < points.length - 1 &&
    metrics[a].cosine <= threshold && metrics[b].cosine <= threshold &&
    metrics[a].cross * metrics[b].cross < 0

  for (let index = 1; index < points.length - 1; index += 1) {
    const { cosine } = metrics[index]
    if (cosine > threshold) continue
    // Reject purely local alternating sawtooth zigzags (e.g. coarse periodic noise)
    // while keeping genuine isolated folds and 2-turn hairpins intact.
    if ((isAlternating(index - 1, index) && isAlternating(index, index + 1)) ||
      (isAlternating(index, index + 1) && isAlternating(index + 1, index + 2)) ||
      (isAlternating(index - 2, index - 1) && isAlternating(index - 1, index))) {
      continue
    }
    // Lower cosine means a sharper fold. Ties are assigned to the first
    // sample in a plateau so quantized corners still yield one apex marker.
    if (cosine < metrics[index - 1].cosine && cosine <= metrics[index + 1].cosine) corners[index] = 1
  }
  return corners
}

export function isInkCorner(start: PositionSample, middle: PositionSample, end: PositionSample,
  threshold = cornerCosine): boolean {
  const dx = middle.x - start.x
  const dy = middle.y - start.y
  const nextX = end.x - middle.x
  const nextY = end.y - middle.y
  const before = dx * dx + dy * dy
  const after = nextX * nextX + nextY * nextY
  return Math.min(before, after) >= 1 && dx * nextX + dy * nextY <= threshold * Math.sqrt(before * after) &&
    (dx + nextX) ** 2 + (dy + nextY) ** 2 >= 1
}

/** Filter positions with a cutoff that rises with pen speed. Sensor samples pass through unchanged. */
export class OneEuroFilter {
  private beforePrevious?: PositionSample
  private previous?: PositionSample
  private position?: PositionSample
  private velocityX = 0
  private velocityY = 0
  private readonly options: Required<OneEuroOptions>
  private readonly cornerThreshold: number
  private readonly smoothing: number

  constructor(smoothing = 0.5, options: OneEuroOptions = {}) {
    this.smoothing = Math.min(1, Math.max(0, smoothing))
    this.options = {
      minCutoff: options.minCutoff ?? 1.6 - this.smoothing * 0.85,
      beta: options.beta ?? 0.035,
      dCutoff: options.dCutoff ?? 4,
      cornerAngleDeg: options.cornerAngleDeg ?? 42,
      cornerBoost: options.cornerBoost ?? 12,
    }
    this.cornerThreshold = Math.cos(this.options.cornerAngleDeg * Math.PI / 180)
  }

  clone(): OneEuroFilter {
    return Object.assign(new OneEuroFilter(this.smoothing, this.options), this)
  }

  isCorner(start: PositionSample, middle: PositionSample, end: PositionSample): boolean {
    return this.options.cornerBoost > 0 && isInkCorner(start, middle, end, this.cornerThreshold)
  }

  centeredWeight(start: PositionSample, middle: PositionSample, end: PositionSample): number {
    const before = sampleIntervalMs(start, middle) / 1000
    const after = sampleIntervalMs(middle, end) / 1000
    const elapsed = (before + after) / 2
    const derivative = alpha(this.options.dCutoff, elapsed)
    const dx = (middle.x - start.x) / before + (end.x - middle.x) / after
    const dy = (middle.y - start.y) / before + (end.y - middle.y) / after
    const cutoff = this.options.minCutoff + this.options.beta * derivative * Math.hypot(dx, dy) / 2
    return this.smoothing * (1 - alpha(cutoff, elapsed)) / 2
  }

  filter<T extends PositionSample>(point: T): T {
    if (!this.smoothing) return point
    if (!this.previous || !this.position) {
      this.previous = this.position = point
      return point
    }

    const elapsed = sampleIntervalMs(this.previous, point) / 1000
    const velocityAlpha = alpha(this.options.dCutoff, elapsed)
    this.velocityX += velocityAlpha * ((point.x - this.previous.x) / elapsed - this.velocityX)
    this.velocityY += velocityAlpha * ((point.y - this.previous.y) / elapsed - this.velocityY)

    const corner = this.beforePrevious && this.isCorner(this.beforePrevious, this.previous, point)
    const cutoff = (this.options.minCutoff + this.options.beta * Math.hypot(this.velocityX, this.velocityY)) *
      (corner ? 1 + this.options.cornerBoost : 1)
    const positionAlpha = alpha(cutoff, elapsed)
    const filtered = {
      ...point,
      x: this.position.x + positionAlpha * (point.x - this.position.x),
      y: this.position.y + positionAlpha * (point.y - this.position.y),
    }
    this.beforePrevious = this.previous
    this.previous = point
    this.position = filtered
    return filtered
  }
}

export function filterPointsWithOneEuro<T extends PositionSample>(
  points: readonly T[], smoothing: number, options?: OneEuroOptions,
): T[] {
  if (smoothing <= 0 || points.length < 3) return points.slice()
  const filter = new OneEuroFilter(smoothing, options)
  return points.map((point, index) => {
    const filtered = filter.filter(point)
    return index === points.length - 1 || (index > 0 && filter.isCorner(points[index - 1], point, points[index + 1]))
      ? point : filtered
  })
}
