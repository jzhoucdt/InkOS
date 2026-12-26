import { describe, expect, it } from 'vitest';
import { isWithinStationarySlop, selectionLiftTiming } from '../selectionLift';

describe('selection lift thresholds', () => {
  it('uses mouse move and hold thresholds', () => {
    expect(selectionLiftTiming('mouse')).toEqual({
      moveThreshold: 3,
      stationarySlop: 5,
      stageAfterMs: 220,
      liftAfterMs: 380,
    });
  });

  it('tolerates eight pixels of pen jitter within the hold window', () => {
    const timing = selectionLiftTiming('pen');
    expect(timing).toEqual({ moveThreshold: 9, stationarySlop: 9, stageAfterMs: 200, liftAfterMs: 360 });
    expect(isWithinStationarySlop({ x: 10, y: 20 }, { x: 18, y: 20 }, timing.stationarySlop)).toBe(true);
    expect(isWithinStationarySlop({ x: 10, y: 20 }, { x: 20, y: 20 }, timing.stationarySlop)).toBe(false);
  });
});
