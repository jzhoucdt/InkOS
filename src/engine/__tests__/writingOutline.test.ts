import { getStroke } from 'perfect-freehand'
import { describe, expect, it, vi } from 'vitest'
import type { BrushKind, BrushPreset, Stroke, StrokePoint } from '../../types/ink'
import { buildStrokeOutline } from '../pressure'

vi.mock('perfect-freehand', { spy: true })

const writing = ['fountain', 'gel', 'ballpoint'] as const
const brush = (kind: BrushKind, smoothing = 0): BrushPreset =>
  ({ kind, smoothing, size: 4, id: kind, name: kind, color: '#111111', opacity: 1 })
const line = (length: number, interval = 5, pressure = .6): StrokePoint[] => Array.from({ length: length + 1 },
  (_, index) => ({ x: index, y: 0, pressure, timestamp: interval * index, tiltX: 0, tiltY: 0 }))

function render(points: StrokePoint[], kind: BrushKind, pointerType: Stroke['pointerType'] = 'pen', smoothing = 0) {
  const outline = buildStrokeOutline(points, brush(kind, smoothing), 1, { pointerType })
  const [samples, options] = vi.mocked(getStroke).mock.lastCall!
  return { outline, samples: samples as number[][], options: options! }
}

function height(outline: number[][]) {
  const values = outline.map((point) => point[1])
  return Math.max(...values) - Math.min(...values)
}

function headWidth(outline: number[][], boundary: number) {
  const head = outline.filter(([x]) => x <= boundary)
  for (const [index, [x, y]] of outline.entries()) {
    const [nextX, nextY] = outline[(index + 1) % outline.length]
    if ((x < boundary && nextX > boundary) || (x > boundary && nextX < boundary)) {
      head.push([boundary, y + (nextY - y) * (boundary - x) / (nextX - x)])
    }
  }
  return height(head)
}

function crossSectionWidth(outline: number[][], x: number) {
  const intersections: number[] = []
  for (const [index, [startX, startY]] of outline.entries()) {
    const [endX, endY] = outline[(index + 1) % outline.length]
    if (startX === endX) {
      if (startX === x) intersections.push(startY, endY)
    } else if ((startX <= x && endX >= x) || (endX <= x && startX >= x)) {
      intersections.push(startY + (endY - startY) * (x - startX) / (endX - startX))
    }
  }
  return intersections.length > 0 ? Math.max(...intersections) - Math.min(...intersections) : 0
}

describe('writing brush starts and taps', () => {
  it.each([
    ['fountain', false], ['fountain', true], ['gel', false], ['gel', true],
  ] as const)('keeps the %s head stable from one to eight samples (final: %s)', (kind, isFinal) => {
    const preset = { ...brush(kind, .25), size: 1.4 }
    const points = line(7, 8, .05).map((point) => ({ ...point, x: point.x * 1.1 }))
    const widths = points.map((_, index) => {
      const outline = buildStrokeOutline(points.slice(0, index + 1), preset, 1, { pointerType: 'pen', isFinal })
      return headWidth(outline, 2 * preset.size)
    })

    if (!isFinal) expect(widths[0]).toBeLessThan(preset.size)
    let widest = 0
    for (const [index, width] of widths.entries()) {
      expect(width, `head width at sample ${index + 1}`).toBeGreaterThan(0)
      // Allow for subpixel variation in the vertices of the rounded cap.
      expect(width, `head width at sample ${index + 1}`).toBeGreaterThanOrEqual(widest - .05)
      widest = Math.max(widest, width)
    }
  })

  it.each(['fountain', 'gel'] as const)('keeps the %s head stable as a pen confirms placeholder pressure', (kind) => {
    const preset = { ...brush(kind, .25), size: 1.4 }
    for (const pressure of [0, .5]) {
      const points = line(7, 8, pressure).map((point) => ({ ...point, x: point.x * 1.1 }))
      const widths = [5, 6, 7, 8].map((count) => headWidth(
        buildStrokeOutline(points.slice(0, count), preset, 1, { pointerType: 'pen', isFinal: false }),
        2 * preset.size,
      ))
      for (const width of widths.slice(1)) expect(Math.abs(width - widths[0])).toBeLessThan(.05)
    }
  })

  it.each(['fountain', 'gel'] as const)('eases the final %s head into a taper beyond the dot cutoff', (kind) => {
    const preset = { ...brush(kind, .25), size: 1.4 }
    const widths = [8.99, 9, 9.01, 9.5, 10, 10.5, 11].map((length) => {
      const points = line(12, 8, .05).map((point) => ({ ...point, x: point.x * length / 12 }))
      const outline = buildStrokeOutline(points, preset, 1, { pointerType: 'pen', isFinal: true })
      return headWidth(outline, 2 * preset.size)
    })
    expect(Math.abs(widths[2] - widths[0])).toBeLessThan(.05)
    for (let index = 3; index < widths.length; index++) {
      expect(Math.abs(widths[index] - widths[index - 1])).toBeLessThan(.15)
    }
    if (kind === 'fountain') {
      // Its calibrated base width is close to pencil width, so the low-pressure
      // head may finish slightly wider while the end taper remains gradual.
      expect(widths.at(-1)).toBeLessThan(widths[0] * 1.1)
    } else {
      expect(widths.at(-1)).toBeLessThan(widths[0])
    }
  })

  it.each(writing.flatMap((kind) => [0, 4, 8].map((drift) => ({ kind, drift }))))(
    'keeps a $kind tap with $drift px of drift visibly wide at light pressure', ({ kind, drift }) => {
      const preset = { ...brush(kind, .25), size: 1.4 }
      const outline = buildStrokeOutline(line(drift, 8, .05), preset, 1, { pointerType: 'pen', isFinal: true })

      // Motion lies along X, so Y measures ink thickness independently of drift.
      expect(height(outline)).toBeGreaterThanOrEqual(Math.max(preset.size * .65, 1.35))
    },
  )
})

describe('writing brush morphology', () => {
  it.each(['fountain', 'gel'] as const)('keeps light %s marks above the physical nib floor', (kind) => {
    const preset = { ...brush(kind), size: 1.4 }
    const minimumWidth = Math.max(preset.size * .35, .9)
    const tap = buildStrokeOutline(line(6, 2, .02), preset, 1, { pointerType: 'pen', isFinal: true })
    expect(height(tap)).toBeGreaterThanOrEqual(minimumWidth)

    const lightPoints = line(18, 2, .02)
    const zeroMidpoint = line(18, 2, .02).map((point, index) => index === 9 ? { ...point, pressure: 0 } : point)
    for (const points of [lightPoints, zeroMidpoint]) {
      const outline = buildStrokeOutline(points, preset, 1, { pointerType: 'pen', isFinal: true })
      expect(crossSectionWidth(outline, 9)).toBeGreaterThanOrEqual(minimumWidth)
    }
  })

  it('preserves fountain pressure contrast above the nib floor', () => {
    const preset = { ...brush('fountain'), size: 1.4 }
    const light = buildStrokeOutline(line(60, 2, .15), preset, 1, { pointerType: 'pen' })
    const heavy = buildStrokeOutline(line(60, 2, .9), preset, 1, { pointerType: 'pen' })
    const lightWidth = crossSectionWidth(light, 30)
    const heavyWidth = crossSectionWidth(heavy, 30)
    expect(heavyWidth).toBeGreaterThan(lightWidth * 1.4)
  })

  it.each([
    ['fountain', 10, 14], ['gel', 5.8, 8.8], ['ballpoint', 4, 6.6],
  ] as const)('ramps %s from a full dot to asymmetric eased tapers', (kind, entry, exit) => {
    const dot = render(line(3), kind)
    const medium = render(line(18), kind)
    const long = render(line(100), kind)
    expect(height(dot.outline)).toBeGreaterThan(3)
    for (const [side, maximum] of [['start', entry], ['end', exit]] as const) {
      expect(dot.options[side]?.taper).toBe(0)
      expect(medium.options[side]?.taper).toBeGreaterThan(0)
      expect(medium.options[side]?.taper).toBeLessThan(maximum)
      expect(long.options[side]?.taper).toBeCloseTo(maximum)
      expect(long.options[side]?.easing?.(.5)).toBeGreaterThan(.5)
    }
    for (const { outline } of [medium, long]) {
      const end = Math.max(...outline.map((point) => point[0]))
      for (const position of [0, end]) {
        const tip = outline.filter((point) => point[0] === position)
        expect(tip.length).toBeGreaterThan(1)
        expect(height(tip)).toBeLessThan(height(outline) * .1)
      }
    }
  })

  it.each(writing)('varies %s width with velocity under real and simulated pressure', (kind) => {
    for (const pointer of ['mouse', 'pen', 'touch'] as const) {
      const pressure = pointer === 'pen' ? .6 : .5
      const width = (interval: number) => height(render(line(90, interval, pressure), kind, pointer).outline)
      expect(width(20)).toBeGreaterThan(width(3))
      expect(width(3)).toBeGreaterThan(width(1))
    }
    const points = line(80, 1, .5)
    points.splice(40, 0, { ...points[39], timestamp: 65 })
    for (const point of points.slice(41)) point.timestamp += 26
    const { samples, options } = render(points, kind)
    expect(options.simulatePressure).toBe(false)
    expect(samples[40][2]).toBeGreaterThan(samples[39][2])
    expect(samples[41][2]).toBeGreaterThan(samples[65][2])
    expect(samples[41][2]).toBeLessThan(samples[40][2])
  })

  it('couples fountain most strongly, followed by gel and ballpoint', () => {
    const change = writing.map((kind) => {
      const slow = height(render(line(80, 20), kind).outline)
      return slow / height(render(line(80, 1), kind).outline)
    })
    expect(change[0]).toBeGreaterThan(change[1])
    expect(change[1]).toBeGreaterThan(change[2])
    expect(change[2]).toBeGreaterThan(1)
  })

  it.each(writing)('interpolates sparse %s arcs and pressure while retaining real samples and bounds', (kind) => {
    const points = [[0, 0], [10, 6], [18, 7], [18, 7], [36, 0]].map(([x, y], index) =>
      ({ x, y, pressure: .2 + index * .15, timestamp: index * 8, tiltX: 0, tiltY: 0 }))
    const original = structuredClone(points)
    const { samples, outline } = render(points, kind)
    expect(samples.length).toBeGreaterThan(points.length * 2)
    expect(samples[0].slice(0, 2)).toEqual([0, 0])
    expect(samples.at(-1)?.slice(0, 2)).toEqual([36, 0])
    expect(samples.some(([x, y]) => x > 0 && x < 10 && y > .6 * x + .05)).toBe(true)
    for (const { x, y } of points) expect(samples.some((sample) => sample[0] === x && sample[1] === y)).toBe(true)
    expect(samples.every(([x, y, pressure]) => x >= 0 && x <= 36 && y >= 0 && y <= 7 && pressure >= 0 && pressure <= 1)).toBe(true)
    expect(samples[1][2]).toBeGreaterThan(samples[0][2])
    expect(outline.flat().every(Number.isFinite)).toBe(true)
    expect(render(points, kind, 'pen', 1).samples).toHaveLength(points.length)
    expect(points).toEqual(original)
  })

  it('keeps sharp hooks inside both legs and avoids subdivision of fine straight lines', () => {
    const hook = line(2).map((point, index) => ({ ...point, x: index ? 16 : 0, y: index === 2 ? 20 : 0 }))
    expect(render(hook, 'gel').samples.every(([x, y]) => x === 16 || y === 0)).toBe(true)
    expect(render(line(64), 'gel').samples).toHaveLength(65)
  })

  it.each(['highlighter', 'pencil', 'eraser'] as const)('leaves %s pressure and caps alone', (kind) => {
    const points = line(60).filter((point) => point.x % 10 === 0)
    const { samples, options, outline } = render(points, kind)
    expect(samples).toEqual(points.map(({ x, y, pressure }) => [x, y, pressure]))
    expect(options.start).toMatchObject({ cap: kind !== 'highlighter', taper: 0 })
    expect(options.end).toEqual(options.start)
    expect(render(points.map((point) => ({ ...point, timestamp: 0 })), kind).outline).toEqual(outline)
  })
})
