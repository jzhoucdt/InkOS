import { describe, expect, it } from 'vitest'
import { createNibLocateState, shouldLocateNib } from '../nibLocate'

function shake(state: ReturnType<typeof createNibLocateState>, start = 0): boolean[] {
  return [0, 24, -8, 24, -8].map((x, index) => shouldLocateNib(state, x, start + index * 70, 0))
}

describe('nib locate shake detector', () => {
  it('locates after a rapid horizontal shake while hovering', () => {
    expect(shake(createNibLocateState()).some(Boolean)).toBe(true)
  })

  it('applies a cooldown between locate ripples', () => {
    const state = createNibLocateState()
    expect(shake(state, 1000).some(Boolean)).toBe(true)
    expect(shake(state, 1500).some(Boolean)).toBe(false)
  })

  it('never locates while drawing', () => {
    const state = createNibLocateState()
    for (const x of [0, 24, -8, 24, -8]) shouldLocateNib(state, x, x + 300, 1)
    expect(state.lastLocateAt).toBe(Number.NEGATIVE_INFINITY)
  })

  it('ignores smooth movement and tiny jitter', () => {
    const state = createNibLocateState()
    const xs = [0, 8, 15, 22, 29, 34, 36, 33, 38]
    expect(xs.some((x, index) => shouldLocateNib(state, x, index * 50, 0))).toBe(false)
  })
})
