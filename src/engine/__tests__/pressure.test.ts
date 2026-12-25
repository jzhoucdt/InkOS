import 'fake-indexeddb/auto'
import { getStrokeOutlinePoints } from 'perfect-freehand'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptySelection, strokeBounds, transformSelection, translate } from '../../canvas/geometry'
import { strokeStyle, tracePencilGrain } from '../../canvas/strokeRenderer'
import { inkDb } from '../../db/inkDb'
import { strokeVector } from '../../export/vectorExport'
import { useInkStore } from '../../store/useInkStore'
import type { BrushPreset, Stroke, StrokePoint } from '../../types/ink'
import { prepareStrokeGeometry } from '../../workers/inkGeometry'
import { isValidCoalescedPoint, OneEuroFilter } from '../inkFilter'
import {
  applyPressureCurve, buildStrokeOutline, computeTiltWidthMultiplier, getSvgPathFromStroke, resolveSimulatePressure, smoothPoints,
} from '../pressure'
import { sliceStrokeByEraser, StrokeSpatialIndex } from '../spatialIndex'

vi.mock('perfect-freehand', { spy: true })

const gel: BrushPreset = {
  id: 'gel-test', name: 'Gel', kind: 'gel', size: 12, color: '#000000', opacity: 1, smoothing: 0.4,
}

function point(x: number, y: number, pressure = 0.5, tiltX = 0): StrokePoint {
  return { x, y, pressure, tiltX, tiltY: 0, timestamp: x * 10 }
}

function outlineHeight(outline: number[][]): number {
  const yValues = outline.map(([, y]) => y)
  return Math.max(...yValues) - Math.min(...yValues)
}

const pressureSeries = (...pressures: number[]) => pressures.map((pressure, i) => point(i * 10, 0, pressure))

function noisyWave(): StrokePoint[] {
  return Array.from({ length: 33 }, (_, index) => {
    const offset = index === 0 || index === 32
      ? 0
      : 12 * Math.sin(index * Math.PI / 8) + (index % 2 ? 4 : -4)
    return {
      x: 20 + 8 * index, y: 15 + 3 * index + offset,
      pressure: .2 + index / 50, tiltX: index - 16, tiltY: 45 - index, timestamp: 100 + 7 * index,
    }
  })
}

function chordDeviations(points: StrokePoint[]): number[] {
  const [start, end] = [points[0], points[points.length - 1]]
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.hypot(dx, dy)
  return points.map(({ x, y }) => (dx * (y - start.y) - dy * (x - start.x)) / length)
}

it.each([.15, .4, .75, .9])('keeps appended geometry equal to complete preparation at smoothing %s', (smoothing) => {
  const all = Array.from({ length: 112 }, (_, i) => point(i * 3, 13 * Math.sin(i / 4), .2 + (i % 8) / 10, i % 24))
  const points: StrokePoint[] = []
  const stroke: Stroke = { id: 'growing-ink', targetId: 'board:test', layerId: 'main', brush: { ...gel, smoothing }, points,
    bbox: strokeBounds({ points: all, brush: gel }), pointerType: 'pen', cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1 }
  const options = { isFinal: false }
  let previous: ReturnType<typeof prepareStrokeGeometry> | undefined
  for (let i = 0; i < all.length; i += 7) {
    points.push(...all.slice(i, i + 7))
    const prepared = prepareStrokeGeometry(stroke, 1, options, previous)
    expect(prepared).toEqual(prepareStrokeGeometry(stroke, 1, options))
    previous = prepared
  }
})

describe('resolveSimulatePressure', () => {
  it('uses hardware pressure for varying and constant non-default pen samples', () => {
    expect(resolveSimulatePressure(pressureSeries(.1, .3, .5, .6, .8, .9), 'pen')).toBe(false)
    expect(resolveSimulatePressure(pressureSeries(.5, .5, .5, .5001, .5, .5), 'pen')).toBe(false)
    for (const pressure of [.1, .9]) {
      expect(resolveSimulatePressure(pressureSeries(...Array.from({ length: 8 }, () => pressure)), 'pen')).toBe(false)
    }
  })

  it('uses speed simulation for mice and sustained default-pressure pen reports', () => {
    expect(resolveSimulatePressure(pressureSeries(.3, .9), 'mouse')).toBe(true)
    expect(resolveSimulatePressure(pressureSeries(.5, .5, .5, .5, .5), 'pen')).toBe(false)
    expect(resolveSimulatePressure(pressureSeries(.5, .5, .5, .5, .5, .5), 'pen')).toBe(true)
    expect(resolveSimulatePressure(pressureSeries(0, 0, 0, 0, 0, 0), 'pen')).toBe(true)
    expect(resolveSimulatePressure(pressureSeries(0, .5), 'touch')).toBe(true)
    expect(resolveSimulatePressure(pressureSeries(.5))).toBe(true)
    expect(resolveSimulatePressure(pressureSeries(.7))).toBe(false)
  })
})

describe('applyPressureCurve', () => {
  it('clamps the input and adjusts sensitivity in both directions', () => {
    expect(applyPressureCurve(-0.2, 2)).toBe(0)
    expect(applyPressureCurve(1.1, 0.5)).toBe(1)
    expect(applyPressureCurve(0.25, 2)).toBeCloseTo(0.0625)
    expect(applyPressureCurve(0.25, 0.5)).toBeCloseTo(0.5)
  })

  it('treats an invalid gamma as a linear curve', () => {
    expect(applyPressureCurve(0.25, 0)).toBe(0.25)
    expect(applyPressureCurve(0.25, -2)).toBe(0.25)
    expect(applyPressureCurve(0.25, Number.NaN)).toBe(0.25)
    expect(applyPressureCurve(Number.NaN, 1)).toBe(0)
  })
})

describe('computeTiltWidthMultiplier', () => {
  it('widens tilted pencil strokes and lowers side shading opacity', () => {
    expect(computeTiltWidthMultiplier('pencil', 0, 0)).toEqual({ widthScale: 1, opacityScale: 1, isSideShading: false })
    const tilted = computeTiltWidthMultiplier('pencil', 50, 50)
    expect(tilted.widthScale).toBeGreaterThan(1)
    expect(tilted.opacityScale).toBeLessThan(1)
    expect(tilted.isSideShading).toBe(true)
    expect(computeTiltWidthMultiplier('pencil', -50, -50)).toEqual(tilted)
  })

  it('varies fountain width while leaving fixed-width brushes alone', () => {
    expect(computeTiltWidthMultiplier('fountain', 0, 70)).toMatchObject({ opacityScale: 1, isSideShading: false })
    expect(computeTiltWidthMultiplier('fountain', 0, 70).widthScale).toBeGreaterThan(1)
    expect(computeTiltWidthMultiplier('engineering', 80, 60)).toEqual({ widthScale: 1, opacityScale: 1, isSideShading: false })
  })
})

describe('smoothPoints', () => {
  it('clamps smoothing and preserves the endpoints and sensor samples', () => {
    const points = [point(0, 0), point(10, 10, 0.75, 12), point(20, 0)]
    const result = smoothPoints(points, 1)
    expect(result).toEqual([points[0], { ...points[1], y: 0 }, points[2]])
    expect(result[0]).toBe(points[0])
    expect(result[2]).toBe(points[2])
    expect(points[1].y).toBe(10)
    const unsmoothed = smoothPoints(points, 0)
    expect(unsmoothed).not.toBe(points)
    expect(unsmoothed[1]).toBe(points[1])
    expect(smoothPoints(points, -1)).toEqual(points)
    expect(smoothPoints(points, 2)).toEqual(result)
    expect(smoothPoints([], 1)).toEqual([])
  })

  it('preserves the spacing of cumulative arc length in ruler mode', () => {
    const points = [point(0, 0), point(0, 3, .2), point(4, 3, .8), point(4, 0)]
    const result = smoothPoints(points, .999)
    expect(result).toEqual([points[0], { ...points[1], x: 1.2, y: 0 }, { ...points[2], x: 2.8, y: 0 }, points[3]])

    const stationary = [point(3, 4, .2), point(3, 4, .4), point(3, 4, .8)]
    expect(smoothPoints(stationary, 1)).toEqual(stationary)
  })

  it('keeps raw arc length and sensor values when ruler endpoints are moved', () => {
    const points = [point(0, 0, .4), point(0, 3, .2, 15), point(4, 3, .8, 20), point(4, 0, .6)]
    const snap = { start: { x: 2, y: 5 }, end: { x: 12, y: 5 } }
    expect(smoothPoints(points, 1, snap)).toEqual(points.map((sample, index) => ({ ...sample, x: [2, 5, 9, 12][index], y: 5 })))
    expect(smoothPoints([points[0], points[3]], 1, snap)).toEqual([{ ...points[0], ...snap.start }, { ...points[3], ...snap.end }])
    expect(smoothPoints(points, 0, snap)).toEqual(points)
    expect(smoothPoints(points, .8, snap)).toEqual(smoothPoints(points, .8))
  })

  it('attenuates wobble progressively from gentle smoothing through straightening', () => {
    const points = Array.from({ length: 21 }, (_, i) => point(i, i === 0 || i === 20 ? 0 : i % 2 ? 1 : -1))
    const wobble = [0, .1, .25, .5, .75, .875, 1].map((smoothing) =>
      smoothPoints(points, smoothing).reduce((sum, { y }) => sum + y * y, 0),
    )
    for (let i = 1; i < wobble.length; i++) expect(wobble[i]).toBeLessThan(wobble[i - 1])
  })

  it('keeps raw sharp peaks at zero, softens burrs at ten percent, and straightens the wave at full smoothing', () => {
    const points = noisyWave()
    const original = structuredClone(points)
    const [raw, gentle, strong, ruler] = [0, .1, .5, 1].map((strength) => smoothPoints(points, strength))
    const maxDeviation = (deviations: number[]) => Math.max(...deviations.map(Math.abs))
    const squaredError = (deviations: number[]) => deviations.reduce((sum, distance) => sum + distance ** 2, 0)
    const localRoughness = (deviations: number[]) => squaredError(deviations.slice(1, -1).map((distance, index) =>
      distance - (deviations[index] + deviations[index + 2]) / 2))
    const [rawError, gentleError, strongError, rulerError] = [raw, gentle, strong, ruler].map(chordDeviations)

    expect(points).toEqual(original)
    expect(raw).toEqual(original)
    expect(maxDeviation(rawError)).toBe(maxDeviation(chordDeviations(original)))
    expect(maxDeviation(gentleError)).toBeLessThan(maxDeviation(rawError))
    expect(gentleError[4]).toBeGreaterThan(rawError[4] * .8)
    expect(gentleError[12]).toBeLessThan(rawError[12] * .8)
    expect(localRoughness(gentleError) / localRoughness(rawError))
      .toBeLessThan(squaredError(gentleError) / squaredError(rawError))
    expect(squaredError(strongError)).toBeLessThan(.8 * squaredError(gentleError))
    expect(maxDeviation(rulerError)).toBeLessThan(1e-6)
    expect(ruler[0]).toEqual(original[0])
    expect(ruler.at(-1)).toEqual(original.at(-1))
    const sensorSamples = (samples: StrokePoint[]) => samples.map(({ pressure, tiltX, tiltY, timestamp }) =>
      [pressure, tiltX, tiltY, timestamp])
    expect(sensorSamples(ruler)).toEqual(sensorSamples(original))
  })
})

describe('stored stroke smoothing', () => {
  beforeEach(async () => { await inkDb.open() })

  afterEach(async () => {
    await useInkStore.getState().flushPersistence()
    await inkDb.delete()
    useInkStore.setState(useInkStore.getInitialState(), true)
  })

  it('restores exact raw samples, bounds, and rendered geometry after a stored ruler stroke returns to zero', async () => {
    const id = 'reversible-smoothing'
    const targetId = 'board:smoothing'
    const get = useInkStore.getState
    const stroke: Stroke = {
      id, targetId, layerId: 'main', pointerType: 'pen', points: noisyWave(),
      brush: { ...gel, smoothing: 0 }, bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
      cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
    }
    stroke.bbox = strokeBounds(stroke)
    const original = structuredClone(stroke)
    const rawGeometry = prepareStrokeGeometry(original, .1)
    expect(get().addStroke(stroke)).toBe(true)
    get().updateSelectedStrokesBrush(targetId, [id], { smoothing: 1 })
    await get().flushPersistence()
    expect(await inkDb.strokes.get(id)).toMatchObject({
      brush: { smoothing: 1 }, points: original.points,
    })

    useInkStore.setState(useInkStore.getInitialState(), true)
    await get().hydrateWorkspace('smoothing')
    const ruler = get().strokesByTarget[targetId][0]
    expect(ruler.brush.smoothing).toBe(1)
    expect(prepareStrokeGeometry(ruler, .1).outline).not.toEqual(rawGeometry.outline)
    get().updateSelectedStrokesBrush(targetId, [id], { smoothing: 0 })

    const restored = get().strokesByTarget[targetId][0]
    expect(restored.brush.smoothing).toBe(0)
    expect(restored.points).toEqual(original.points)
    expect(restored.bbox).toEqual(original.bbox)
    expect(prepareStrokeGeometry(restored, .1)).toEqual(rawGeometry)
    await get().flushPersistence()
    expect(await inkDb.strokes.get(id)).toMatchObject({
      brush: { smoothing: 0 }, points: original.points,
    })
  })

  it.each([true, false])('applies selected ruler straightening with magnetic snapping set to %s', async (enabled) => {
    const state = useInkStore.getState
    const id = 'selected-ruler'
    const targetId = 'board:smoothing'
    const points = [point(0, 0, .4), point(40, 15, .6), point(100, 8, .8)]
    const stroke: Stroke = {
      id, targetId, layerId: 'main', pointerType: 'pen', points, brush: { ...gel, smoothing: 0 },
      bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
    }
    stroke.bbox = strokeBounds(stroke)
    state().setMagneticSnapEnabled(enabled)
    expect(state().addStroke(stroke)).toBe(true)
    state().updateSelectedStrokesBrush(targetId, [id], { smoothing: 1 })
    await state().flushPersistence()

    useInkStore.setState(useInkStore.getInitialState(), true)
    await state().hydrateWorkspace('smoothing')
    const [ruler] = state().strokesByTarget[targetId]
    expect(ruler.points).toEqual(points)
    expect(ruler.rulerSnap?.end.y).toBe(enabled ? 0 : undefined)
    expect(prepareStrokeGeometry(ruler, 1).points?.at(-1)?.y).toBe(enabled ? 0 : 8)
    state().updateSelectedStrokesBrush(targetId, [id], { smoothing: 0 })
    const [restored] = state().strokesByTarget[targetId]
    expect(restored.bbox).toEqual(stroke.bbox)
    expect(prepareStrokeGeometry(restored, 1)).toEqual(prepareStrokeGeometry(stroke, 1))
  })
})

it('uses ruler endpoints for vector output, transforms, hit testing and partial erasure', () => {
  const points = [point(0, 1, .3), point(40, 15, .6), point(100, 8, .9)]
  const stroke: Stroke = {
    id: 'ruler', targetId: 'board:smoothing', layerId: 'main', points, brush: { ...gel, kind: 'engineering', smoothing: 1 },
    rulerSnap: { start: { x: 0, y: 4 }, end: { x: 100, y: 4 } },
    bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  }
  stroke.bbox = strokeBounds(stroke)
  const [moved] = transformSelection({ ...emptySelection, strokes: [stroke] }, translate(20, 32)).strokes
  expect(moved.rulerSnap).toEqual({ start: { x: 20, y: 36 }, end: { x: 120, y: 36 } })
  expect(strokeVector(moved).path).toMatch(/^M20 36.*L120 36$/)
  const index = new StrokeSpatialIndex([moved])
  expect(index.hitTestPoint(60, 47, 1)).toEqual([])
  expect(index.hitTestPoint(60, 36, 1)).toEqual([moved])
  const fragments = sliceStrokeByEraser(moved, [{ x: 70, y: 36 }], 5)
  expect(fragments).toHaveLength(2)
  expect(fragments.every(({ points, rulerSnap }) => !rulerSnap && points.every(({ y }) => y === 36))).toBe(true)
  expect(moved.points[1]).toMatchObject({ x: 60, y: 47, pressure: .6 })
})

describe('buildStrokeOutline and getSvgPathFromStroke', () => {
  it('handles an empty stroke and builds a finite closed path from a tap', () => {
    expect(buildStrokeOutline([], gel, 1)).toEqual([])
    expect(buildStrokeOutline([point(1, 1)], { ...gel, size: 0 }, 1)).toEqual([])
    expect(getSvgPathFromStroke([])).toBe('')

    const outline = buildStrokeOutline([point(10, 30)], gel, 1)
    expect(outline.length).toBeGreaterThan(3)
    expect(outline.flat().every(Number.isFinite)).toBe(true)
    expect(getSvgPathFromStroke(outline)).toMatch(/^M .+ Q .+ Z$/)
  })

  it('applies the pressure curve and the pencil side width to the outline', () => {
    const points = [0, 10, 20, 30, 40, 50].map((x) => point(x, 0, 0.25))
    expect(outlineHeight(buildStrokeOutline(points, gel, 0.5)))
      .toBeGreaterThan(outlineHeight(buildStrokeOutline(points, gel, 2)))

    const pencil: BrushPreset = { ...gel, kind: 'pencil' }
    const tilted = points.map((sample) => ({ ...sample, tiltY: 75 }))
    expect(outlineHeight(buildStrokeOutline(tilted, pencil, 1)))
      .toBeGreaterThan(outlineHeight(buildStrokeOutline(points, pencil, 1)))
  })

  it('makes a heavily pressed pen fountain stroke at least 2.5 times as wide as a light one', () => {
    const fountain: BrushPreset = { ...gel, kind: 'fountain', size: 5 }
    const widthAt = (pressure: number) => outlineHeight(buildStrokeOutline(
      pressureSeries(...Array.from({ length: 20 }, () => pressure)), fountain, 1, { pointerType: 'pen' },
    ))
    expect(widthAt(.9) / widthAt(.1)).toBeGreaterThanOrEqual(2.5)
  })

  it('floors the initial contact pressure without changing the stored pen sample', () => {
    const points = pressureSeries(0)
    expect(buildStrokeOutline(points, gel, 1, { pointerType: 'pen' }))
      .toEqual(buildStrokeOutline(pressureSeries(.05), gel, 1, { pointerType: 'pen' }))
    expect(points[0].pressure).toBe(0)
  })
})

describe('fountain dot and taper geometry', () => {
  const fountain: BrushPreset = { ...gel, kind: 'fountain', size: 2, smoothing: 0 }
  const pen = { pointerType: 'pen' } as const

  it.each([
    [point(0, 0, .05)],
    [point(0, 0, .05), point(2, 0, .15)],
  ].map((points) => ({ points })))('renders a low-pressure tap with $points.length samples at visible width', ({ points }) => {
    const outline = buildStrokeOutline(points, fountain, 1, pen)
    expect(outline.length).toBeGreaterThan(3)
    expect(outlineHeight(outline) / 2).toBeGreaterThanOrEqual(fountain.size * .45)
    expect(buildStrokeOutline(points, fountain, 2.2, { pointerType: 'mouse' })).toEqual(outline)
  })

  it('uses the peak pressure across the whole short mark', () => {
    const samples = [point(0, 0, .05), point(2, 0, .8)]
    expect(buildStrokeOutline(samples, fountain, 1, pen))
      .toEqual(buildStrokeOutline([point(0, 0, .8), samples[1]], fountain, 1, pen))
  })

  it.each([2, 3])('preserves low pressure for a live contact with %s samples and rounds it on lift', (count) => {
    const samples = Array.from({ length: count }, (_, i) => point(i, 0, .05))
    const contact = buildStrokeOutline(samples, fountain, 1, { ...pen, isFinal: false })
    const lifted = buildStrokeOutline(samples, fountain, 1, { ...pen, isFinal: true })
    expect(outlineHeight(contact)).toBeGreaterThan(0)
    expect(outlineHeight(contact)).toBeLessThan(outlineHeight(lifted) * .7)
    expect(lifted).toEqual(buildStrokeOutline(samples, fountain, 1, pen))
  })

  it('keeps the live entry taper present while ramping the exit at two and six brush widths', () => {
    const tapers = (length: number) => {
      buildStrokeOutline([point(0, 0, .08), point(length / 2, 0, .08), point(length, 0, .08)],
        fountain, 1, { ...pen, isFinal: false })
      const options = vi.mocked(getStrokeOutlinePoints).mock.lastCall![1]!
      const scale = options.size! / (fountain.size * 1.05)
      return [Number(options.start?.taper) / scale, Number(options.end?.taper) / scale]
    }
    expect(tapers(4)).toEqual([2.25, 0])
    expect(tapers(4.001)[1]).toBeCloseTo(0, 3)
    expect(tapers(8)).toEqual([2.25, 1])
    for (const taper of tapers(11.9999)) expect(taper).toBeCloseTo(3, 3)
    expect(tapers(12)).toEqual([3, 3])
  })

  const lineOutline = (length: number) => buildStrokeOutline(
    Array.from({ length: length * 2 + 1 }, (_, index) => point(index / 2, 0, .55)), fountain, 1, pen,
  )

  it('keeps a full-width body on a dash four times the brush size', () => {
    const dash = lineOutline(fountain.size * 4)
    expect(dash.length).toBeGreaterThan(3)
    expect(outlineHeight(dash)).toBeCloseTo(outlineHeight(lineOutline(40)), 5)
  })

  it('preserves sharp entry and exit on long strokes', () => {
    const outline = lineOutline(40)
    const bodyHeight = outlineHeight(outline)
    for (const x of [0, 40]) {
      const tip = outline.filter(([pointX]) => pointX === x)
      expect(tip.length).toBeGreaterThan(1)
      expect(outlineHeight(tip)).toBeLessThan(bodyHeight * .1)
    }
  })
})

describe('pencil rendering', () => {
  it.each([2.5, 4])('keeps writing-brush body widths calibrated at %s pt', (size) => {
    const kinds = ['pencil', 'fountain', 'gel', 'ballpoint'] as const
    const outlines = Object.fromEntries(kinds.map((kind) => {
      const brush: BrushPreset = { ...gel, kind, size, smoothing: 0 }
      const samples = Array.from({ length: 81 }, (_, index) => ({
        ...point(index * 2, 0, .5, 25),
        tiltY: 0,
        timestamp: index * 10,
      }))
      return [kind, buildStrokeOutline(samples, brush, 1, {
        pointerType: 'pen', simulatePressure: false, skipStartTaper: true, skipEndTaper: true,
      })]
    })) as Record<(typeof kinds)[number], number[][]>
    const widths = Object.fromEntries(kinds.map((kind) => [kind, outlineHeight(outlines[kind])]))
    const relativeDifference = Math.abs(widths.pencil - widths.fountain) / widths.pencil

    expect(relativeDifference).toBeLessThanOrEqual(.15)
    for (const kind of kinds) expect(widths[kind]).toBeGreaterThan(0)
    expect(widths.fountain).toBeGreaterThan(widths.gel * .75)
    expect(widths.fountain).toBeLessThan(widths.gel * 1.4)
  })

  it('preserves fountain pressure dynamics and pencil high-tilt side shading', () => {
    const fountain: BrushPreset = { ...gel, kind: 'fountain', size: 3, smoothing: 0 }
    const pressureWidth = (pressure: number) => outlineHeight(buildStrokeOutline(
      Array.from({ length: 41 }, (_, index) => point(index * 2, 0, pressure, 25)),
      fountain, 1, { pointerType: 'pen', simulatePressure: false, skipStartTaper: true, skipEndTaper: true },
    ))
    expect(pressureWidth(.9) / pressureWidth(.1)).toBeGreaterThan(2)

    const pencil: BrushPreset = { ...gel, kind: 'pencil', size: 3, smoothing: 0 }
    const pencilWidth = (tiltY: number) => outlineHeight(buildStrokeOutline(
      Array.from({ length: 41 }, (_, index) => ({ ...point(index * 2, 0, .5), tiltY })),
      pencil, 1, { pointerType: 'pen', simulatePressure: false, skipStartTaper: true, skipEndTaper: true },
    ))
    expect(pencilWidth(60)).toBeGreaterThan(pencilWidth(25))
  })

  it('strengthens pencil opacity with pressure and lightens broad side shading', () => {
    const light: Stroke = {
      id: 'pencil', targetId: 'board:test', layerId: 'main', pointerType: 'pen',
      brush: { ...gel, kind: 'pencil', opacity: .8 }, points: pressureSeries(.1, .1, .1),
      bbox: { minX: 0, minY: 0, maxX: 20, maxY: 0 }, cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
    }
    const heavy = { ...light, points: pressureSeries(.9, .9, .9) }
    const tilted = { ...heavy, points: heavy.points.map((sample) => ({ ...sample, tiltX: 90 })) }
    expect(strokeStyle(light).opacity).toBeCloseTo(.8 * (.35 + .65 * .1))
    expect(strokeStyle(heavy).opacity).toBeCloseTo(.8 * (.35 + .65 * .9))
    expect(strokeStyle(tilted).opacity).toBeLessThan(strokeStyle(heavy).opacity)
    expect(computeTiltWidthMultiplier('pencil', 90, 0).widthScale).toBeCloseTo(2.8)

    const grain = (stroke: Stroke) => {
      const dots: number[][] = []
      tracePencilGrain(stroke, stroke.points, (...dot) => dots.push(dot))
      return dots
    }
    expect(grain(tilted).length).toBeGreaterThan(grain(heavy).length)
    expect(grain(tilted)).toEqual(grain(tilted))
  })
})

describe('isValidCoalescedPoint', () => {
  const screen = (clientX: number, clientY: number, timeStamp: number) => ({ clientX, clientY, timeStamp })

  it('rejects non-finite and unexpected screen origins but allows an actual corner sample', () => {
    expect(isValidCoalescedPoint(screen(Infinity, 35, 103))).toBe(false)
    expect(isValidCoalescedPoint(screen(45, NaN, 103))).toBe(false)
    expect(isValidCoalescedPoint(screen(0, 0, 103), screen(110, 70, 100))).toBe(false)
    expect(isValidCoalescedPoint(screen(0, 0, 103), null, screen(30, 50, 104))).toBe(false)
    expect(isValidCoalescedPoint(screen(0, 0, 103), screen(4, 5, 100), screen(7, 1, 106))).toBe(true)
  })

  it('rejects teleports and isolated batch spikes while keeping fast valid strokes', () => {
    expect(isValidCoalescedPoint(screen(345, 30, 108), screen(100, 30, 100))).toBe(false)
    expect(isValidCoalescedPoint(screen(211, 30, 108), screen(100, 30, 100), screen(230, 30, 110))).toBe(true)
    expect(isValidCoalescedPoint(screen(410, 30, 117), screen(100, 30, 100), screen(420, 30, 125))).toBe(false)
    expect(isValidCoalescedPoint(screen(110, 30, 105), screen(100, 30, 100), screen(420, 30, 125))).toBe(false)
    expect(isValidCoalescedPoint(screen(410, 30, 160), screen(100, 30, 100))).toBe(true)
  })
})

describe('OneEuroFilter', () => {
  it('returns the original samples at zero smoothing', () => {
    const filter = new OneEuroFilter(0)
    const first = point(0, 0, .2, 10)
    const second = point(10, 20, .8, 25)
    expect(filter.filter(first)).toBe(first)
    expect(filter.filter(second)).toBe(second)
  })

  it('suppresses rapid jitter at low speed and tracks fast motion with little lag', () => {
    const filter = new OneEuroFilter()
    const filtered = Array.from({ length: 60 }, (_, index) => filter.filter({
      ...point(index * .25, index % 2 ? .8 : -.8, .2, 15), timestamp: index * 8,
    }))
    expect(outlineHeight(filtered.slice(-20).map(({ x, y }) => [x, y]))).toBeLessThan(.35)
    expect(filtered[59]).toMatchObject({ pressure: .2, tiltX: 15, timestamp: 472 })

    const fast = Array.from({ length: 6 }, (_, index) => filter.filter({
      ...point(15 + (index + 1) * 40, 0), timestamp: (60 + index) * 8,
    }))
    expect(fast[5].x).toBeGreaterThan(243)
  })
})
