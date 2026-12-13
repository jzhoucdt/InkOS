import { describe, expect, it } from 'vitest'
import type { SnappedShape, StrokePoint } from '../../types/ink'
import { adjustSnappedShape, computeShapeBBox, recognizeShape } from '../shapeSnap'

function stroke(vertices: number[][]): StrokePoint[] {
  return vertices.map(([x, y], timestamp) => ({ x, y, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp }))
}

function oval(rx: number, ry: number, angle: number, count = 45): StrokePoint[] {
  return stroke(Array.from({ length: count }, (_, index) => {
    const t = index * 2 * Math.PI / (count - 1)
    const u = rx * Math.cos(t)
    const v = ry * Math.sin(t)
    return [30 + u * Math.cos(angle) - v * Math.sin(angle), 60 + u * Math.sin(angle) + v * Math.cos(angle)]
  }))
}

describe('recognizeShape', () => {
  it('snaps a nearly straight stroke to a line', () => {
    expect(recognizeShape(stroke([[10, 20], [35, 44], [75, 87], [110, 120]]))).toEqual({
      kind: 'line', points: [{ x: 10, y: 20 }, { x: 110, y: 120 }],
    })
  })

  it('finds both wings of a one-stroke arrow regardless of stroke direction', () => {
    const points = stroke([[0, 0], [45, 0], [100, 0], [82, 16], [100, 0], [82, -16]])
    const shape = {
      kind: 'arrow', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 82, y: 16 }, { x: 82, y: -16 }],
    }
    expect(recognizeShape(points)).toEqual(shape)
    expect(recognizeShape(points.slice().reverse())).toEqual(shape)
  })

  it('fits a circle with a gap at the closing point', () => {
    const shape = recognizeShape(oval(50, 50, 0).slice(0, -2))
    expect(shape?.kind).toBe('circle')
    expect(shape?.center).toEqual({ x: expect.closeTo(30), y: expect.closeTo(60) })
    expect(shape?.rx).toBeCloseTo(50)
    expect(shape?.ry).toBeCloseTo(50)
  })

  it('fits a rotated ellipse and finds both radii', () => {
    const rotation = 0.7
    const shape = recognizeShape(oval(72, 30, rotation))
    expect(shape?.kind).toBe('ellipse')
    expect(shape?.rx).toBeCloseTo(72)
    expect(shape?.ry).toBeCloseTo(30)
    expect(Math.abs(Math.cos((shape?.angle ?? 0) - rotation))).toBeCloseTo(1)
  })

  it('finds a rectangle starting partway along an edge', () => {
    const shape = recognizeShape(stroke([[50, 0], [100, 0], [150, 0], [150, 24], [150, 50], [0, 50], [0, 0], [49, 1]]))
    expect(shape?.kind).toBe('rectangle')
    expect(shape?.points).toHaveLength(4)
    if (!shape) throw new Error('Expected a snapped rectangle')
    expect(computeShapeBBox(shape)).toEqual({
      minX: expect.closeTo(0), minY: expect.closeTo(0), maxX: expect.closeTo(150), maxY: expect.closeTo(50),
    })
  })

  it('regularizes a rotated nearly square polygon', () => {
    const angle = 0.5
    const points = [[0, 0], [50, 0], [50, 53], [0, 53], [0, 0]].map(([x, y]) => [
      x * Math.cos(angle) - y * Math.sin(angle),
      x * Math.sin(angle) + y * Math.cos(angle),
    ])
    const shape = recognizeShape(stroke(points))
    expect(shape?.kind).toBe('square')
    expect(shape?.points).toHaveLength(4)
    for (const [index, corner] of (shape?.points ?? []).entries()) {
      const next = shape!.points[(index + 1) % 4]
      expect(Math.hypot(next.x - corner.x, next.y - corner.y)).toBeCloseTo(51.5)
    }
  })

  it('finds a triangle after removing samples on the edges', () => {
    const shape = recognizeShape(stroke([[0, 60], [25, 30], [50, 0], [75, 30], [100, 60], [50, 60], [0, 60]]))
    expect(shape?.kind).toBe('triangle')
    expect(shape?.points).toHaveLength(3)
  })

  it('rejects repeated points, a partial arc, and a retraced line', () => {
    expect(recognizeShape([])).toBeNull()
    expect(recognizeShape(stroke([[1, 1], [1, 1]]))).toBeNull()
    expect(recognizeShape(oval(48, 36, 0).slice(0, 22))).toBeNull()
    expect(recognizeShape(stroke([[0, 0], [50, 0], [100, 0], [50, 0], [0, 0]]))).toBeNull()
  })
})

describe('adjustSnappedShape', () => {
  it('rotates and scales the arrow to put its tip under the pointer', () => {
    const shape: SnappedShape = { kind: 'arrow', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 80, y: 10 }, { x: 80, y: -10 }] }
    const adjusted = adjustSnappedShape(shape, { x: 0, y: 0 }, { x: 0, y: 200 })
    expect(adjusted.points).toEqual([
      { x: 0, y: 0 },
      { x: expect.closeTo(0), y: expect.closeTo(200) },
      { x: expect.closeTo(-20), y: expect.closeTo(160) },
      { x: expect.closeTo(20), y: expect.closeTo(160) },
    ])
    expect(shape.points[1]).toEqual({ x: 100, y: 0 })
  })

  it('adjusts the rotated radii around an ellipse center', () => {
    const center = { x: 30, y: 60 }
    const shape: SnappedShape = { kind: 'ellipse', center, rx: 30, ry: 10, angle: 0, points: [] }
    const adjusted = adjustSnappedShape(shape, center, { x: 30, y: 120 })
    expect(adjusted).toMatchObject({ center, rx: 60, ry: 20, angle: expect.closeTo(Math.PI / 2) })
    expect(computeShapeBBox(adjusted, 3)).toEqual({
      minX: expect.closeTo(7), minY: expect.closeTo(-3), maxX: expect.closeTo(53), maxY: expect.closeTo(123),
    })
  })
})

describe('computeShapeBBox', () => {
  it('includes the arrow wings and optional padding', () => {
    const shape: SnappedShape = { kind: 'arrow', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 80, y: 10 }, { x: 80, y: -10 }] }
    expect(computeShapeBBox(shape, 2)).toEqual({ minX: -2, minY: -12, maxX: 102, maxY: 12 })
    expect(computeShapeBBox({ kind: 'line', points: [] })).toEqual({ minX: 0, minY: 0, maxX: 0, maxY: 0 })
  })
})
