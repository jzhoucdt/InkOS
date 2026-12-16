import { getStroke } from 'perfect-freehand'
import type { BrushKind, BrushPreset, Stroke, StrokePoint } from '../types/ink'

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
  return Math.ceil(localSmoothing(smoothing).passes)
}

/** Smooth only positions, keeping the raw samples available for subsequent edits. */
export function smoothPoints(points: StrokePoint[], smoothing: number, rulerSnap?: Stroke['rulerSnap']): StrokePoint[] {
  const s = clampUnit(smoothing)
  const last = points.length - 1
  const ruler = s >= rulerSmoothingThreshold
  const snap = ruler ? rulerSnap : undefined
  if (last < 1 || (last === 1 && !snap) || s === 0) return points.slice()

  const smoothed = points.map((point, index) => index === 0 || index === last ? point : { ...point })
  if (!ruler) {
    const { passes, weight } = localSmoothing(s)
    // A fractional final pass keeps the adjustment continuous as the slider moves.
    for (let pass = 0; pass < passes; pass++) {
      const amount = weight * Math.min(1, passes - pass)
      let { x: previousX, y: previousY } = smoothed[0]
      for (let index = 1; index < last; index++) {
        const point = smoothed[index]
        const { x, y } = point
        const next = smoothed[index + 1]
        point.x += ((previousX - x) + (next.x - x)) * amount / 2
        point.y += ((previousY - y) + (next.y - y)) * amount / 2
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
export function appendSmoothedPoints(points: StrokePoint[], smoothing: number, previous: StrokePoint[]): StrokePoint[] {
  const radius = localSmoothingRadius(smoothing)
  const firstChanged = previous.length - radius
  const firstSample = firstChanged - radius
  if (firstSample <= 0) return smoothPoints(points, smoothing)
  const tail = smoothPoints(points.slice(firstSample), smoothing)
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

  let totalLength = 0
  if (fountain) {
    for (let index = 1; index < points.length; index++) {
      const point = points[index]
      const previous = points[index - 1]
      totalLength += Math.hypot(point.x - previous.x, point.y - previous.y)
    }
  }
  const isShortFountainDot = options?.isFinal !== false && fountain && totalLength < brush.size * 2.5
  const peakPressure = isShortFountainDot
    ? points.reduce((peak, point) => Math.max(peak, clampUnit(point.pressure)), fountainDotMinPressure)
    : 0
  const taperFactor = isShortFountainDot ? 0 : clampUnit((totalLength - brush.size * 2) / (brush.size * 4))
  const maxTaper = totalLength * 0.25
  const startTaper = Math.min(brush.size * 2.5, 18, maxTaper) * taperFactor
  const endTaper = Math.min(brush.size * 3.5, 24, maxTaper) * taperFactor

  let samples = points.map(({ x, y, pressure }, index) => {
    const inputPressure = options?.pointerType === 'pen' && index === 0 && pressure === 0 ? 0.05 : pressure
    const rawPressure = isShortFountainDot ? Math.max(clampUnit(inputPressure), peakPressure) : inputPressure
    const curvedPressure = applyPressureCurve(rawPressure, pressureGamma)
    return [x, y, isShortFountainDot ? Math.max(curvedPressure, fountainDotMinPressure) : curvedPressure]
  })
  if (fountain && samples.length === 2) {
    // perfect-freehand's two-point interpolation drops pressure and substitutes 0.5.
    const [start, end] = samples
    samples = Array.from({ length: 5 }, (_, index) =>
      start.map((value, column) => value + (end[column] - value) * index / 4))
  }
  return getStroke(
    samples,
    {
      size: brush.size * (fountain ? fountainSizeMultiplier : 1) * (totalWidth / points.length),
      thinning: thinningByBrush[brush.kind],
      ...outlineSmoothing(smoothing),
      simulatePressure: !isShortFountainDot && resolveSimulatePressure(options?.pressureSamples ?? points, options?.pointerType),
      start: { cap: !highlighter, taper: startTaper },
      end: { cap: !highlighter, taper: endTaper },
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
