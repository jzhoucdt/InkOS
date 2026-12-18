import { describe, expect, it } from 'vitest'
import { filterPointsWithOneEuro, OneEuroFilter } from '../inkFilter'
import { smoothPoints } from '../pressure'

const hook = (exitX: number) => [[0, 0], [5, 0], [10, 0], [15, 0], [exitX, 5], [exitX * 2 - 15, 10]]
  .map(([x, y], index) => ({ x, y, timestamp: index * 8, pressure: index / 6, tiltX: index, tiltY: -index }))

describe('adaptive position filtering', () => {
  it('clones the derivative, position and turn history independently', () => {
    const points = hook(11)
    const original = new OneEuroFilter(.6, { minCutoff: 2, dCutoff: 3, beta: .04, cornerBoost: 8 })
    points.slice(0, 4).forEach((point) => original.filter(point))
    const branch = original.clone()
    const alternative = original.clone()
    const expected = points.slice(4).map((point) => original.filter(point))
    expect(alternative.filter({ ...points[4], x: 30 })).not.toEqual(expected[0])
    expect(points.slice(4).map((point) => branch.filter(point))).toEqual(expected)
    expect(new OneEuroFilter(-1).clone().filter(points[0])).toBe(points[0])
  })

  it('keeps fixed endpoints and every sensor value without writing into source samples', () => {
    const points = Object.freeze(hook(15).map((point) => Object.freeze(point)))
    const filtered = filterPointsWithOneEuro(points, .6)
    expect(filtered[0]).toBe(points[0])
    expect(filtered.at(-1)).toBe(points.at(-1))
    expect(filtered[2].x).toBeLessThan(points[2].x)
    for (const [index, { pressure, tiltX, tiltY, timestamp }] of points.entries()) {
      expect(filtered[index]).toMatchObject({ pressure, tiltX, tiltY, timestamp })
    }
    expect(filterPointsWithOneEuro(points, 0)).toEqual(points)
    expect(filterPointsWithOneEuro([], .5)).toEqual([])
  })

  it.each([15, 11])('retains the fold and cuts lag on exit toward x=%s', (exitX) => {
    const points = hook(exitX)
    const boosted = filterPointsWithOneEuro(points, .65)
    const plain = filterPointsWithOneEuro(points, .65, { cornerBoost: 0 })
    const disabled = filterPointsWithOneEuro(points, .65, { cornerAngleDeg: 155 })
    expect(disabled).toEqual(plain)
    expect(boosted[3]).toEqual(points[3])
    expect(plain[3].x).toBeLessThan(points[3].x - 1)
    expect(5 - boosted[4].y).toBeLessThan((5 - plain[4].y) * .4)
    const corner = smoothPoints(points, .75)[3]
    const uniform = smoothPoints(points, .75, undefined, false)[3]
    expect(Math.hypot(15 - corner.x, corner.y)).toBeLessThan(.2 * Math.hypot(15 - uniform.x, uniform.y))
  })

  it('attenuates jitter while keeping up with rapid sweeps', () => {
    const filter = new OneEuroFilter()
    const jitter = Array.from({ length: 80 }, (_, index) =>
      filter.filter({ x: index * .2, y: index % 2 ? .75 : -.75, timestamp: index * 8 }).y).slice(-30)
    expect(Math.max(...jitter) - Math.min(...jitter)).toBeLessThan(.35)
    const sweep = Array.from({ length: 6 }, (_, index) =>
      filter.filter({ x: 56 + 40 * index, y: 0, timestamp: (index + 80) * 8 }))
    expect(sweep[5].x).toBeGreaterThan(244)
  })

  it.each([0, -1, 101, NaN, undefined])('uses exactly 8 ms when the interval is %s', (interval) => {
    const coordinates = (step?: number) => filterPointsWithOneEuro(hook(15).map((point, index) =>
      ({ x: point.x, y: point.y, timestamp: step === undefined ? undefined : index * step })), .4)
      .map(({ x, y }) => [x, y])
    expect(coordinates(interval)).toEqual(coordinates(8))
    expect(coordinates(100)).not.toEqual(coordinates(8))
  })
})
