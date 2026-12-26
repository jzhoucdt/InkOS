import { getStroke, getStrokeOutlinePoints, getStrokePoints, type StrokeOptions } from 'perfect-freehand'
import type { BrushKind, BrushPreset, Stroke, StrokePoint } from '../types/ink'
import { detectMacroCorners, MACRO_CORNER_LOOKAHEAD, OneEuroFilter, sampleIntervalMs } from './inkFilter'
import { minimumV2DotRadius, V2_BRUSH_PROFILES } from './v2/profiles'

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

// Fountain and pencil share the same nominal point size.  Fountain's stronger
// thinning already provides its pressure contrast, so its base size stays
// close to the other writing brushes instead of carrying a legacy 1.45x boost.
const fountainSizeMultiplier = 1.05
const writingDotMinPressure = 0.45
const writingEntryMinStrength = 0.08
const penPlaceholderSampleCount = 6
const writingDotMinimumLength = 10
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
  if (pointerType === 'pen' && points.length < penPlaceholderSampleCount) return false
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
    // Keep a small high-tilt expression while avoiding a broad normal writing
    // stroke at the common 20–30° pen angle.
    return { widthScale: 1 + tilt * 0.04, opacityScale: 1, isSideShading: false }
  }

  return { widthScale: 1, opacityScale: 1, isSideShading: false }
}

/** Conservative radius for bounds and spatial queries across pressure and tilt. */
export function maximumStrokeRadius(brush: BrushPreset): number {
  if (brush.kind === 'neon') return brush.size * 7
  const tiltWidth = computeTiltWidthMultiplier(brush.kind, 90, 0).widthScale
  const sizeMultiplier = brush.kind === 'fountain' ? fountainSizeMultiplier : 1
  const radius = brush.size * sizeMultiplier * tiltWidth * (0.5 + thinningByBrush[brush.kind] / 2)
  const v1Radius = isWritingBrush(brush.kind) ? Math.max(radius, minimumWritingDotDiameter(brush.size) / 2) : radius
  if (brush.kind !== 'fountain' && brush.kind !== 'gel') return v1Radius
  const majorScale = brush.kind === 'fountain' ? 1.18 : 1.06
  const v2Radius = brush.size * majorScale * (0.5 + V2_BRUSH_PROFILES[brush.kind].thinning / 2) * 1.05
  return Math.max(v1Radius, v2Radius, minimumV2DotRadius(brush.size, V2_BRUSH_PROFILES[brush.kind]))
}

function minimumWritingDotDiameter(size: number): number {
  // Leave room for the rounded polygon's curve to sit slightly inside its vertices.
  return Math.max(size * .65, 1.35) * 1.04
}

function localSmoothing(smoothing: number): { passes: number; weight: number } {
  const gentle = Math.min(smoothing / 0.25, 1)
  const strong = clampUnit((smoothing - 0.25) / 0.5)
  return { passes: 1.5 + 2.0 * gentle + 16.5 * strong, weight: 0.34 * gentle + 0.10 * strong }
}

export function localSmoothingRadius(smoothing: number, adaptive = false): number {
  return Math.ceil(localSmoothing(smoothing).passes) + (adaptive ? MACRO_CORNER_LOOKAHEAD + 1 : 2)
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
      const macroCorners = detectMacroCorners(points, { minArc: 6, minChord: 4.5, maxSteps: 6, threshold: .55 })
      for (let index = 1; index < last; index++) {
        const previous = points[index - 1]
        const point = smoothed[index]
        const next = points[index + 1]
        if (macroCorners[index]) {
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
  const radius = localSmoothingRadius(smoothing, adaptive)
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

export function writingOutlineSmoothing(s: number): { streamline: number; smoothing: number } {
  if (s >= rulerSmoothingThreshold) return { streamline: 0, smoothing: .08 }
  if (s === 0) return { streamline: 0, smoothing: .32 }
  if (s <= .75) {
    const u = clampUnit(s / .75)
    const active = Math.min(s / .05, 1)
    return {
      smoothing: .32 + active * (.06 + .30 * Math.pow(u, .7)),
      streamline: active * (.15 + .23 * u),
    }
  }
  const blend = smoothStep((s - .75) / (rulerSmoothingThreshold - .75))
  return { streamline: .38 * (1 - blend), smoothing: .68 + (.08 - .68) * blend }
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
  const tau = 45
  let length = 0
  let weightedDistance = 0
  let weightedTime = 0
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1]
    const point = points[index]
    const distance = Math.hypot(point.x - previous.x, point.y - previous.y)
    length += distance
    const elapsed = sampleIntervalMs(previous, point)
    if (index === 1) {
      const initialSpeed = distance / elapsed
      weightedDistance = initialSpeed * tau
      weightedTime = tau
      speeds[0] = initialSpeed
    }
    const decay = Math.exp(-elapsed / tau)
    weightedDistance = weightedDistance * decay + distance
    weightedTime = weightedTime * decay + elapsed
    speeds[index] = weightedDistance / weightedTime
  }
  return { length, speeds }
}

function writingPressure(pressure: number, speed: number, strength: number, simulated: boolean): number {
  const response = (.35 - speed) / (.35 + speed)
  if (simulated) return .5 + response * strength * 2.5
  const curved = pressure + .5 * (smoothStep(pressure) - pressure)
  return clampUnit(curved + response * strength * 4 * curved * (1 - curved))
}

export function smoothWritingPressures(curved: number[], points: readonly StrokePoint[]): number[] {
  if (curved.length < 3) return curved.slice()
  const result = curved.slice()
  const radius = 7
  const sigmaMs = 24
  for (let index = 1; index < curved.length - 1; index++) {
    let weighted = 0
    let total = 0
    for (let offset = -radius; offset <= radius; offset++) {
      const sampleIndex = Math.max(0, Math.min(curved.length - 1, index + offset))
      let dt = 0
      if (sampleIndex > index) {
        for (let i = index; i < sampleIndex; i++) dt += sampleIntervalMs(points[i], points[i + 1])
      } else {
        for (let i = sampleIndex; i < index; i++) dt += sampleIntervalMs(points[i], points[i + 1])
      }
      const weight = Math.exp(-.5 * (dt / sigmaMs) ** 2)
      weighted += curved[sampleIndex] * weight
      total += weight
    }
    result[index] = total > 0 ? weighted / total : curved[index]
  }
  return result
}

function splineTangent(previous: number[], current: number[], next: number[], before: number, after: number,
  column: number): number {
  if (!before || !after) return (next[column] - previous[column]) / Math.max(before + after, 1)
  const incoming = (current[column] - previous[column]) / before
  const outgoing = (next[column] - current[column]) / after
  const blended = (incoming * after + outgoing * before) / (before + after)
  const limit = 2 * Math.min(Math.abs(incoming), Math.abs(outgoing))
  return limit > 0 ? Math.max(-limit, Math.min(limit, blended)) : 0
}

function subdivideWritingSamples(samples: number[][], points: StrokePoint[]): number[][] {
  const last = samples.length - 1
  const knots = new Float64Array(samples.length)
  const turns = new Uint8Array(samples.length)
  const macroCorners = detectMacroCorners(points, { minArc: 6, minChord: 4.5, maxSteps: 6, threshold: .5 })
  for (let index = 1; index <= last; index++) {
    const point = points[index]
    const previous = points[index - 1]
    knots[index] = Math.sqrt(Math.hypot(point.x - previous.x, point.y - previous.y))
    if (index < last) {
      if (macroCorners[index]) turns[index] = 2
      else {
        const next = points[index + 1]
        const ax = point.x - previous.x
        const ay = point.y - previous.y
        const bx = next.x - point.x
        const by = next.y - point.y
        const denom = Math.hypot(ax, ay) * Math.hypot(bx, by)
        const cosine = denom > 0 ? (ax * bx + ay * by) / denom : 1
        if (cosine <= .992) turns[index] = 1
      }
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
  options?: {
    pointerType?: Stroke['pointerType'];
    pressureSamples?: readonly Pick<StrokePoint, 'pressure'>[];
    isFinal?: boolean;
    simulatePressure?: boolean;
    meanTiltWidth?: number;
    skipStartTaper?: boolean;
    skipEndTaper?: boolean;
    totalLengthHint?: number;
  },
): number[][] {
  if (points.length === 0 || !Number.isFinite(brush.size) || brush.size <= 0) return []

  const meanTiltWidth = options?.meanTiltWidth ?? (points.reduce(
    (sum, point) => sum + computeTiltWidthMultiplier(brush.kind, point.tiltX, point.tiltY).widthScale,
    0,
  ) / points.length)
  const fountain = brush.kind === 'fountain'
  const highlighter = brush.kind === 'highlighter'
  const smoothing = clampUnit(brush.smoothing)

  const profile = isWritingBrush(brush.kind) ? writingProfiles[brush.kind] : undefined
  const motion = profile ? writingMotion(points) : undefined
  const totalLength = motion?.length ?? 0
  const effectiveTotalLength = Math.max(totalLength, options?.totalLengthHint ?? 0)
  const cumulativeDistances = new Float64Array(points.length)
  for (let index = 1; index < points.length; index++) {
    cumulativeDistances[index] = cumulativeDistances[index - 1] +
      Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y)
  }
  const pointerType = options?.pointerType
  const simulate = options?.simulatePressure ?? resolveSimulatePressure(options?.pressureSamples ?? points, pointerType)
  const nominalDotLength = brush.size * 4
  const shortDotLength = Math.max(nominalDotLength, writingDotMinimumLength)
  const taperLength = Math.max(brush.size * 3.5, 9)
  const canBeDot = !!profile && options?.isFinal !== false
  const isShortWritingDot = canBeDot && effectiveTotalLength < shortDotLength
  const dotTransition = Math.max(2, 2 * (shortDotLength - nominalDotLength))
  const dotBlend = canBeDot
    ? 1 - smoothStep(clampUnit((effectiveTotalLength - shortDotLength + .001) / dotTransition))
    : 0
  const taperFactor = clampUnit((effectiveTotalLength - brush.size * 2) / (brush.size * 4))
  const ramp = fountain ? taperFactor : smoothStep(taperFactor)
  // Keep the entry taper in place from contact. It can extend on established strokes.
  const startTaper = !options?.skipStartTaper && profile && dotBlend < 1 ? Math.max(
    taperDistance(profile.entry, brush.size, taperLength, 1),
    taperDistance(profile.entry, brush.size, effectiveTotalLength, ramp),
  ) : 0
  const endTaper = !options?.skipEndTaper && profile && dotBlend < 1
    ? taperDistance(profile.exit, brush.size, effectiveTotalLength, ramp) : 0
  const entryFloor = dotBlend + (1 - dotBlend) * writingEntryMinStrength
  const exitStrength = Math.max(ramp, smoothStep(clampUnit((effectiveTotalLength - brush.size * 2) / (shortDotLength - brush.size * 2))))
  const thinning = thinningByBrush[brush.kind]
  const size = brush.size * (fountain ? fountainSizeMultiplier : 1) * meanTiltWidth
  const minimumBodyDiameter = Math.max(brush.size * .35, .9)
  const minimumBodyPressure = profile && thinning > 0
    ? clampUnit((minimumBodyDiameter / size - (1 - thinning)) / thinning)
    : 0

  const rawPressures = points.map(({ pressure }) => pointerType === 'pen' && pressure === 0 ? 0.05 : pressure)
  const curvedPressures = rawPressures.map((pressure) => applyPressureCurve(pressure, pressureGamma))
  const dotPressure = profile && motion && dotBlend > 0 ? Math.max(writingDotMinPressure, writingPressure(
    curvedPressures.reduce((peak, pressure) => Math.max(peak, pressure), 0),
    totalLength === 0 ? .35 : Math.min(.35, motion.speeds[0]), profile.coupling, false,
  )) : 0
  const filteredPressures = profile && !isShortWritingDot && (!simulate || pointerType === 'pen')
    ? smoothWritingPressures(curvedPressures, points)
    : curvedPressures
  let samples = points.map(({ x, y }, index) => {
    const curvedPressure = filteredPressures[index]
    if (!profile || !motion) return [x, y, curvedPressure]
    if (dotBlend === 1) return [x, y, dotPressure]
    // Keep the first five pen samples stable when the sixth confirms placeholder pressure.
    const simulationBlend = !simulate ? 0 : pointerType === 'pen' && !options?.skipStartTaper
      ? smoothStep(clampUnit((index - (penPlaceholderSampleCount - 1)) / penPlaceholderSampleCount))
      : 1
    const speed = index === 0 ? .35 : motion.speeds[index]
    const hardware = writingPressure(curvedPressure, speed, profile.coupling, false)
    const pressure = simulationBlend > 0
      ? hardware + simulationBlend * (writingPressure(curvedPressure, speed, profile.coupling, true) - hardware)
      : hardware
    const distanceFromStart = cumulativeDistances[index]
    const insideBody = (options?.skipStartTaper || distanceFromStart >= startTaper) &&
      (options?.skipEndTaper || totalLength - distanceFromStart >= endTaper)
    const outlinePressure = pressure + dotBlend * (dotPressure - pressure)
    const floorBlend = 1 - smoothStep(clampUnit((rawPressures[index] - .05) / .1))
    const pressureFloor = minimumBodyPressure * floorBlend
    return [x, y, insideBody ? Math.max(outlinePressure, pressureFloor) : outlinePressure]
  })
  if (profile && totalLength === 0) {
    // Coincident samples bypass perfect-freehand's artificial one-point offset.
    samples = [samples[0], samples[0], samples[0]]
  } else if (profile && samples.length === 2) {
    // perfect-freehand's two-point interpolation drops pressure and substitutes 0.5.
    const [start, end] = samples
    samples = Array.from({ length: 5 }, (_, index) =>
      start.map((value, column) => value + (end[column] - value) * index / 4))
  } else if (profile && samples.length >= 3 && smoothing < rulerSmoothingThreshold) {
    let geometryPoints = points
    if (smoothing > 0) {
      const macroCorners = detectMacroCorners(points, { minArc: 6, minChord: 4.5, maxSteps: 6, threshold: .55 })
      const u = clampUnit(smoothing / .75)
      const polishPasses = Math.round(3 + 4 * Math.pow(u, .6))
      const polishWeight = .38 + .10 * u
      let currentSamples = samples.map((sample) => sample.slice())
      for (let pass = 0; pass < polishPasses; pass++) {
        const nextSamples = currentSamples.map((sample) => sample.slice())
        for (let index = 1; index < currentSamples.length - 1; index++) {
          if (macroCorners[index]) continue
          const previous = currentSamples[index - 1]
          const current = currentSamples[index]
          const next = currentSamples[index + 1]
          const step = Math.max(
            Math.hypot(current[0] - previous[0], current[1] - previous[1]),
            Math.hypot(next[0] - current[0], next[1] - current[1]),
          )
          // Fade smoothly on coarse sparse segments while polishing dense 120-240Hz stylus jitter.
          if (step >= 5.5) continue
          const density = step <= 3 ? 1 : (5.5 - step) / 2.5
          const amount = polishWeight * density
          nextSamples[index][0] = current[0] + (previous[0] + next[0] - 2 * current[0]) * amount / 2
          nextSamples[index][1] = current[1] + (previous[1] + next[1] - 2 * current[1]) * amount / 2
        }
        currentSamples = nextSamples
      }
      samples = currentSamples
      geometryPoints = points.map((point, index) => ({
        ...point,
        x: samples[index][0],
        y: samples[index][1],
      }))
    }
    samples = subdivideWritingSamples(samples, geometryPoints)
  }
  const dotSize = dotBlend > 0 ? Math.max(size, minimumWritingDotDiameter(brush.size) /
    (1 + thinning * (2 * dotPressure - 1))) : size
  const outlineSize = size + dotBlend * (dotSize - size)
  const contactScale = profile && totalLength === 0 ? entryFloor : 1
  const strokeOptions: StrokeOptions = {
    size: outlineSize * contactScale,
    thinning,
    ...(profile ? writingOutlineSmoothing(smoothing) : outlineSmoothing(smoothing)),
    simulatePressure: !profile && simulate,
    start: { cap: !highlighter, taper: startTaper,
      easing: profile ? (value) => entryFloor + (1 - entryFloor) * entryEasing(value) : undefined },
    end: { cap: !highlighter, taper: endTaper,
      easing: profile ? (value) => 1 - (1 - dotBlend) * exitStrength * (1 - exitEasing(value)) : undefined },
    last: true,
  }
  const taperTransition = Math.max(2, 2 * (taperLength - brush.size * 3.5))
  const shortOutline = profile && totalLength > 0 && (isShortWritingDot
    ? effectiveTotalLength < 3
    : effectiveTotalLength < taperLength + taperTransition)
  if (!shortOutline) return getStroke(samples, strokeOptions)

  // Keep the entry samples of short marks. In its normal coordinate space, perfect-freehand
  // skips a brush width at the start and the last 3 px, which can discard most of a short mark.
  const scale = 16
  const [originX, originY] = samples[0]
  const scaledSamples = samples.map(([x, y, pressure]) => [(x - originX) * scale, (y - originY) * scale, pressure])
  const strokePoints = getStrokePoints(scaledSamples, { ...strokeOptions, size: 0 })
  return getStrokeOutlinePoints(strokePoints, {
    ...strokeOptions,
    size: strokeOptions.size! * scale,
    start: { ...strokeOptions.start, taper: startTaper * scale },
    end: { ...strokeOptions.end, taper: endTaper * scale },
  }).map(([x, y]) => [x / scale + originX, y / scale + originY])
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
