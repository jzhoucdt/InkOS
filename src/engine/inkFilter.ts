import type { StrokePoint } from '../types/ink'

type ScreenSample = Pick<PointerEvent, 'clientX' | 'clientY' | 'timeStamp'>
type PositionSample = { x: number; y: number; timestamp: number }

export function appendStrokeContactPoint(
  points: StrokePoint[],
  event: Pick<PointerEvent, 'type'>,
  sample: () => StrokePoint,
): void {
  if (event.type !== 'pointerdown' && event.type !== 'pointermove') return
  const point = sample()
  const last = points.at(-1)
  if (!last || point.x !== last.x || point.y !== last.y || point.pressure !== last.pressure ||
    point.tiltX !== last.tiltX || point.tiltY !== last.tiltY || point.timestamp !== last.timestamp) points.push(point)
}

/** Validate a raw sample before projecting from screen pixels into target coordinates. */
export function isValidCoalescedPoint(
  point: ScreenSample,
  previous?: ScreenSample | null,
  mainEvent?: ScreenSample | null,
): boolean {
  const { clientX, clientY, timeStamp } = point
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return false

  const fromPrevious = previous ? Math.hypot(clientX - previous.clientX, clientY - previous.clientY) : 0
  const fromMain = mainEvent ? Math.hypot(clientX - mainEvent.clientX, clientY - mainEvent.clientY) : 0
  if (clientX === 0 && clientY === 0 && (fromPrevious > 24 || fromMain > 24)) return false
  if (previous && fromPrevious > 240 && Math.abs(timeStamp - previous.timeStamp) < 12) return false
  return !mainEvent || (fromPrevious <= 300 && fromMain <= 300)
}

function alpha(cutoff: number, elapsed: number): number {
  const frequency = 2 * Math.PI * cutoff * elapsed
  return frequency / (frequency + 1)
}

/** Filter positions with a cutoff that rises with pen speed. Sensor samples pass through unchanged. */
export class OneEuroFilter {
  private previous?: PositionSample
  private position?: PositionSample
  private velocityX = 0
  private velocityY = 0
  private readonly minimumCutoff: number
  private readonly enabled: boolean

  constructor(smoothing = 0.5) {
    this.enabled = smoothing > 0
    this.minimumCutoff = 1.6 - Math.min(1, Math.max(0, smoothing)) * 0.85
  }

  filter<T extends PositionSample>(point: T): T {
    if (!this.enabled) return point
    if (!this.previous || !this.position) {
      this.previous = this.position = point
      return point
    }

    const elapsed = Math.max(0.001, (point.timestamp - this.previous.timestamp) / 1000)
    const velocityAlpha = alpha(4, elapsed)
    this.velocityX += velocityAlpha * ((point.x - this.previous.x) / elapsed - this.velocityX)
    this.velocityY += velocityAlpha * ((point.y - this.previous.y) / elapsed - this.velocityY)

    const cutoff = this.minimumCutoff + 0.035 * Math.hypot(this.velocityX, this.velocityY)
    const positionAlpha = alpha(cutoff, elapsed)
    const filtered = {
      ...point,
      x: this.position.x + positionAlpha * (point.x - this.position.x),
      y: this.position.y + positionAlpha * (point.y - this.position.y),
    }
    this.previous = point
    this.position = filtered
    return filtered
  }
}
