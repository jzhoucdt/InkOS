import { getStroke } from 'perfect-freehand'
import type { BrushKind, BrushPreset, Stroke, StrokePoint } from '../types/ink'
import { isInkCorner, OneEuroFilter, sampleIntervalMs } from './inkFilter'

const thinningByBrush: Record<BrushKind, number> = {
  gel: 0.35,
  ballpoint: 0.12,
  fountain: 0.78,
  pencil: 0.62,
  highlighter: 0,
  engineering: 0,
  neon: 0,
  eraser: 0,
}

const fountainSizeMultiplier = 1.45
const fountainDotMinPressure = 0.35
export const rulerSmoothingThreshold = 0.999

const writingProfiles = {
  fountain: { coupling: .13, entry: [2.5, 18, .25], exit: [3.5, 24, .25] },
  gel: { coupling: .09, entry: [1.45, 11, .18], exit: [2.2, 16, .24] },
  ballpoint: { coupling: .055, entry: [1, 8, .14], exit: [1.65, 12, .18] },
} as const

export function isWritingBrush(kind: BrushKind): kind is keyof typeof writingProfiles {
  return kind === 'fountain' || kind === 'gel' || kind === 'ballpoint'
}

export function activeRulerSnap({ brush, rulerSnap }: Pick<Stroke, 'brush' | 'rulerSnap'>): Stroke['rulerSnap'] {
  return brush.smoothing >= rulerSmoothingThreshold ? rulerSnap : undefined
}

/** Recognize browser and driver pressure placeholders before enabling velocity simulation. */
export function resolveSimulatePressure(
  points: readonly Pick<StrokePoint, 'pressure'>[],
  pointerType?: Stroke['pointerType'],
): boolean {
  if (pointerType === 'mouse') return true
  if (pointerType === 'pen' && points.length < 6) return false
  return points.every(({ pressure }) => pressure === 0 || pressure === 0.5)
}

function clampUnit(value: number): number {
  return Number.isNaN(value) ? 0 : Math.min(1, Math.max(0, value))
}

/** A gamma below one makes light pressure stronger. */
export function applyPressureCurve(rawPressure: number, gamma: number): number {
  const exponent = Number.isFinite(gamma) && gamma > 0 ? gamma : 1
  return clampUnit(rawPressure) ** exponent
}

/** Pointer Events tilt values are in degrees. */
export function computeTiltWidthMultiplier(
  brushKind: BrushKind,
  tiltX: number,
  tiltY: number,
): { widthScale: number; opacityScale: number; isSideShading: boolean } {
  const tilt = clampUnit(Math.hypot(tiltX, tiltY) / 90)

  if (brushKind === 'pencil') {
    const shading = clampUnit((tilt - 0.5) * 2)
    return { widthScale: 1 + shading * 1.8, opacityScale: 1 - shading * 0.45, isSideShading: shading > 0 }
  }

  if (brushKind === 'fountain') {
    return { widthScale: 1 + tilt * 0.5, opacityScale: 1, isSideShading: false }
  }

  return { widthScale: 1, opacityScale: 1, isSideShading: false }
}

/** Conservative radius for bounds and spatial queries across pressure and tilt. */
export function maximumStrokeRadius(brush: BrushPreset): number {
  if (brush.kind === 'neon') return brush.size * 7
  const tiltWidth = computeTiltWidthMultiplier(brush.kind, 90, 0).widthScale
  const sizeMultiplier = brush.kind === 'fountain' ? fountainSizeMultiplier : 1
  return brush.size * sizeMultiplier * tiltWidth * (0.5 + thinningByBrush[brush.kind] / 2)
}

function localSmoothing(smoothing: number): { passes: number; weight: number } {
  const gentle = Math.min(smoothing / 0.25, 1)
  const strong = clampUnit((smoothing - 0.25) / 0.5)
  return { passes: 1 + gentle + 18 * strong, weight: 0.26 * gentle + 0.09 * strong }
}

export function localSmoothingRadius(smoothing: number): number {
  return Math.ceil(localSmoothing(smoothing).passes) + 2
}

/** Smooth only positions, keeping the raw samples available for subsequent edits. */
export function smoothPoints(points: StrokePoint[], smoothing: number, rulerSnap?: Stroke['rulerSnap'],
  adaptive = true): StrokePoint[] {
  const s = clampUnit(smoothing)
  const last = points.length - 1
  const ruler = s >= rulerSmoothingThreshold
  const snap = ruler ? rulerSnap : undefined
  if (last < 1 || (last === 1 && !snap) || s === 0) return points.slice()

  const smoothed = points.map((point, index) => index === 0 || index === last ? point : { ...point })
  if (!ruler) {
    const { passes, weight } = localSmoothing(s)
    const corners = adaptive ? new Uint8Array(points.length) : undefined
    if (corners) {
      const filter = new OneEuroFilter(s)
      for (let index = 1; index < last; index++) {
        const previous = points[index - 1]
        const point = smoothed[index]
        const next = points[index + 1]
        if (filter.isCorner(previous, point, next) &&
          isInkCorner(points[Math.max(0, index - 2)], point, points[Math.min(last, index + 2)], .6)) {
          corners[index] = 1
          continue
        }
        const amount = filter.centeredWeight(previous, point, next) / 2
        point.x += ((previous.x - point.x) + (next.x - point.x)) * amount
        point.y += ((previous.y - point.y) + (next.y - point.y)) * amount
      }
    }
    // A fractional final pass keeps the adjustment continuous as the slider moves.
    for (let pass = 0; pass < passes; pass++) {
      const amount = weight * Math.min(1, passes - pass)
      let { x: previousX, y: previousY } = smoothed[0]
      for (let index = 1; index < last; index++) {
        const point = smoothed[index]
        const { x, y } = point
        const next = smoothed[index + 1]
        if (!corners?.[index]) {
          point.x += ((previousX - x) + (next.x - x)) * amount / 2
          point.y += ((previousY - y) + (next.y - y)) * amount / 2
        }
        previousX = x
        previousY = y
      }
    }
  }
  if (s <= 0.75) return smoothed

  const cumulative = new Float64Array(points.length)
  for (let index = 1; index <= last; index++) {
    const point = points[index]
    const previous = points[index - 1]
    cumulative[index] = cumulative[index - 1] + Math.hypot(point.x - previous.x, point.y - previous.y)
  }
  const totalDistance = cumulative[last]
  const start = snap?.start ?? points[0]
  const end = snap?.end ?? points[last]
  if (snap) {
    smoothed[0] = { ...points[0], x: start.x, y: start.y }
    smoothed[last] = { ...points[last], x: end.x, y: end.y }
  }
  const t = (s - 0.75) / 0.25
  const blend = t * t * (3 - 2 * t)
  for (let index = 1; index < last; index++) {
    const u = totalDistance === 0 ? index / last : cumulative[index] / totalDistance
    const x = start.x + (end.x - start.x) * u
    const y = start.y + (end.y - start.y) * u
    const point = smoothed[index]
    point.x = ruler ? x : point.x + (x - point.x) * blend
    point.y = ruler ? y : point.y + (y - point.y) * blend
  }
  return smoothed
}

/** Each local smoothing pass propagates a sample change by at most one neighbor. */
export function appendSmoothedPoints(points: StrokePoint[], smoothing: number, previous: StrokePoint[],
  adaptive = true): StrokePoint[] {
  const radius = localSmoothingRadius(smoothing)
  const firstChanged = previous.length - radius
  const firstSample = firstChanged - radius
  if (firstSample <= 0 || smoothing > .75) return smoothPoints(points, smoothing, undefined, adaptive)
  const tail = smoothPoints(points.slice(firstSample), smoothing, undefined, adaptive)
  return previous.slice(0, firstChanged).concat(tail.slice(radius))
}

function outlineSmoothing(s: number): { streamline: number; smoothing: number } {
  if (s <= 0.25) {
    const t = s / 0.25
    return { streamline: 0.24 * t, smoothing: 0.08 + 0.20 * t }
  }
  if (s <= 0.75) {
    const t = (s - 0.25) / 0.5
    return { streamline: 0.24 + 0.28 * t, smoothing: 0.28 + 0.34 * t }
  }
  if (s >= rulerSmoothingThreshold) return { streamline: 0, smoothing: 0.08 }
  const t = (s - 0.75) / 0.25
  const blend = t * t * (3 - 2 * t)
  return { streamline: 0.52 * (1 - blend), smoothing: 0.62 - 0.50 * blend }
}

function smoothStep(value: number): number {
  return value * value * (3 - 2 * value)
}

function taperDistance(limits: readonly number[], size: number, length: number, ramp: number): number {
  const [widths, maximum, fraction] = limits
  return Math.min(size * widths, maximum, length * fraction) * ramp
}

function entryEasing(value: number): number {
  return value * (2 - value)
}

function exitEasing(value: number): number {
  return value * (1.5 - .5 * value)
}

function writingMotion(points: StrokePoint[]): { length: number; speeds: Float64Array } {
  const speeds = new Float64Array(points.length)
  let length = 0
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1]
    const point = points[index]
    const distance = Math.hypot(point.x - previous.x, point.y - previous.y)
    length += distance
    const elapsed = sampleIntervalMs(previous, point)
    const speed = distance / elapsed
    if (index === 1) speeds[0] = speed
    speeds[index] = speeds[index - 1] + (speed - speeds[index - 1]) * (elapsed / (elapsed + 12))
  }
  return { length, speeds }
}

function writingPressure(pressure: number, speed: number, strength: number, simulated: boolean): number {
  const response = (.35 - speed) / (.35 + speed)
  if (simulated) return .5 + response * strength * 2.5
  const curved = pressure + .5 * (smoothStep(pressure) - pressure)
  return clampUnit(curved + response * strength * 4 * curved * (1 - curved))
}

function splineTangent(previous: number[], current: number[], next: number[], before: number, after: number,
  column: number): number {
  const incoming = (current[column] - previous[column]) / before
  const outgoing = (next[column] - current[column]) / after
  return (incoming * after + outgoing * before) / (before + after)
}

function subdivideWritingSamples(samples: number[][], points: StrokePoint[]): number[][] {
  const last = samples.length - 1
  const knots = new Float64Array(samples.length)
  const turns = new Uint8Array(samples.length)
  for (let index = 1; index <= last; index++) {
    const point = points[index]
    const previous = points[index - 1]
    knots[index] = Math.sqrt(Math.hypot(point.x - previous.x, point.y - previous.y))
    if (index < last && isInkCorner(previous, point, points[index + 1], .98)) {
      turns[index] = isInkCorner(previous, point, points[index + 1], .5) ? 2 : 1
    }
  }
  const result = [samples[0]]
  for (let index = 1; index <= last; index++) {
    const start = samples[index - 1]
    const end = samples[index]
    const span = knots[index]
    const length = span * span
    const curved = turns[index - 1] || turns[index]
    if (length > 3 || (curved && length > .75)) {
      const count = Math.min(16, Math.max(2, Math.ceil(length / (curved ? 1.25 : 2))))
      const before = knots[index - 1]
      const after = knots[index + 1]
      const entry = start.map((value, column) => before && turns[index - 1] !== 2
        ? span * splineTangent(samples[index - 2], start, end, before, span, column) : end[column] - value)
      const exit = end.map((value, column) => after && turns[index] !== 2
        ? span * splineTangent(start, end, samples[index + 1], span, after, column) : value - start[column])
      for (let step = 1; step < count; step++) {
        const ratio = step / count
        const blend = smoothStep(ratio)
        result.push(start.map((value, column) => {
          const target = end[column]
          const interpolated = value + (target - value) * blend + ratio * (1 - ratio) *
            ((1 - ratio) * entry[column] - ratio * exit[column])
          if (column === 2) {
            return Math.max(Math.min(value, target), Math.min(Math.max(value, target), interpolated))
          }
          return interpolated
        }))
      }
    }
    result.push(end)
  }
  return result
}

/** Build a closed polygon with pressure and the brush's mean tilt width. */
export function buildStrokeOutline(
  points: StrokePoint[],
  brush: BrushPreset,
  pressureGamma: number,
  options?: { pointerType?: Stroke['pointerType']; pressureSamples?: readonly Pick<StrokePoint, 'pressure'>[]; isFinal?: boolean },
): number[][] {
  if (points.length === 0 || !Number.isFinite(brush.size) || brush.size <= 0) return []

  const totalWidth = points.reduce(
    (sum, point) => sum + computeTiltWidthMultiplier(brush.kind, point.tiltX, point.tiltY).widthScale,
    0,
  )
  const fountain = brush.kind === 'fountain'
  const highlighter = brush.kind === 'highlighter'
  const smoothing = clampUnit(brush.smoothing)

  const profile = isWritingBrush(brush.kind) ? writingProfiles[brush.kind] : undefined
  const motion = profile ? writingMotion(points) : undefined
  const totalLength = motion?.length ?? 0
  const simulate = resolveSimulatePressure(options?.pressureSamples ?? points, options?.pointerType)
  const isShortFountainDot = options?.isFinal !== false && fountain && totalLength < brush.size * 2.5
  const peakPressure = isShortFountainDot
    ? points.reduce((peak, point) => Math.max(peak, clampUnit(point.pressure)), fountainDotMinPressure)
    : 0
  const taperFactor = isShortFountainDot ? 0 : clampUnit((totalLength - brush.size * 2) / (brush.size * 4))
  const ramp = fountain ? taperFactor : smoothStep(taperFactor)
  const startTaper = profile ? taperDistance(profile.entry, brush.size, totalLength, ramp) : 0
  const endTaper = profile ? taperDistance(profile.exit, brush.size, totalLength, ramp) : 0

  let samples = points.map(({ x, y, pressure }, index) => {
    const inputPressure = options?.pointerType === 'pen' && index === 0 && pressure === 0 ? 0.05 : pressure
    const rawPressure = isShortFountainDot ? Math.max(clampUnit(inputPressure), peakPressure) : inputPressure
    const curvedPressure = applyPressureCurve(rawPressure, pressureGamma)
    if (profile && motion && !isShortFountainDot && totalLength > 0) {
      return [x, y, writingPressure(curvedPressure, motion.speeds[index], profile.coupling, simulate)]
    }
    return [x, y, isShortFountainDot ? Math.max(curvedPressure, fountainDotMinPressure) : curvedPressure]
  })
  if (profile && samples.length === 2) {
    // perfect-freehand's two-point interpolation drops pressure and substitutes 0.5.
    const [start, end] = samples
    samples = Array.from({ length: 5 }, (_, index) =>
      start.map((value, column) => value + (end[column] - value) * index / 4))
  } else if (profile && samples.length >= 3 && smoothing < rulerSmoothingThreshold && !isShortFountainDot) {
    samples = subdivideWritingSamples(samples, points)
  }
  return getStroke(
    samples,
    {
      size: brush.size * (fountain ? fountainSizeMultiplier : 1) * (totalWidth / points.length),
      thinning: thinningByBrush[brush.kind],
      ...(profile ? { streamline: 0, smoothing: .08 } : outlineSmoothing(smoothing)),
      simulatePressure: !profile && simulate,
      start: { cap: !highlighter, taper: startTaper, easing: profile ? entryEasing : undefined },
      end: { cap: !highlighter, taper: endTaper, easing: profile ? exitEasing : undefined },
      last: true,
    },
  )
}

/** Convert an outline to one closed SVG path using midpoint quadratic curves. */
export function getSvgPathFromStroke(outline: number[][]): string {
  if (outline.length === 0) return ''

  const first = outline[0]
  const last = outline[outline.length - 1]
  const path = [`M ${(first[0] + last[0]) / 2} ${(first[1] + last[1]) / 2}`]

  outline.forEach(([x, y], index) => {
    const next = outline[(index + 1) % outline.length]
    path.push(`Q ${x} ${y} ${(x + next[0]) / 2} ${(y + next[1]) / 2}`)
  })

  return `${path.join(' ')} Z`
}
