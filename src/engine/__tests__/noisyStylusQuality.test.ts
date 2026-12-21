import { describe, expect, it } from 'vitest'
import type { BrushPreset, Stroke, StrokePoint } from '../../types/ink'
import { detectMacroCorners } from '../inkFilter'
import {
  appendSmoothedPoints, buildStrokeOutline, smoothPoints, smoothWritingPressures,
} from '../pressure'
import { performGeometryRequest, prepareStrokeGeometry } from '../../workers/inkGeometry'

const kinds = ['fountain', 'gel', 'ballpoint'] as const

function noisyCurve(count = 64): StrokePoint[] {
  return Array.from({ length: count }, (_, index) => {
    const t = index / (count - 1)
    const angle = -Math.PI * 0.35 + t * Math.PI * 0.95
    const radius = 56
    const baseX = 60 + radius * Math.cos(angle)
    const baseY = 70 + radius * Math.sin(angle)
    const jitterX = (((index * 17) % 9) - 4) * .2 + (index % 2 ? .32 : -.32)
    const jitterY = (((index * 29) % 9) - 4) * .2 + (index % 2 ? -.28 : .28)
    const isTerminal = index === 0 || index === count - 1
    const x = isTerminal ? baseX : (baseX + jitterX) * .55 + Math.round(baseX + jitterX) * .45
    const y = isTerminal ? baseY : (baseY + jitterY) * .55 + Math.round(baseY + jitterY) * .45
    const pressureJitter = isTerminal ? 0 : (index % 2 ? .045 : -.045) + ((((index * 13) % 7) - 3) * .01)
    return {
      x,
      y,
      pressure: Math.max(.08, Math.min(.95, .56 + pressureJitter)),
      timestamp: index === 0 ? 0 : index * 6 + (index % 2 ? -2 : 2),
      tiltX: 10,
      tiltY: -6,
    }
  })
}

function noisyHorizontalStroke(count = 60): StrokePoint[] {
  return Array.from({ length: count }, (_, index) => {
    const isTerminal = index === 0 || index === count - 1
    const jitterX = isTerminal ? 0 : (((index * 11) % 7) - 3) * .18
    const jitterY = isTerminal ? 0 : (index % 2 ? .55 : -.55) + ((((index * 19) % 7) - 3) * .12)
    const pressureJitter = isTerminal ? 0 : (index % 2 ? .05 : -.05) + ((((index * 13) % 5) - 2) * .015)
    return {
      x: index * 2 + jitterX,
      y: 40 + jitterY,
      pressure: .58 + pressureJitter,
      timestamp: index * 6 + (index % 2 ? -2.5 : 2.5),
      tiltX: 0,
      tiltY: 0,
    }
  })
}

function noisyChineseFoldHook(hookAngleDeg = 90): StrokePoint[] {
  const rad = (hookAngleDeg * Math.PI) / 180
  const dx = Math.cos(rad)
  const dy = Math.sin(rad)
  const leg1 = Array.from({ length: 21 }, (_, index) => {
    const isCorner = index === 20
    const jitterY = index === 0 || isCorner ? 0 : (index % 2 ? .35 : -.35)
    return {
      x: index * 2,
      y: jitterY,
      pressure: .55 + (index % 2 ? .04 : -.04),
      timestamp: index * 6,
      tiltX: 0,
      tiltY: 0,
    }
  })
  const cornerX = 40
  const cornerY = 0
  const leg2 = Array.from({ length: 18 }, (_, step) => {
    const dist = (step + 1) * 2
    const jitter = step === 17 ? 0 : (step % 2 ? .35 : -.35)
    return {
      x: cornerX + dx * dist - dy * jitter,
      y: cornerY + dy * dist + dx * jitter,
      pressure: .62 + (step % 2 ? -.04 : .04),
      timestamp: 120 + (step === 0 ? 24 : (step + 1) * 6),
      tiltX: 0,
      tiltY: 0,
    }
  })
  return [...leg1, ...leg2]
}

function brush(kind: BrushPreset['kind'], smoothing: number): BrushPreset {
  return { id: kind, name: kind, kind, color: '#172554', size: 4.5, opacity: 1, smoothing }
}

function stroke(points: StrokePoint[], smoothing: number, kind: BrushPreset['kind'] = 'fountain'): Stroke {
  return {
    id: 'noisy', targetId: 'board:test', layerId: 'main', points, brush: brush(kind, smoothing),
    pressureGamma: 1, pointerType: 'pen', bbox: { minX: -20, minY: -20, maxX: 200, maxY: 200 },
    cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
  }
}

function secondDifferenceEnergy(values: readonly number[]): number {
  if (values.length < 3) return 0
  let sum = 0
  for (let index = 1; index < values.length - 1; index++) {
    const d2 = values[index - 1] - 2 * values[index] + values[index + 1]
    sum += d2 * d2
  }
  return sum / (values.length - 2)
}

function bodyHalfWidthRoughness(outline: number[][], minX: number, maxX: number, centerY: number): number {
  const top = outline
    .filter(([x, y]) => x >= minX && x <= maxX && y < centerY)
    .sort((a, b) => a[0] - b[0])
    .map(([, y]) => centerY - y)
  const bottom = outline
    .filter(([x, y]) => x >= minX && x <= maxX && y > centerY)
    .sort((a, b) => a[0] - b[0])
    .map(([, y]) => y - centerY)
  return (secondDifferenceEnergy(top) + secondDifferenceEnergy(bottom)) / 2
}

function maxOutlineDifference(a: readonly number[][], b: readonly number[][]): number {
  if (a.length !== b.length) return Number.POSITIVE_INFINITY
  let maxDiff = 0
  for (let index = 0; index < a.length; index++) {
    maxDiff = Math.max(maxDiff, Math.abs(a[index][0] - b[index][0]), Math.abs(a[index][1] - b[index][1]))
  }
  return maxDiff
}

describe('noisy stylus quality', () => {
  it('filters high-frequency pressure jitter and avoids false macro corners on noisy curves', () => {
    const points = noisyCurve()
    const corners = detectMacroCorners(points, { minArc: 6, minChord: 4.5, maxSteps: 6, threshold: .55 })
    expect(corners.reduce((sum, value) => sum + value, 0)).toBe(0)

    const raw = points.map(({ pressure }) => pressure)
    const filtered = smoothWritingPressures(raw, points)
    expect(secondDifferenceEnergy(filtered.slice(2, -2))).toBeLessThan(secondDifferenceEnergy(raw.slice(2, -2)) * .05)

    for (const kind of kinds) {
      for (const smoothing of [.1, .28]) {
        const prepared = prepareStrokeGeometry(stroke(points, smoothing, kind), 1)
        const outline = prepared.outline ?? []
        expect(outline.length).toBeGreaterThan(10)
        expect(outline.flat().every(Number.isFinite)).toBe(true)
      }
    }
  })

  it('converges noisy stylus edge roughness smoothly without granular ripples or polygonal facets', () => {
    const noisyBar = noisyHorizontalStroke()
    const rawOutline = buildStrokeOutline(noisyBar, brush('fountain', 0), 1, { pointerType: 'pen' })
    const rawRoughness = bodyHalfWidthRoughness(rawOutline, 20, 100, 40)

    for (const kind of kinds) {
      const rough10 = bodyHalfWidthRoughness(
        prepareStrokeGeometry(stroke(noisyBar, .1, kind), 1).outline ?? [],
        20, 100, 40,
      )
      const rough28 = bodyHalfWidthRoughness(
        prepareStrokeGeometry(stroke(noisyBar, .28, kind), 1).outline ?? [],
        20, 100, 40,
      )
      expect(rough10).toBeLessThan(rawRoughness * .35)
      expect(rough28).toBeLessThan(rawRoughness * .2)
      expect(rough28).toBeLessThan(.08)
    }

    // Verify smooth curved outline has no sharp polygonal facets along its body.
    const curve = noisyCurve()
    const curveOutline = prepareStrokeGeometry(stroke(curve, .28, 'fountain'), 1).outline ?? []
    const bodyTurns: number[] = []
    for (let index = 4; index < curveOutline.length - 4; index++) {
      const prev = curveOutline[index - 1]
      const curr = curveOutline[index]
      const next = curveOutline[index + 1]
      const ax = curr[0] - prev[0]
      const ay = curr[1] - prev[1]
      const bx = next[0] - curr[0]
      const by = next[1] - curr[1]
      const lenA = Math.hypot(ax, ay)
      const lenB = Math.hypot(bx, by)
      if (lenA >= 2 && lenB >= 2) {
        const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (lenA * lenB)))
        bodyTurns.push(Math.acos(cos) * 180 / Math.PI)
      }
    }
    const sharpFacets = bodyTurns.filter((deg) => deg > 35)
    expect(sharpFacets.length).toBeLessThanOrEqual(2)
  })

  it.each([90, 125])('keeps a noisy %s-degree Chinese fold-hook pinned sharply at its apex', (angleDeg) => {
    const points = noisyChineseFoldHook(angleDeg)
    const corners = detectMacroCorners(points, { minArc: 6, minChord: 4.5, maxSteps: 6, threshold: .55 })
    expect(corners[20]).toBe(1)

    const adaptive = smoothPoints(points, .28, undefined, true)
    const uniform = smoothPoints(points, .28, undefined, false)
    const adaptiveDrift = Math.hypot(adaptive[20].x - 40, adaptive[20].y)
    const uniformDrift = Math.hypot(uniform[20].x - 40, uniform[20].y)
    expect(adaptiveDrift).toBeLessThan(.25)
    expect(adaptiveDrift).toBeLessThan(uniformDrift * .35)
  })

  it('keeps live, committed, incremental, and worker geometry 100% identical (maxDiff = 0)', () => {
    const points = noisyChineseFoldHook(96)
    for (const smoothing of [.1, .28, .6]) {
      const current = stroke(points, smoothing, 'fountain')
      const live = prepareStrokeGeometry(current, 1, { isFinal: false })
      const committed = prepareStrokeGeometry(current, 1, { isFinal: true })
      const worker = performGeometryRequest({ kind: 'prepare', strokes: [current], zoom: 1 })

      expect(worker.kind).toBe('prepare')
      const workerGeom = worker.kind === 'prepare' ? worker.geometry[0] : undefined
      expect(maxOutlineDifference(live.outline ?? [], committed.outline ?? [])).toBe(0)
      expect(maxOutlineDifference(committed.outline ?? [], workerGeom?.outline ?? [])).toBe(0)

      let previous: ReturnType<typeof prepareStrokeGeometry> = {}
      for (let index = 6; index <= points.length; index += 5) {
        const growing = stroke(points.slice(0, index), smoothing, 'fountain')
        const next = prepareStrokeGeometry(growing, 1, { isFinal: false }, previous)
        const full = prepareStrokeGeometry(growing, 1, { isFinal: false })
        expect(next).toEqual(full)
        previous = next
      }

      expect(appendSmoothedPoints(points, smoothing, smoothPoints(points.slice(0, 26), smoothing))).toEqual(
        smoothPoints(points, smoothing),
      )
    }
  })

  it('keeps legacy missing timestamps, zero smoothing, and ruler mode finite and compatible', () => {
    const points = noisyCurve(16).map(({ timestamp: _timestamp, ...point }) => ({ ...point, timestamp: 0 }))
    for (const smoothing of [0, .999, 1]) {
      const outline = buildStrokeOutline(points, brush('gel', smoothing), 1, { pointerType: 'pen' })
      expect(outline.length).toBeGreaterThan(3)
      expect(outline.flat().every(Number.isFinite)).toBe(true)
    }
  })
})
