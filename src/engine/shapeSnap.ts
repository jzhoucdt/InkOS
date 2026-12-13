import type { BBox, SnappedShape, StrokePoint } from '../types/ink'
import { levelShapeRotation, snapAspectRatio, snapLine, type MagneticSnapGuide, type MagneticSnapOptions } from './magneticSnap'

type Point = { x: number; y: number }

const epsilon = 1e-8
const fullTurn = 2 * Math.PI

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function distanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared === 0) return distance(point, start)

  const projection = ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared
  const t = Math.min(1, Math.max(0, projection))
  return Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy)
}

function pointBounds(points: Point[]): BBox {
  if (points.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 }

  const { x, y } = points[0]
  const bounds = { minX: x, minY: y, maxX: x, maxY: y }
  for (const point of points) {
    bounds.minX = Math.min(bounds.minX, point.x)
    bounds.minY = Math.min(bounds.minY, point.y)
    bounds.maxX = Math.max(bounds.maxX, point.x)
    bounds.maxY = Math.max(bounds.maxY, point.y)
  }
  return bounds
}

function farthestPointIndex(points: Point[], anchor: Point): number {
  let farthest = 0
  let extent = 0
  for (let index = 0; index < points.length; index += 1) {
    const length = distance(points[index], anchor)
    if (length > extent) {
      farthest = index
      extent = length
    }
  }
  return farthest
}

/** Ramer–Douglas–Peucker simplification of an open polyline. */
function simplify(points: Point[], tolerance: number): Point[] {
  const keep = new Set([0, points.length - 1])
  const ranges = [[0, points.length - 1]]

  while (ranges.length > 0) {
    const [start, end] = ranges.pop()!
    let split = start
    let maximum = tolerance
    for (let index = start + 1; index < end; index += 1) {
      const error = distanceToSegment(points[index], points[start], points[end])
      if (error > maximum) {
        split = index
        maximum = error
      }
    }
    if (split !== start) {
      keep.add(split)
      ranges.push([start, split], [split, end])
    }
  }

  return points.filter((_, index) => keep.has(index))
}

function findCorners(points: Point[], size: number): Point[] {
  const first = farthestPointIndex(points, points[0])
  const second = farthestPointIndex(points, points[first])
  const start = Math.min(first, second)
  const end = Math.max(first, second)
  const firstArc = simplify(points.slice(start, end + 1), size * 0.035)
  const secondArc = simplify([...points.slice(end), ...points.slice(0, start + 1)], size * 0.035)
  const corners = [...firstArc.slice(0, -1), ...secondArc.slice(0, -1)]

  // The cut between arcs can leave points in the middle of otherwise straight edges.
  return corners.filter((point, index) => {
    const previous = corners[(index + corners.length - 1) % corners.length]
    const next = corners[(index + 1) % corners.length]
    return distanceToSegment(point, previous, next) > size * 0.022
  })
}

function recognizeArrow(points: Point[], size: number): SnappedShape | null {
  const [tail, tip, ...head] = simplify(points, size * 0.02)
  if (head.length < 2) return null

  const shaftLength = distance(tail, tip)
  if (shaftLength < size * 0.58) return null

  const x = (tip.x - tail.x) / shaftLength
  const y = (tip.y - tail.y) / shaftLength
  let positiveWing: Point | undefined
  let negativeWing: Point | undefined
  let positiveExtent = shaftLength * 0.04
  let negativeExtent = -positiveExtent

  for (const point of head) {
    const dx = point.x - tip.x
    const dy = point.y - tip.y
    const back = -(dx * x + dy * y)
    const side = dy * x - dx * y
    if (back < -shaftLength * 0.05 || back > shaftLength * 0.45 || Math.abs(side) > shaftLength * 0.4) {
      return null
    }
    if (back < shaftLength * 0.035 || Math.abs(side) < back * 0.2 || Math.abs(side) > back * 2.5) continue
    if (side > positiveExtent) {
      positiveExtent = side
      positiveWing = point
    }
    if (side < negativeExtent) {
      negativeExtent = side
      negativeWing = point
    }
  }

  return positiveWing && negativeWing ? { kind: 'arrow', points: [tail, tip, positiveWing, negativeWing] } : null
}

function rectanglePoints(center: Point, width: number, height: number, axis: Point, orientation: number): Point[] {
  return [[-width / 2, -height / 2], [width / 2, -height / 2], [width / 2, height / 2], [-width / 2, height / 2]]
    .map(([u, v]) => ({ x: center.x + u * axis.x - v * axis.y * orientation, y: center.y + u * axis.y + v * axis.x * orientation }))
}

function fitRectangle(corners: Point[]): SnappedShape | null {
  const edges = corners.map((corner, index) => {
    const next = corners[(index + 1) % corners.length]
    return { x: next.x - corner.x, y: next.y - corner.y }
  })
  const lengths = edges.map(({ x, y }) => Math.hypot(x, y))
  const directions = edges.map(({ x, y }, index) => ({ x: x / lengths[index], y: y / lengths[index] }))
  const [first, second, third] = directions
  const orientation = Math.sign(first.x * second.y - first.y * second.x)

  const rectangular = directions.every((edge, index) => {
    const next = directions[(index + 1) % directions.length]
    const oppositeLength = lengths[(index + 2) % lengths.length]
    const dot = edge.x * next.x + edge.y * next.y
    const cross = edge.x * next.y - edge.y * next.x
    return Math.abs(dot) <= 0.26 && Math.sign(cross) === orientation
      && Math.min(lengths[index], oppositeLength) / Math.max(lengths[index], oppositeLength) >= 0.72
  })
  if (!rectangular) return null

  const center = corners.reduce((sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4 }), { x: 0, y: 0 })
  const angle = Math.atan2(first.y - third.y, first.x - third.x)
  const width = (lengths[0] + lengths[2]) / 2
  const height = (lengths[1] + lengths[3]) / 2
  return {
    kind: Math.abs(width - height) <= epsilon ? 'square' : 'rectangle',
    angle,
    points: rectanglePoints(center, width, height, { x: Math.cos(angle), y: Math.sin(angle) }, orientation),
  }
}

/** Least squares for the normalized equation ax² + bxy + cy² + dx + ey = 1. */
function fitConic(points: Point[], origin: Point, scale: number): number[] | null {
  const matrix = Array.from({ length: 5 }, () => Array<number>(6).fill(0))
  for (const point of points) {
    const x = (point.x - origin.x) / scale
    const y = (point.y - origin.y) / scale
    const terms = [x * x, x * y, y * y, x, y, 1]
    matrix.forEach((row, index) => {
      terms.forEach((term, column) => { row[column] += terms[index] * term })
    })
  }

  for (let column = 0; column < matrix.length; column += 1) {
    let pivot = column
    for (let row = column + 1; row < matrix.length; row += 1) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row
    }

    const divisor = matrix[pivot][column]
    if (Math.abs(divisor) <= epsilon) return null
    const normalized = matrix[pivot].map((value) => value / divisor)
    matrix[pivot] = matrix[column]
    matrix[column] = normalized
    matrix.forEach((row, index) => {
      if (index === column) return
      const factor = row[column]
      matrix[index] = row.map((value, slot) => value - factor * normalized[slot])
    })
  }

  return matrix.map((row) => row[5])
}

function ellipsePoints(center: Point, rx: number, ry: number, angle: number): Point[] {
  const cosine = Math.cos(angle)
  const sine = Math.sin(angle)
  return Array.from({ length: 32 }, (_, index) => {
    const direction = index * fullTurn / 32
    const x = rx * Math.cos(direction)
    const y = ry * Math.sin(direction)
    return { x: center.x + x * cosine - y * sine, y: center.y + x * sine + y * cosine }
  })
}

function fitEllipse(points: Point[], bounds: BBox, size: number): SnappedShape | null {
  if (points.length < 6) return null

  const origin = { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 }
  const coefficients = fitConic(points, origin, size)
  if (!coefficients) return null

  const [a, b, c, d, e] = coefficients
  const determinant = 4 * a * c - b * b
  if (a <= 0 || determinant <= 0) return null

  const x = (b * e - 2 * c * d) / determinant
  const y = (b * d - 2 * a * e) / determinant
  const level = 1 - (d * x + e * y) / 2
  const halfDifference = Math.hypot(a - c, b) / 2
  const halfTrace = (a + c) / 2
  const rx = size * Math.sqrt(level / (halfTrace - halfDifference))
  const ry = size * Math.sqrt(level / (halfTrace + halfDifference))
  if (ry < size * 0.04 || rx > size) return null

  const center = { x: origin.x + x * size, y: origin.y + y * size }
  const angle = Math.atan2(b, a - c) / 2 + Math.PI / 2
  const cosine = Math.cos(angle)
  const sine = Math.sin(angle)

  let totalError = 0
  let angularTravel = 0
  let angularSweep = 0
  let previousAngle = 0
  let startAngle = 0
  for (const [index, point] of points.entries()) {
    const dx = point.x - center.x
    const dy = point.y - center.y
    const u = (dx * cosine + dy * sine) / rx
    const v = (dy * cosine - dx * sine) / ry
    const error = Math.abs(Math.hypot(u, v) - 1)
    if (error > 0.25) return null
    totalError += error

    const sampleAngle = Math.atan2(v, u)
    if (index === 0) {
      startAngle = sampleAngle
    } else {
      const step = angleBetween(previousAngle, sampleAngle)
      angularTravel += Math.abs(step)
      angularSweep += step
    }
    previousAngle = sampleAngle
  }

  const closingStep = angleBetween(previousAngle, startAngle)
  if (Math.abs(angularSweep + closingStep) < fullTurn * 0.95
    || angularTravel + Math.abs(closingStep) > fullTurn * 1.35
    || totalError / points.length > 0.10) return null

  if (Math.abs(rx - ry) <= epsilon) {
    const radius = (rx + ry) / 2
    return { kind: 'circle', center, rx: radius, ry: radius, angle: 0, points: ellipsePoints(center, radius, radius, 0) }
  }

  return { kind: 'ellipse', center, rx, ry, angle, points: ellipsePoints(center, rx, ry, angle) }
}

function angleBetween(start: number, end: number): number {
  const difference = end - start
  return Math.atan2(Math.sin(difference), Math.cos(difference))
}

/** The arrow stores [tail, tip, wing1, wing2]. Closed perimeters omit a duplicate start. */
function fitShape(points: StrokePoint[]): SnappedShape | null {
  const path: Point[] = []
  for (const { x, y } of points) {
    const previous = path[path.length - 1]
    if (Number.isFinite(x) && Number.isFinite(y) && (!previous || x !== previous.x || y !== previous.y)) {
      path.push({ x, y })
    }
  }
  if (path.length < 2) return null

  const bounds = pointBounds(path)
  const size = Math.hypot(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY)
  if (size <= epsilon) return null

  const first = path[0]
  const last = path[path.length - 1]
  const chord = distance(first, last)
  const length = path.reduce((total, point, index) => index === 0 ? total : total + distance(point, path[index - 1]), 0)
  if (chord / length >= 0.95 && path.every((point) => distanceToSegment(point, first, last) <= size * 0.045)) {
    return { kind: 'line', points: [first, last] }
  }

  const closed = chord <= size * 0.23 && chord <= length * 0.15
  if (!closed) return recognizeArrow(path, size) ?? recognizeArrow(path.slice().reverse(), size)

  if (chord <= epsilon) path.pop()
  const corners = findCorners(path, size)
  if (corners.length === 3) return { kind: 'triangle', points: corners }
  if (corners.length === 4) {
    const rectangle = fitRectangle(corners)
    if (rectangle) return rectangle
  }
  return fitEllipse(path, bounds, size)
}

export function recognizeShape(points: StrokePoint[], options?: MagneticSnapOptions): SnappedShape | null {
  return recognizeShapeWithGuide(points, options)?.shape ?? null
}

export function recognizeShapeWithGuide(points: StrokePoint[], options?: MagneticSnapOptions, constrain = false) {
  const fitted = fitShape(points)
  return fitted ? { fitted, ...snapRecognizedShape(fitted, options, constrain) } : null
}

export function snapRecognizedShape(shape: SnappedShape, options: MagneticSnapOptions = {}, constrain = false): {
  shape: SnappedShape; guide?: MagneticSnapGuide;
} {
  if (shape.kind === 'line' || shape.kind === 'arrow') {
    const [start, end, ...wings] = shape.points
    if (!start || !end) return { shape }
    const snapped = snapLine(start, end, options, constrain)
    if (!snapped.guide && !constrain) return { shape }
    const rotation = angleBetween(Math.atan2(end.y - start.y, end.x - start.x),
      Math.atan2(snapped.end.y - snapped.start.y, snapped.end.x - snapped.start.x))
    const cosine = Math.cos(rotation), sine = Math.sin(rotation)
    const points = [snapped.start, snapped.end, ...wings.map((wing) => {
      const x = wing.x - end.x, y = wing.y - end.y
      return { x: snapped.end.x + x * cosine - y * sine, y: snapped.end.y + x * sine + y * cosine }
    })]
    return { shape: { ...shape, points }, guide: snapped.guide }
  }
  if (options.enabled === false) return { shape }

  if ((shape.kind === 'ellipse' || shape.kind === 'circle') && shape.center && shape.rx !== undefined && shape.ry !== undefined) {
    const { center } = shape
    let { rx, ry, angle = 0 } = shape
    const side = snapAspectRatio(2 * rx, 2 * ry)
    const turns = levelShapeRotation(angle)
    if (side === undefined && (turns === undefined || shape.kind === 'circle')) return { shape }
    if (side !== undefined) rx = ry = side / 2
    else if (turns !== undefined && turns % 2) [rx, ry] = [ry, rx]
    const kind = side === undefined ? shape.kind : 'circle'
    angle = 0
    return { shape: { kind, center, rx, ry, angle, points: ellipsePoints(center, rx, ry, angle) }, guide: {
      label: side === undefined ? '已拉正' : '1:1',
      start: { x: center.x - rx, y: center.y - (side === undefined ? 0 : ry) },
      end: { x: center.x + rx, y: center.y + (side === undefined ? 0 : ry) },
    } }
  }

  if ((shape.kind === 'rectangle' || shape.kind === 'square') && shape.points.length === 4) {
    const [a, b, c, d] = shape.points
    const width = distance(a, b), height = distance(a, d)
    const angle = Math.atan2(b.y - a.y, b.x - a.x)
    const turns = levelShapeRotation(angle)
    const side = snapAspectRatio(width, height)
    if (turns === undefined && side === undefined) return { shape }
    const axis = turns === undefined ? { x: Math.cos(angle), y: Math.sin(angle) } :
      { x: Math.round(Math.cos(turns * Math.PI / 2)), y: Math.round(Math.sin(turns * Math.PI / 2)) }
    const orientation = Math.sign((b.x - a.x) * (d.y - a.y) - (b.y - a.y) * (d.x - a.x))
    const center = { x: (a.x + c.x) / 2, y: (a.y + c.y) / 2 }
    const points = rectanglePoints(center, side ?? width, side ?? height, axis, orientation)
    return { shape: { ...shape, kind: side === undefined ? shape.kind : 'square', points,
      angle: turns === undefined ? angle : 0 }, guide: {
      label: side === undefined ? '已拉正' : '1:1', start: points[0], end: points[side === undefined ? 1 : 2],
    } }
  }
  return { shape }
}

/** Resize and rotate around the fixed anchor. The handle is the tip for a line or arrow, the major axis endpoint for a centered ellipse, and otherwise the farthest point. */
export function adjustSnappedShape(shape: SnappedShape, anchor: Point, current: Point): SnappedShape {
  const elliptical = shape.kind === 'circle' || shape.kind === 'ellipse'
  const angle = shape.angle ?? 0
  let handle = shape.points[farthestPointIndex(shape.points, anchor)]
  if ((shape.kind === 'line' || shape.kind === 'arrow') && shape.points[1]
    && distance(anchor, shape.points[1]) > epsilon) {
    handle = shape.points[1]
  } else if (elliptical && shape.center && shape.rx !== undefined && distance(anchor, shape.center) <= epsilon) {
    handle = { x: anchor.x + shape.rx * Math.cos(angle), y: anchor.y + shape.rx * Math.sin(angle) }
  }
  if (!handle || distance(anchor, handle) <= epsilon) return shape

  const scale = distance(anchor, current) / distance(anchor, handle)
  const rotation = Math.atan2(current.y - anchor.y, current.x - anchor.x)
    - Math.atan2(handle.y - anchor.y, handle.x - anchor.x)
  const cosine = Math.cos(rotation) * scale
  const sine = Math.sin(rotation) * scale
  const transform = (point: Point): Point => ({
    x: anchor.x + (point.x - anchor.x) * cosine - (point.y - anchor.y) * sine,
    y: anchor.y + (point.x - anchor.x) * sine + (point.y - anchor.y) * cosine,
  })

  return {
    ...shape,
    points: shape.points.map(transform),
    ...(shape.center && { center: transform(shape.center) }),
    ...(shape.rx !== undefined && { rx: shape.rx * scale }),
    ...(shape.ry !== undefined && { ry: shape.ry * scale }),
    ...(elliptical || shape.angle !== undefined ? { angle: angle + rotation } : {}),
  }
}

/** The bounding box of a rotated ellipse is computed from its axes. */
export function computeShapeBBox(shape: SnappedShape, padding = 0): BBox {
  let bounds = pointBounds(shape.points)
  if ((shape.kind === 'circle' || shape.kind === 'ellipse') && shape.center
    && shape.rx !== undefined && shape.ry !== undefined) {
    const cosine = Math.cos(shape.angle ?? 0)
    const sine = Math.sin(shape.angle ?? 0)
    const halfWidth = Math.hypot(shape.rx * cosine, shape.ry * sine)
    const halfHeight = Math.hypot(shape.rx * sine, shape.ry * cosine)
    bounds = {
      minX: shape.center.x - halfWidth,
      minY: shape.center.y - halfHeight,
      maxX: shape.center.x + halfWidth,
      maxY: shape.center.y + halfHeight,
    }
  }

  const inset = Number.isFinite(padding) ? Math.max(0, padding) : 0
  return { minX: bounds.minX - inset, minY: bounds.minY - inset, maxX: bounds.maxX + inset, maxY: bounds.maxY + inset }
}
