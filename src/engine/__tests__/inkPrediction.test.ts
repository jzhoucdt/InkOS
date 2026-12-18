import { describe, expect, it, vi } from 'vitest'
import type { StrokePoint } from '../../types/ink'
import { buildPredictedStrokePoints, type InkPredictionOptions } from '../inkPrediction'

function point(position: number, timestamp: number, height = 0): StrokePoint {
  return { x: position, y: height, timestamp, pressure: 0.6, tiltX: -12, tiltY: 20 }
}

function move(clientX: number, timeStamp: number, overrides: Partial<PointerEvent> = {}): PointerEvent {
  return { type: 'pointermove', pointerId: 7, clientX, clientY: 50, timeStamp, pressure: 1, ...overrides } as PointerEvent
}

function nativeOptions(...samples: PointerEvent[]) {
  const getPredictedEvents = vi.fn(() => samples)
  const event = move(120, 16, { getPredictedEvents })
  const project = vi.fn((sample: PointerEvent): StrokePoint | null => ({
    ...point(sample.clientX - 100, sample.timeStamp, sample.clientY - 50), pressure: sample.pressure,
  }))
  return { zoom: 1, event, project, getPredictedEvents }
}

const real = [point(0, 0), point(10, 8), point(20, 16)]

function excursion(start: StrokePoint, preview: StrokePoint[]) {
  let distance = 0
  let previous = start
  for (const sample of preview) {
    distance += Math.hypot(sample.x - previous.x, sample.y - previous.y)
    previous = sample
  }
  return distance
}

describe('live freehand prediction guards', () => {
  it.each<Partial<InkPredictionOptions>>([
    { gesture: 'erase' }, { gesture: 'laser' }, { gesture: 'shape' }, { ruler: true }, { snapped: true },
    { zoom: 0 }, { zoom: -1 }, { zoom: NaN }, { zoom: Infinity },
    { maxScreenPx: 0 }, { maxScreenPx: -1 }, { maxScreenPx: NaN }, { maxScreenPx: Infinity },
  ])('skips ineligible input %j before reading predictions', (overrides) => {
    const options = nativeOptions(move(125, 20))
    expect(buildPredictedStrokePoints(real, { ...options, ...overrides })).toEqual([])
    expect(options.getPredictedEvents).not.toHaveBeenCalled()
  })

  it.each(['pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture'])('returns no tip on %s', (type) => {
    expect(buildPredictedStrokePoints(real, { zoom: 1, event: move(120, 16, { type }) })).toEqual([])
  })

  it('rejects taps, stationary contacts, stalls and malformed real samples on both paths', () => {
    const options = nativeOptions(move(125, 20))
    for (const points of [
      [], [point(20, 16)], [point(20, 8), point(20, 16)], [point(10, 0), point(20, 24.01)],
      [point(10, 16), point(20, 16)], [point(10, 17), point(20, 16)], [point(10, NaN), point(20, 16)],
      [point(NaN, 8), point(20, 16)], [point(10, 8), point(20, 16, Infinity)],
      [point(0, 8), point(10, 8), point(20, 16)], [point(Infinity, 0), point(10, 8), point(20, 16)],
    ]) {
      expect(buildPredictedStrokePoints(points, options)).toEqual([])
      expect(buildPredictedStrokePoints(points, { zoom: 1 })).toEqual([])
    }
    expect(options.getPredictedEvents).not.toHaveBeenCalled()
  })

  it('allows exactly 24 ms and measures the 1.5 px threshold in screen space', () => {
    const points = [point(0, 0), point(0.75, 24)]
    expect(buildPredictedStrokePoints(points, { zoom: 1.99 })).toEqual([])
    expect(buildPredictedStrokePoints(points, { zoom: 2 })).toHaveLength(2)
  })

  it.each([32.01, -33, 90, -120, 180])('suppresses a %d degree hook before projection', (degrees) => {
    const angle = degrees * Math.PI / 180
    const points = [point(-10, 0), point(0, 8), point(10 * Math.cos(angle), 16, 10 * Math.sin(angle))]
    const options = nativeOptions(move(125, 20))
    expect(buildPredictedStrokePoints(points, options)).toEqual([])
    expect(options.getPredictedEvents).not.toHaveBeenCalled()
    expect(buildPredictedStrokePoints(points, { zoom: 1 })).toEqual([])
  })

  it('allows the 32 degree boundary and ignores older turns', () => {
    const angle = 32 * Math.PI / 180
    const points = [point(-10, 0, 20), point(-10, 8), point(0, 16), point(10 * Math.cos(angle), 24, 10 * Math.sin(angle))]
    expect(buildPredictedStrokePoints(points, { zoom: 1 })).toHaveLength(2)
  })

  it('compares speeds across unequal intervals and accepts exactly 55 percent', () => {
    const slowed = [point(0, 0), point(10, 5), point(20.99, 15)]
    const options = nativeOptions(move(125, 20))
    expect(buildPredictedStrokePoints(slowed, options)).toEqual([])
    expect(options.getPredictedEvents).not.toHaveBeenCalled()
    expect(buildPredictedStrokePoints([point(0, 0), point(10, 5), point(21, 15)], { zoom: 1 })).toHaveLength(2)
    expect(buildPredictedStrokePoints([point(0, 0), point(10, 10), point(14, 14)], { zoom: 1 })).toHaveLength(2)
  })
})

describe('native pointer prediction', () => {
  it('projects only the first two usable samples into world space and tapers from real pressure', () => {
    const options = nativeOptions(move(123, 19, { clientY: 51 }), move(127, 23), move(132, 27))
    const preview = buildPredictedStrokePoints(real, options)
    expect(options.getPredictedEvents).toHaveBeenCalledOnce()
    expect(options.project).toHaveBeenCalledTimes(2)
    expect(preview).toMatchObject([{ x: 23, y: 1, timestamp: 19 }, { x: 27, y: 0, timestamp: 23 }])
    expect(preview[0].pressure).toBeLessThan(real[2].pressure)
    expect(preview[1].pressure).toBeLessThan(preview[0].pressure)
    expect(preview[1].pressure).toBeGreaterThan(0)
  })

  it('filters non-finite, out-of-bounds, mismatched and out-of-frame events before projection', () => {
    const valid = move(125, 28)
    const options = nativeOptions(
      move(Infinity, 17), move(125, 18, { clientY: NaN }), move(0, 19, { clientY: 0 }), move(500, 20),
      move(124, 20, { pointerId: 3 }), move(123, 16), move(123, NaN), move(124, 33), valid,
    )
    expect(buildPredictedStrokePoints(real, options)).toMatchObject([{ x: 25, timestamp: 28 }])
    expect(options.project).toHaveBeenCalledExactlyOnceWith(valid)
  })

  it('fails closed for rejected projections, invalid coordinates, stale timestamps and reversals', () => {
    const options = nativeOptions(...[17, 18, 19, 20, 21, 22].map(timestamp => move(125, timestamp)))
    options.project.mockReturnValueOnce(null).mockReturnValueOnce(point(NaN, 18))
      .mockReturnValueOnce(point(25, 19, Infinity)).mockReturnValueOnce(point(25, 16))
      .mockReturnValueOnce(point(19, 21)).mockReturnValueOnce(point(20, 22))
    expect(buildPredictedStrokePoints(real, options)).toEqual([])
  })

  it('skips a duplicate, backward step and out-of-order sample after the first prediction', () => {
    const options = nativeOptions(move(125, 20), move(125, 21), move(123, 22), move(127, 19), move(129, 24))
    expect(buildPredictedStrokePoints(real, options)).toMatchObject([{ x: 25 }, { x: 29 }])
  })

  it('spends a single distance budget across a curved two-step tip', () => {
    const options = nativeOptions(move(124, 20, { clientY: 53 }), move(136, 24, { clientY: 48 }))
    const preview = buildPredictedStrokePoints(real, { ...options, zoom: 2, maxScreenPx: 18 })
    expect(preview).toHaveLength(2)
    expect(excursion(real[2], preview)).toBeCloseTo(9)
  })

  it('clips even the first sample to 1.35 times the last segment and stops', () => {
    const options = nativeOptions(move(180, 21), move(190, 25))
    const preview = buildPredictedStrokePoints(real, options)
    expect(preview).toHaveLength(1)
    expect(preview[0].x).toBeCloseTo(33.5)
    expect(preview[0].y).toBe(0)
    expect(options.project).toHaveBeenCalledOnce()
  })
})

describe('damped velocity fallback', () => {
  it('continues diagonal motion for 12 ms with decreasing step lengths from just two contacts', () => {
    const start = point(6, 12, -8)
    const preview = buildPredictedStrokePoints([point(0, 0), start], { zoom: 1 })
    expect(preview).toHaveLength(2)
    const [first, second] = preview
    expect(first.timestamp).toBe(18)
    expect(second.timestamp).toBe(24)
    expect(first.x - start.x).toBeGreaterThan(second.x - first.x)
    expect(second.x).toBeCloseTo(10.8)
    expect(second.y).toBeCloseTo(-14.4)
    expect(excursion(start, preview)).toBeCloseTo(8)
    expect(first.pressure).toBeLessThan(start.pressure)
    expect(second.pressure).toBeLessThan(first.pressure)
    expect(second).toMatchObject({ tiltX: -12, tiltY: 20 })
  })

  it('uses the same fallback when native predictions are absent, empty or throw', () => {
    const expected = buildPredictedStrokePoints(real, { zoom: 1 })
    const options = nativeOptions()
    expect(buildPredictedStrokePoints(real, { ...options, event: move(120, 16) })).toEqual(expected)
    expect(buildPredictedStrokePoints(real, options)).toEqual(expected)
    options.getPredictedEvents.mockImplementation(() => { throw new Error('Unavailable') })
    expect(buildPredictedStrokePoints(real, options)).toEqual(expected)
    expect(options.project).not.toHaveBeenCalled()
  })

  it.each([[2, 1, 2.7], [40, 1, 24], [40, 4, 6], [40, 0.5, 48]])(
    'caps a %d unit segment at zoom %d to %d world units', (length, zoom, expected) => {
      const start = point(length, 2)
      const preview = buildPredictedStrokePoints([point(0, 0), start], { zoom })
      expect(excursion(start, preview)).toBeCloseTo(expected)
    },
  )

  it.each([-1, 0, 2, NaN, Infinity])('keeps pressure finite and bounded for %s', (pressure) => {
    const preview = buildPredictedStrokePoints([real[1], { ...real[2], pressure }], { zoom: 1 })
    expect(preview[0].pressure).toBeLessThanOrEqual(1)
    expect(preview[1].pressure).toBeLessThanOrEqual(preview[0].pressure)
    expect(preview[1].pressure).toBeGreaterThanOrEqual(0)
  })
})

it('respects the strict cap after rounding world coordinates on both paths', () => {
  for (const offset of [0, 1_000_000, -1_000_000]) {
    const start = point(offset + 7, 16)
    const points = [point(offset, 14), start]
    const options = nativeOptions(move(123, 20), move(138, 24))
    options.project.mockReturnValueOnce(point(offset + 10, 20, 1)).mockReturnValueOnce(point(offset + 25, 24))
    for (const mode of [options, { zoom: 1 }]) {
      const distance = excursion(start, buildPredictedStrokePoints(points, mode))
      expect(distance).toBeCloseTo(7 * 1.35)
      expect(distance).toBeLessThanOrEqual(7 * 1.35)
    }
  }
})

it('keeps previews detached from stroke.points and discards previous predictions between calls', () => {
  const stroke = { points: Object.freeze(real.map(sample => Object.freeze({ ...sample }))) }
  const projected = Object.freeze(point(24, 20))
  const options = nativeOptions(move(124, 20))
  options.project.mockReturnValue(projected)
  const native = buildPredictedStrokePoints(stroke.points, options)
  native[0].x = -1
  const fallback = buildPredictedStrokePoints(stroke.points, { zoom: 1 })
  fallback[0].pressure = 0
  expect(buildPredictedStrokePoints(stroke.points, options)).toMatchObject([{ x: 24 }])
  expect(buildPredictedStrokePoints(stroke.points, { zoom: 1, snapped: true })).toEqual([])
  expect(stroke.points).toEqual(real)
  expect(projected).toEqual(point(24, 20))
})
