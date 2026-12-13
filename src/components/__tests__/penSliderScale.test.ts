import { describe, expect, it } from 'vitest';
import type { BrushKind } from '../../types/ink';
import {
  attributeConfig,
  parseNumericInput,
  progressToValue,
  resolvePresetSlots,
  valueToProgress,
} from '../penSliderScale';
import type { ScrubAttribute } from '../usePenBoxController';

function expectRoundTrips(
  attribute: ScrubAttribute,
  kind: BrushKind | null,
  min: number,
  max: number,
  interiorValues: readonly number[],
) {
  expect(valueToProgress(attribute, kind, min)).toBeCloseTo(0, 8);
  expect(valueToProgress(attribute, kind, max)).toBeCloseTo(1, 8);

  for (const value of [min, ...interiorValues, max]) {
    const progress = valueToProgress(attribute, kind, value);
    expect(progressToValue(attribute, kind, progress)).toBeCloseTo(value, 8);
  }

  for (const progress of [0, 0.12, 0.35, 0.6, 0.78, 1]) {
    const value = progressToValue(attribute, kind, progress);
    expect(valueToProgress(attribute, kind, value)).toBeCloseTo(progress, 8);
  }
}

describe('pen slider scales', () => {
  it.each(['gel', 'fountain', 'pencil', 'engineering'] as const)(
    'gives %s a 0.5–20 pt range and reserves 60% of the track for fine sizes',
    (kind) => {
      expect(attributeConfig('size', kind)).toMatchObject({
        min: 0.5,
        max: 20,
        unit: 'pt',
        presets: [0.8, 1.5, 2.5, 4.0],
      });
      expect(valueToProgress('size', kind, 3.0)).toBeCloseTo(0.6, 6);
      expectRoundTrips('size', kind, 0.5, 20, [0.8, 1.5, 2.99, 3, 3.01, 4, 9.2]);
    },
  );

  it.each([
    { name: 'highlighter', kind: 'highlighter', min: 6, max: 48, unit: 'pt', presets: [10, 16, 24, 36] },
    { name: 'eraser', kind: 'eraser', min: 4, max: 64, unit: 'px', presets: [10, 18, 30, 48] },
    { name: 'mixed selection', kind: null, min: 0.5, max: 48, unit: 'pt', presets: [1, 2.5, 6, 16] },
  ] as const)('uses a logarithmic size scale for $name', ({ kind, min, max, unit, presets }) => {
    expect(attributeConfig('size', kind)).toMatchObject({ min, max, unit, presets });
    expect(progressToValue('size', kind, 0.5)).toBeCloseTo(Math.sqrt(min * max), 8);
    expectRoundTrips('size', kind, min, max, presets);
  });

  it.each([
    { attribute: 'opacity', presets: [0, 0.3, 0.6, 1] },
    { attribute: 'smoothing', presets: [0, 0.1, 0.5, 1] },
  ] as const)('uses a linear percentage scale for $attribute', ({ attribute, presets }) => {
    expect(attributeConfig(attribute, 'gel')).toMatchObject({ min: 0, max: 1, unit: '%', presets });
    expect(valueToProgress(attribute, 'gel', 0.43)).toBeCloseTo(0.43, 8);
    expectRoundTrips(attribute, 'gel', 0, 1, presets.slice(1, -1));
  });
});

describe('resolvePresetSlots', () => {
  it.each([
    [0.5, 0],
    [1.5, 1],
    [1.9, 1],
    [2.1, 2],
    [8, 3],
  ])('at gel pen size %s selects slot %s', (value, activeSlotIndex) => {
    expect(resolvePresetSlots('size', 'gel', value)).toEqual({
      presets: [0.8, 1.5, 2.5, 4.0],
      activeSlotIndex,
    });
  });
});

describe('parseNumericInput', () => {
  it.each([
    { attribute: 'size', input: '2.4 pt', expected: 2.4 },
    { attribute: 'opacity', input: '43%', expected: 0.43 },
    { attribute: 'size', input: '0.84mm', expected: 0.84 },
    { attribute: 'size', input: '0.1 pt', expected: 0.5 },
    { attribute: 'size', input: '30pt', expected: 20 },
    { attribute: 'opacity', input: '155%', expected: 1 },
    { attribute: 'opacity', input: '-20%', expected: 0 },
    { attribute: 'size', input: 'abc', expected: null },
    { attribute: 'size', input: '', expected: null },
  ] as const)('parses $attribute input "$input" as $expected', ({ attribute, input, expected }) => {
    expect(parseNumericInput(attribute, 'gel', input)).toBe(expected);
  });
});
