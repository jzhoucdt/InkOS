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
