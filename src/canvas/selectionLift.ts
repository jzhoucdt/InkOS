export interface SelectionLiftTiming {
  moveThreshold: number;
  stationarySlop: number;
  stageAfterMs: number;
  liftAfterMs: number;
}

export function selectionLiftTiming(pointerType: string): SelectionLiftTiming {
  return pointerType === 'pen'
    ? { moveThreshold: 9, stationarySlop: 9, stageAfterMs: 200, liftAfterMs: 360 }
    : { moveThreshold: 3, stationarySlop: 5, stageAfterMs: 220, liftAfterMs: 380 };
}

export function isWithinStationarySlop(start: { x: number; y: number }, current: { x: number; y: number }, slop: number): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) <= slop;
}
