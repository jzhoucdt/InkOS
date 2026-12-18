import type { StrokePoint } from '../types/ink'
import { isValidCoalescedPoint } from './inkFilter'

export interface InkPredictionOptions {
  zoom: number
  event?: PointerEvent
  project?: (event: PointerEvent) => StrokePoint | null
  gesture?: string
  ruler?: boolean
  snapped?: boolean
  maxScreenPx?: number
}

const minimumTurnCosine = Math.cos(32 * Math.PI / 180)
const frameMs = 1000 / 60
const pressureTaper = [0.92, 0.84] as const

export function canPredictInk({ gesture = 'draw', ruler, snapped, event, zoom, maxScreenPx = 24 }: InkPredictionOptions): boolean {
  return gesture === 'draw' && !ruler && !snapped && (!event || event.type === 'pointermove') &&
    Number.isFinite(zoom) && zoom > 0 && Number.isFinite(maxScreenPx) && maxScreenPx > 0
}

export function isValidPredictedEvent(sample: PointerEvent, event: PointerEvent): boolean {
  const ahead = sample.timeStamp - event.timeStamp
  return sample.pointerId === event.pointerId && ahead > 0 && ahead <= frameMs &&
    isValidCoalescedPoint(sample, event, event)
}

function readPredictions(event: PointerEvent): PointerEvent[] {
  try {
    return event.getPredictedEvents?.() ?? []
  } catch {
    return []
  }
}

export function buildPredictedStrokePoints(points: readonly StrokePoint[], options: InkPredictionOptions): StrokePoint[] {
  const last = points.at(-1)
  const previous = points.at(-2)
  if (!last || !previous || !canPredictInk(options)) return []

  const { event, project, zoom, maxScreenPx = 24 } = options
  const deltaX = last.x - previous.x
  const deltaY = last.y - previous.y
  const length = Math.hypot(deltaX, deltaY)
  const elapsed = last.timestamp - previous.timestamp
  if (!Number.isFinite(length) || length < 1.5 / zoom || !(elapsed > 0 && elapsed <= 24)) return []

  const earlier = points.at(-3)
  if (earlier) {
    const priorX = previous.x - earlier.x
    const priorY = previous.y - earlier.y
    const priorLength = Math.hypot(priorX, priorY)
    const priorElapsed = previous.timestamp - earlier.timestamp
    if (!Number.isFinite(priorLength) || !Number.isFinite(priorElapsed) || priorElapsed <= 0 ||
      length / elapsed < 0.55 * priorLength / priorElapsed ||
      deltaX * priorX + deltaY * priorY < minimumTurnCosine * length * priorLength) return []
  }

  const cap = Math.min(maxScreenPx / zoom, length * 1.35)
  const roundingMargin = 8 * Number.EPSILON * Math.max(Math.abs(last.x), Math.abs(last.y), cap)
  const limit = cap - roundingMargin
  if (!(limit > 0)) return []
  const pressure = Number.isFinite(last.pressure) ? Math.max(0, Math.min(1, last.pressure)) : 0
  const preview: StrokePoint[] = []
  const native = event && project ? readPredictions(event) : []
  if (event && project && native.length) {
    let remaining = limit
    let origin = last
    for (const sample of native) {
      if (!isValidPredictedEvent(sample, event)) continue
      const projected = project(sample)
      if (!projected || !(projected.timestamp > origin.timestamp && projected.timestamp <= last.timestamp + frameMs)) continue
      const stepX = projected.x - origin.x
      const stepY = projected.y - origin.y
      const distance = Math.hypot(stepX, stepY)
      if (!Number.isFinite(distance) || stepX * deltaX + stepY * deltaY <= 0) continue
      const scale = Math.min(1, remaining / distance)
      origin = {
        ...last,
        x: origin.x + scale * stepX,
        y: origin.y + scale * stepY,
        timestamp: projected.timestamp,
        pressure: pressure * pressureTaper[preview.length],
      }
      preview.push(origin)
      remaining -= distance
      if (preview.length === 2 || remaining <= 0) break
    }
    return preview
  }

  const reach = Math.min(limit, length / elapsed * 12 * 0.8)
  for (const ahead of [6, 12]) {
    const scale = reach / length * (ahead === 6 ? 0.56 : 1)
    preview.push({
      ...last,
      x: last.x + deltaX * scale,
      y: last.y + deltaY * scale,
      timestamp: last.timestamp + ahead,
      pressure: pressure * pressureTaper[preview.length],
    })
  }
  return preview
}
