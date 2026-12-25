export interface NibLocateState {
  points: Array<{ x: number; time: number }>
  lastLocateAt: number
}

export function createNibLocateState(): NibLocateState {
  return { points: [], lastLocateAt: Number.NEGATIVE_INFINITY }
}

export function resetNibLocate(state: NibLocateState): void {
  state.points = []
}

export function shouldLocateNib(state: NibLocateState, x: number, time: number, buttons: number): boolean {
  if (buttons !== 0) {
    resetNibLocate(state)
    return false
  }

  state.points = [...state.points.filter((point) => time - point.time <= 450), { x, time }]
  const points = state.points
  let reversals = 0
  let travel = 0
  let previousDirection = 0
  for (let index = 1; index < points.length; index += 1) {
    const delta = points[index].x - points[index - 1].x
    travel += Math.abs(delta)
    if (Math.abs(delta) < 14) continue
    const direction = Math.sign(delta)
    if (previousDirection !== 0 && direction !== previousDirection) reversals += 1
    previousDirection = direction
  }
  if (reversals < 3 || travel < 80 || time - state.lastLocateAt < 900) return false
  state.lastLocateAt = time
  state.points = [{ x, time }]
  return true
}
