import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrushPreset, Stroke } from '../../types/ink';
import {
  analyzeHandwrittenMathOffline, analyzeLineHandwritingStyle, buildAnswerStrokes, collectLeftExpressionStrokes, detectTrailingEquals,
  evaluateHandwrittenMath, evaluateMathWithBackend,
  HANDWRITTEN_MATH_CONFIDENCE_THRESHOLD, hasHandwrittenMathOperation, recognizeHandwrittenMathOffline,
  resolveHandwrittenMathPipeline, segmentExpressionStrokes, type BuildAnswerStrokesOptions,
} from '../handwrittenMath';
import * as localOcr from '../localOcr';
import { evaluateMathNote } from '../mathNotes';
import type { PersonalGlyphSample } from '../personalGlyphBank';
import { computePointsBBox } from '../spatialIndex';

type Path = readonly (readonly [number, number])[];

const brush: BrushPreset = {
  id: 'gel', name: 'Gel', kind: 'gel', color: '#573269', size: 2.4, opacity: .8, smoothing: .4,
};

function stroke(id: string, path: Path, override: Partial<Stroke> = {}): Stroke {
  const points = path.map(([x, y], timestamp) => ({ x, y, timestamp, pressure: .6, tiltX: 0, tiltY: 0 }));
  return {
    id, targetId: 'board:math', layerId: 'main', brush, points, bbox: computePointsBBox(points, brush.size / 2),
    dirty: true, cluster_id: null, createdAt: 0, updatedAt: 0, ...override,
  };
}

const glyphSamples: Record<string, Path[]> = {
  '0': [[[8, 0], [3, 1], [1, 5], [0, 12], [1, 20], [5, 24], [10, 23], [14, 17], [14, 8], [12, 2], [8, 0]]],
  '1': [[[2, 1], [1, 13], [0, 24]]],
  '2': [[[0, 5], [3, 1], [8, 0], [13, 3], [14, 8], [10, 13], [5, 18], [0, 23], [7, 24], [15, 23]]],
  '3': [[[0, 2], [4, 0], [10, 0], [14, 3], [13, 6], [10, 9], [5, 11], [10, 11], [15, 15], [14, 19], [11, 23], [5, 24], [0, 21]]],
  '4': [[[8, 0], [4, 7], [1, 13], [0, 15], [16, 15]], [[12, 2], [12, 13], [11, 24]]],
  '5': [[[14, 1], [2, 0], [1, 5], [0, 11], [6, 9], [12, 10], [15, 14], [14, 20], [9, 24], [4, 24], [0, 21]]],
  'five-with-bar': [[[2, 2], [0, 11], [6, 9], [12, 10], [15, 14], [14, 20], [9, 24], [4, 24], [0, 21]], [[2, 0], [16, 1]]],
  '6': [[[13, 2], [8, 0], [3, 4], [0, 12], [0, 20], [4, 24], [10, 24], [15, 20], [15, 15], [12, 11], [6, 12], [1, 16]]],
  '7': [[[0, 0], [7, 1], [16, 1], [12, 7], [8, 16], [6, 24]], [[4, 13], [14, 12]]],
  '8': [[[8, 12], [2, 8], [1, 4], [4, 1], [9, 0], [14, 3], [14, 7], [8, 12], [2, 15], [0, 19], [2, 23], [8, 24], [13, 23], [15, 19], [14, 16], [8, 12]]],
  '9': [[[14, 7], [11, 2], [6, 0], [1, 3], [0, 7], [2, 11], [6, 13], [11, 11], [14, 8], [14, 15], [12, 20], [8, 24]]],
  '+': [[[0, 12], [8, 11], [15, 11]], [[8, 4], [7, 12], [7, 20]]],
  '-': [[[0, 12], [9, 13], [15, 12]]],
  '*': [[[0, 5], [7, 11], [15, 18]], [[14, 4], [8, 13], [2, 19]]],
  '×': [[[0, 5], [7, 11], [15, 18]], [[14, 4], [8, 13], [2, 19]]],
  '/': [[[14, 0], [8, 11], [0, 24]]],
  '÷': [[[0, 12], [15, 12]], [[7, 5], [8, 5]], [[8, 19]]],
  '(': [[[7, 0], [3, 6], [0, 12], [1, 18], [6, 24]]],
  ')': [[[0, 0], [4, 6], [7, 13], [5, 19], [1, 24]]],
  '.': [[[0, 23], [1, 23], [0, 24]]],
};

function expression(input: Iterable<string>): Stroke[] {
  const strokes: Stroke[] = [];
  let xOffset = 0;
  for (const char of input) {
    const paths = glyphSamples[char];
    paths.forEach((path) => strokes.push(stroke(
      `s${strokes.length}`, path.map(([x, y]) => [x + xOffset, y]),
    )));
    xOffset += Math.max(...paths.flat().map(([x]) => x)) + 6;
  }
  return strokes.concat(
    stroke('equals-top', [[xOffset, 8], [xOffset + 8, 7.5], [xOffset + 17, 7]]),
    stroke('equals-bottom', [[xOffset + 16, 14], [xOffset + 8, 14.5], [xOffset + 2, 14]]),
  );
}

function fountainExpression(scale: number, density: number): Stroke[] {
  const paths: Record<string, Path> = {
    one: [[8, 0], [6.1, 11], [2, 24]],
    'plus-horizontal': [[20, 8], [24, 7.8], [30, 9]],
    'plus-vertical': [[26.5, 5.5], [27.5, 8], [29.5, 12], [31.6, 22]],
    'second-one': [[43, 24], [47, 9], [49.1, 2]],
    'equals-top': [[65, 10.5], [61.6, 11.6], [65, 12.5], [70, 11.2], [65.2, 10.3]],
    'equals-bottom': [[60.5, 16.2], [72, 19.25], [80.5, 21.5], [79.7, 21.9]],
  };
  return Object.entries(paths).map(([id, path]) => {
    const samples: Path = [path[0], ...path.slice(1).flatMap(([x, y], i) => {
      const [previousX, previousY] = path[i];
      const steps = density === 1 || i % 2 === 0 ? density : density * 5;
      return Array.from({ length: steps }, (_, j) => {
        const fraction = (j + 1) / steps;
        return [previousX + (x - previousX) * fraction, previousY + (y - previousY) * fraction] as const;
      });
    })];
    return stroke(id, samples.map(([x, y]) => [x * scale, y * scale]), {
      brush: { ...brush, kind: 'fountain', size: 2.4 * scale }, pointerType: 'pen',
    });
  });
}

describe('trailing handwritten equals', () => {
  it('recognizes slightly tilted, unequal lines drawn in opposite directions', () => {
    const input = expression('1+1');
    expect(detectTrailingEquals(input, 'equals-top')).toBeNull();
    expect(detectTrailingEquals(input, 'equals-bottom')).toEqual({ minX: 37, minY: 7, maxX: 54, maxY: 14.5 });
  });

  it('rejects crossed, widely separated, and differently layered lines', () => {
    const top = stroke('top', [[0, 0], [10, 1], [18, 3]]);
    for (const bottom of [
      stroke('bottom', [[1, 3], [17, 0]]),
      stroke('bottom', [[1, 42], [17, 42]]),
      stroke('bottom', [[1, 6], [17, 6]], { layerId: 'annotation' }),
      stroke('bottom', [[24, 6], [42, 6]]),
    ]) {
      expect(detectTrailingEquals([top, bottom], 'bottom')).toBeNull();
    }
  });

  it.each([
    ['主', [stroke('dot', [[7.5, 1], [8, 1.4], [8.5, 1]])]],
    ['注', [
      stroke('radical-top', [[-8, 3], [-6, 4]]),
      stroke('radical-middle', [[-9, 9], [-7, 10]]),
      stroke('radical-bottom', [[-9, 17], [-6, 13]]),
      stroke('dot', [[7, 1], [8, 2], [9, 2.5]]),
    ]],
    ['王', [stroke('stem', [[8, 0], [8, 24]]), stroke('third-bar', [[0, 3], [16, 3]])]],
    ['三', [stroke('third-bar', [[0, 3], [16, 3]])]],
    ['目', [stroke('left-side', [[0, 0], [0, 24]]), stroke('right-side', [[16, 0], [16, 24]])]],
  ])('rejects the Chinese-character false positive %s', (_name, extra) => {
    const equals = [
      stroke('equals-top', [[0, 8], [16, 8]]),
      stroke('equals-bottom', [[0, 16], [16, 16]]),
    ];
    expect(detectTrailingEquals([...extra, ...equals], 'equals-bottom')).toBeNull();
  });

  it.each([3, 21])('rejects a detached, vertically adjacent dot at y=%i', (y) => {
    const input = [
      stroke('dot', [[8, y]]),
      stroke('equals-top', [[0, 8], [16, 8]]),
      stroke('equals-bottom', [[0, 16], [16, 16]]),
    ];
    expect(detectTrailingEquals(input, 'equals-bottom')).toBeNull();
  });

  it('accepts |A| = with a dot beyond the equals span and a dot on the row above', () => {
    const body = [
      stroke('left-bar', [[0, -3], [0, 26]]),
      stroke('A-legs', [[5, 24], [13, 0], [21, 24]]),
      stroke('A-crossbar', [[9, 14], [17, 14]]),
      stroke('right-bar', [[26, -3], [26, 26]]),
    ];
    const input = [
      stroke('nearby-left-dot', [[29, 3]]), stroke('far-above-dot', [[42, -15]]),
      ...body,
      stroke('equals-top', [[34, 8], [50, 8]]),
      stroke('equals-bottom', [[34, 16], [50, 16]]),
    ];
    expect(detectTrailingEquals(input, 'equals-bottom')).toEqual({ minX: 34, minY: 8, maxX: 50, maxY: 16 });
  });

  it('accepts an offset bar close to a third of the longer bar', () => {
    const long = stroke('long', [[0, 6], [20, 13]]);
    const short = stroke('short', [[13, 28], [19.2, 27.9]]);
    expect(detectTrailingEquals([long, short], 'short')).toEqual({ minX: 0, minY: 6, maxX: 20, maxY: 28 });
  });

  it.each(['0', '2', '3', '6', '8'])('does not use the curved digit %s as an equals bar', (digit) => {
    const top = stroke('top', glyphSamples[digit][0]);
    const bottom = stroke('bottom', [[0, 26], [15, 26]]);
    expect(detectTrailingEquals([top, bottom], 'bottom')).toBeNull();
  });

  it('collects nearby left ink on the same row and skips isolated markings and non-ink tools', () => {
    const input = expression('2+3');
    const other = [
      stroke('above', [[8, -80], [12, -60]]),
      stroke('below', [[10, 78], [16, 90]]),
      stroke('too-far', [[-200, 8], [-185, 7]]),
      stroke('right', [[150, 8], [165, 8]]),
      stroke('highlight', [[2, 11], [52, 11]], { brush: { ...brush, kind: 'highlighter' } }),
      stroke('erase', [[5, 2], [10, 19]], { brush: { ...brush, kind: 'eraser' } }),
    ];
    const equals = detectTrailingEquals(input, 'equals-bottom')!;
    expect(collectLeftExpressionStrokes([...other, ...input], equals)).toEqual(input.slice(0, -2));
  });

  it('accepts \\int_0^1 x^2 dx = and collects both limits of the tall integral', () => {
    const input = [
      stroke('integral', [[14, -30], [9, -27], [5, 29], [0, 37]]),
      stroke('upper-one', [[19, -39], [24, -44], [23, -25]]),
      stroke('lower-zero', [[24, 36], [19, 38], [17, 45], [20, 51], [25, 50], [28, 44], [27, 38], [24, 36]]),
      stroke('x', [[32, 1], [44, 16], [39, 8], [33, 16], [44, 1]]),
      stroke('power-two', [[48, -15], [54, -18], [57, -14], [48, -2], [57, -2]]),
      stroke('d', [[70, -2], [67, 16], [67, 8], [62, 7], [59, 13], [61, 19], [67, 16]]),
      stroke('differential-x', [[74, 1], [86, 16], [81, 8], [75, 16], [86, 1]]),
      stroke('equals-top', [[92, 2], [109, 2]]),
      stroke('equals-bottom', [[92, 13], [109, 13]]),
    ];
    const equals = detectTrailingEquals(input, 'equals-bottom')!;
    expect(collectLeftExpressionStrokes(input, equals)).toEqual(input.slice(0, -2));
  });

  it('collects a 180px integral and its offset limits next to a 30px equals sign', () => {
    const body = [
      stroke('integral', [[0, 88], [12, 101], [20, 98], [26, 78], [29, 0], [30, -55], [37, -79]]),
      stroke('upper-five', [[73, -79], [54, -78], [53, -59], [65, -58], [70, -49], [65, -39]]),
      stroke('lower-zero', [[57, 57], [65, 53], [72, 60], [69, 73], [61, 76], [56, 67], [57, 57]]),
      stroke('x1', [[111, -18], [129, 20]]), stroke('x2', [[136, -17], [105, 24]]),
      stroke('d', [[191, -52], [188, 23], [182, 0], [172, 2], [165, 16], [171, 27], [187, 14]]),
      stroke('dx1', [[224, -12], [246, 22]]), stroke('dx2', [[248, -15], [219, 26]]),
    ];
    const input = [
      stroke('other-row', [[90, -140], [95, -123]]), ...body,
      stroke('equals-top', [[278, -4], [308, -3]]), stroke('equals-bottom', [[279, 13], [308, 14]]),
    ];
    const equals = detectTrailingEquals(input, 'equals-bottom')!;
    expect(collectLeftExpressionStrokes(input, equals)).toEqual(body);
    expect(analyzeHandwrittenMathOffline(body).isComplex).toBe(true);
  });

  it('collects a wide 20x-equals-width integral with trig terms and gentle slant without truncating the integral', () => {
    // 20x equals width (~600px wide vs 30px equals) with gentle vertical drift from y=-38 to y=0.
    const body = [
      stroke('integral', [[0, 50], [12, 62], [20, 58], [26, 38], [29, -38], [30, -92], [37, -118]]),
      stroke('upper-five', [[72, -118], [52, -117], [51, -98], [64, -97], [68, -88], [63, -78]]),
      stroke('lower-zero', [[56, 20], [64, 16], [71, 23], [68, 36], [60, 39], [55, 30], [56, 20]]),
      stroke('x1', [[110, -52], [130, -18]]), stroke('x2', [[134, -52], [108, -16]]),
      stroke('pow2', [[140, -76], [156, -78], [154, -64], [140, -52], [158, -52]]),
      stroke('s', [[228, -46], [212, -46], [210, -34], [228, -28], [226, -14], [208, -14]]),
      stroke('i', [[242, -38], [242, -14]]), stroke('i-dot', [[242, -52], [243, -51]]),
      stroke('n', [[258, -38], [258, -14], [260, -36], [276, -36], [278, -14]]),
      stroke('sin-x1', [[306, -40], [326, -12]]), stroke('sin-x2', [[328, -40], [304, -12]]),
      stroke('c', [[406, -32], [390, -32], [386, -16], [392, -4], [408, -4]]),
      stroke('o', [[422, -30], [416, -16], [422, -4], [436, -6], [438, -20], [422, -30]]),
      stroke('s2', [[464, -30], [448, -30], [448, -18], [464, -12], [462, -2], [446, -2]]),
      stroke('cos-x1', [[492, -26], [512, 2]]), stroke('cos-x2', [[514, -26], [490, 2]]),
      stroke('d', [[570, -40], [568, 8], [562, -12], [552, -10], [548, 2], [556, 10], [568, 2]]),
      stroke('dx1', [[586, -18], [606, 10]]), stroke('dx2', [[608, -18], [584, 10]]),
    ];
    const input = [
      stroke('unrelated-above', [[300, -180], [320, -160]]),
      ...body,
      stroke('equals-top', [[636, -8], [666, -7]]),
      stroke('equals-bottom', [[636, 8], [666, 9]]),
    ];
    const equals = detectTrailingEquals(input, 'equals-bottom')!;
    expect(collectLeftExpressionStrokes(input, equals)).toEqual(body);
  });
});

describe('offline handwritten math', () => {
  it.each([.4, 1, 2.5].flatMap((scale) => [
    { scale, density: 1, sampling: 'fast' },
    { scale, density: 9, sampling: 'slow' },
  ]))('evaluates fountain-pen 1 + 1 = at $scale× with $sampling sampling', ({ scale, density }) => {
    const input = fountainExpression(scale, density);
    expect(detectTrailingEquals(input, 'equals-top')).toBeNull();
    const equals = detectTrailingEquals(input, 'equals-bottom');
    expect(equals).toEqual({ minX: 60.5 * scale, minY: 10.3 * scale, maxX: 80.5 * scale, maxY: 21.9 * scale });
    const body = collectLeftExpressionStrokes(input, equals!);
    expect(body).toEqual(input.slice(0, -2));
    const analysis = analyzeHandwrittenMathOffline(body);
    expect(analysis).toMatchObject({ expression: '1+1', isComplex: false });
    expect(analysis.confidence).toBeGreaterThanOrEqual(.88);
    const recognized = recognizeHandwrittenMathOffline(body);
    expect(recognized).toBe('1+1');
    expect(evaluateMathNote(`${recognized}=`)?.resultText).toBe('2');
  });

  it.each([
    { path: [[7.2, 0], [4.1, 10], [0, 20]] as const, glyph: '1' },
    { path: [[9, 0], [4.5, 10], [0, 20]] as const, glyph: '/' },
  ])('identifies $glyph confidently in both stroke directions', ({ path, glyph }) => {
    for (const points of [path, [...path].reverse()]) {
      const analysis = analyzeHandwrittenMathOffline([stroke('stroke', points)]);
      expect(analysis.expression).toBe(glyph);
      expect(analysis.confidence).toBeGreaterThanOrEqual(.88);
    }
  });

  it('distinguishes an off-center plus with shortened stroke ends from a four', () => {
    const strokes = [
      stroke('left', [[0, 0], [0, 26]]),
      stroke('horizontal', [[13, 15], [18, 15], [29.6, 15]]),
      stroke('vertical', [[23, 5], [23, 11], [23, 21.3]]),
      stroke('right', [[46, 0], [46, 25.5]]),
    ];
    expect(recognizeHandwrittenMathOffline(strokes)).toBe('1+1');
  });

  it('recognizes a plus whose short crossbar is truncated by pointer smoothing', () => {
    const horizontal = stroke('horizontal', [[0, 6.25], [7, 5.9], [13.82, 6.71], [21.46, 8.09]]);
    const vertical = stroke('vertical', [[16.25, 0], [17.82, 3.94], [19.86, 8.33], [22.31, 13.32],
      [25.31, 24.4], [28.13, 37.21]]);
    expect(analyzeHandwrittenMathOffline([horizontal, vertical])).toMatchObject({ expression: '+', confidence: 1 });
  });

  it.each([
    ['5+2', '5+2', '7'],
    ['1+1', '1+1', '2'],
    ['2+3', '2+3', '5'],
    ['12×3', '12*3', '36'],
    ['9-4', '9-4', '5'],
    ['7-4', '7-4', '3'],
    ['3*5', '3*5', '15'],
    ['12+8', '12+8', '20'],
    ['(6+0)/2', '(6+0)/2', '3'],
    ['7.5÷3', '7.5/3', '2.5'],
  ])('recognizes and evaluates %s=', (sample, expected, answer) => {
    const input = expression(sample);
    const equals = detectTrailingEquals(input, 'equals-bottom')!;
    const body = collectLeftExpressionStrokes(input, equals);
    const analysis = analyzeHandwrittenMathOffline(body);
    expect(analysis).toMatchObject({ expression: expected, isComplex: false });
    expect(analysis.confidence).toBeGreaterThanOrEqual(HANDWRITTEN_MATH_CONFIDENCE_THRESHOLD);
    const recognized = recognizeHandwrittenMathOffline(body);
    expect(recognized).toBe(expected);
    expect(evaluateMathNote(`${recognized}=`)?.resultText).toBe(answer);
  });

  it('uses nearby digit height to collect a two-stroke five before a small equals sign', () => {
    const body = expression(['five-with-bar', '+', '2']).slice(0, -2);
    const input = [...body,
      stroke('equals-top', [[71, 10], [75, 10]]),
      stroke('equals-bottom', [[71, 12], [75, 12]]),
    ];
    const equals = detectTrailingEquals(input, 'equals-bottom')!;
    expect(equals).toBeTruthy();
    const collected = collectLeftExpressionStrokes(input, equals);
    expect(collected).toEqual(body);
    expect(recognizeHandwrittenMathOffline(collected)).toBe('5+2');
  });

  it.each(['2', '42', '-42', '((1.5))', '1e-2', '−12='])('keeps the unsigned or signed numeric literal %s out of auto-evaluation', (literal) => {
    expect(hasHandwrittenMathOperation(literal)).toBe(false);
  });

  it('recognizes a digit without treating it as an expression to evaluate', () => {
    const input = expression('2');
    const equals = detectTrailingEquals(input, 'equals-bottom')!;
    const recognized = recognizeHandwrittenMathOffline(collectLeftExpressionStrokes(input, equals));
    expect(recognized).toBe('2');
    expect(hasHandwrittenMathOperation(recognized!)).toBe(false);
  });

  it('rejects a scribble instead of guessing a digit', () => {
    const scribble = stroke('scribble', [[0, 0], [15, 18], [0, 13], [19, 2], [0, 24], [21, 21], [4, 2]]);
    expect(recognizeHandwrittenMathOffline([scribble])).toBeNull();
  });

  it('detects an integral with stacked limits and a superscript', () => {
    const input = [
      stroke('integral', [[19, -15], [12, -16], [9, -10], [8, 7], [6, 27], [3, 37], [0, 38]]),
      stroke('upper-limit', [[29, -17], [23, -17], [23, -12], [29, -12], [30, -8], [27, -5], [22, -6]]),
      stroke('lower-limit', [[26, 29], [22, 33], [23, 39], [29, 40], [31, 34], [29, 29], [26, 29]]),
      stroke('x1', [[36, 4], [49, 21]]), stroke('x2', [[49, 3], [36, 23]]),
      stroke('exponent', [[52, -5], [57, -8], [61, -4], [53, 3], [61, 3]]),
      stroke('d1', [[80, 10], [74, 8], [68, 12], [68, 19], [73, 23], [80, 19]]),
      stroke('d2', [[80, 1], [79, 24]]),
      stroke('dx1', [[87, 5], [98, 22]]), stroke('dx2', [[98, 4], [86, 24]]),
      stroke('equals-top', [[108, 8], [125, 8]]), stroke('equals-bottom', [[108, 15], [125, 15]]),
    ];
    const equals = detectTrailingEquals(input, 'equals-bottom')!;
    const collected = collectLeftExpressionStrokes(input, equals);
    expect(collected).toEqual(input.slice(0, -2));
    expect(analyzeHandwrittenMathOffline(collected)).toMatchObject({ expression: null, isComplex: true });
    expect(recognizeHandwrittenMathOffline(collected)).toBeNull();
  });

  it('detects a tall integral symbol even without drawn limits', () => {
    const integral = stroke('integral', [[19, -15], [12, -16], [9, -10], [8, 7], [6, 27], [3, 37], [0, 38]]);
    const body = expression('2+3').slice(0, -2).map((item) => stroke(item.id,
      item.points.map(({ x, y }) => [x + 27, y])));
    expect(analyzeHandwrittenMathOffline([integral, ...body])).toMatchObject({ expression: null, isComplex: true });
  });

  it('detects a fraction with a separate numerator and denominator', () => {
    const numerator = stroke('numerator', glyphSamples['2'][0].map(([x, y]) => [x + 6, y - 30]));
    const denominator = stroke('denominator', glyphSamples['3'][0].map(([x, y]) => [x + 6, y + 7]));
    expect(analyzeHandwrittenMathOffline([numerator, stroke('bar', [[0, 0], [27, 0]]), denominator]))
      .toMatchObject({ expression: null, isComplex: true });
  });

  it('detects two rows of a matrix even when individual entries look like digits', () => {
    const entries = ['1', '2', '3', '5'].map((digit, index) => stroke(digit,
      glyphSamples[digit][0].map(([x, y]) => [x + (index % 2) * 25, y + Math.floor(index / 2) * 32])));
    expect(analyzeHandwrittenMathOffline(entries)).toMatchObject({ expression: null, isComplex: true });
  });

  it('routes longer strings of unrecognized strokes to complex recognition', () => {
    const scribbles = Array.from({ length: 9 }, (_, index) => stroke(String(index),
      [[0, 0], [15, 18], [0, 13], [19, 2], [0, 24], [21, 21], [4, 2]]
        .map(([x, y]) => [x + index * 25, y])));
    expect(analyzeHandwrittenMathOffline(scribbles)).toMatchObject({ expression: null, isComplex: true });
  });

  it('handles tighter spacing, reversed strokes, and slanted handwriting at another scale', () => {
    const input = expression('12+8').slice(0, -2).map((item, index) => {
      const path = item.points.map(({ x, y }, i) => [
        x * .71 - y * .11 + 42,
        y * 1.28 + (i % 3 - 1) * .32 - 56,
      ] as const);
      return stroke(item.id, index % 2 ? path.reverse() : path);
    });
    expect(recognizeHandwrittenMathOffline(input)).toBe('12+8');
  });

  it('returns null when the expression contains no usable ink', () => {
    expect(recognizeHandwrittenMathOffline([])).toBeNull();
  });
});

describe('handwritten math recognition pipeline', () => {
  const backend = { backendUrl: '/api/ocr', authToken: 'ocr-token' };
  const clusterFor = (input: string) => ({
    clusterId: 'math:equals-bottom', strokes: expression(input).slice(0, -2),
  });

  afterEach(() => vi.restoreAllMocks());

  it('evaluates Pix2Text LaTeX before geometric recognition for simple ink', async () => {
    const cluster = clusterFor('2+3');
    const { signal } = new AbortController();
    const recognize = vi.fn<localOcr.OcrProvider['recognize']>().mockResolvedValue({
      clusterId: cluster.clusterId, provider: 'web-backend', latex: '2+4', text: '2+7',
    });
    const createProvider = vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });

    await expect(resolveHandwrittenMathPipeline(cluster, backend, { signal })).resolves.toMatchObject({
      answer: { resultText: '6' }, complexFallback: false,
    });
    expect(createProvider).toHaveBeenCalledExactlyOnceWith({ ...backend, engine: 'pix2text', mode: 'formula', evaluate: true });
    expect(recognize).toHaveBeenCalledExactlyOnceWith(cluster, signal);
  });

  it('tries the plain text when the recognized LaTeX cannot be evaluated', async () => {
    const cluster = clusterFor('2+3');
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: async () => ({
        clusterId: cluster.clusterId, provider: 'web-backend', latex: 'unknown', text: '2+7',
      }),
    });

    await expect(resolveHandwrittenMathPipeline(cluster, backend)).resolves.toMatchObject({
      answer: { resultText: '9' }, complexFallback: false,
    });
  });

  it.each([
    ['heuristic', '2+3', '5'],
    ['throwing', '1+1', '2'],
    ['empty', '2+3', '5'],
    ['unconfigured', '1+1', '2'],
  ])('recognizes %s OCR fallback ink (%s=) offline', async (mode, input, resultText) => {
    const cluster = clusterFor(input);
    const recognize = vi.fn<localOcr.OcrProvider['recognize']>();
    if (mode === 'throwing') recognize.mockRejectedValue(new Error('OCR unavailable'));
    else recognize.mockResolvedValue({
      clusterId: cluster.clusterId,
      provider: mode === 'heuristic' ? 'heuristic' : 'web-backend',
      text: mode === 'heuristic' ? '9+9' : ' ',
      latex: ' ',
    });
    const createProvider = vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });

    await expect(resolveHandwrittenMathPipeline(cluster, mode === 'unconfigured' ? undefined : backend))
      .resolves.toMatchObject({ answer: { resultText }, complexFallback: false });
    expect(createProvider).toHaveBeenCalledTimes(mode === 'unconfigured' ? 0 : 1);
  });

  it('does not substitute a geometric answer for unevaluable neural output', async () => {
    const cluster = clusterFor('2+3');
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: async () => ({ clusterId: cluster.clusterId, provider: 'web-backend', text: 'unknown' }),
    });

    await expect(resolveHandwrittenMathPipeline(cluster, backend)).resolves.toEqual({
      answer: null, complexFallback: false, ocrAvailable: true,
    });
  });

  const integralStrokes = () => [
    stroke('integral', [[19, -15], [12, -16], [9, -10], [8, 7], [6, 27], [3, 37], [0, 38]]),
    ...expression('2+3').slice(0, -2).map((item) => stroke(item.id, item.points.map(({ x, y }) => [x + 27, y]))),
  ];

  it('resolves complex ink using the OCR formula', async () => {
    const cluster = { clusterId: 'math:integral', strokes: integralStrokes() };
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: async () => ({
        clusterId: cluster.clusterId, provider: 'tauri-sidecar', text: '', latex: '\\int_1^5 x^2 dx',
      }),
    });

    await expect(resolveHandwrittenMathPipeline(cluster, {})).resolves.toMatchObject({
      answer: { resultText: '124/3' }, complexFallback: false, ocrAvailable: true,
    });
  });

  it('flags an integral as a complex fallback when OCR is offline', async () => {
    const cluster = { clusterId: 'math:integral', strokes: integralStrokes() };
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: async () => ({ clusterId: cluster.clusterId, provider: 'heuristic', text: '' }),
    });

    await expect(resolveHandwrittenMathPipeline(cluster, backend)).resolves.toEqual({
      answer: null, complexFallback: true, ocrAvailable: false,
    });
  });

  it.each(['$$\\int_{0}^{5} x^{} dx =$$', '\\(\\int_{0}^{5} x^{} dx\\)＝', '\\[\\int_{0}^{5} x^{} dx\\]'])(
    'prefills failed online recognition from %s', async (latex) => {
      const cluster = { clusterId: 'math:integral', strokes: integralStrokes() };
      vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
        recognize: async () => ({ clusterId: cluster.clusterId, provider: 'web-backend', text: '', latex }),
      });

      await expect(resolveHandwrittenMathPipeline(cluster, backend, { allowBackend: false })).resolves.toEqual({
        answer: null, complexFallback: true, ocrAvailable: true, recognizedExpression: '\\int_{0}^{5} x^{} dx',
      });
    },
  );

  it.each(['', '???? gibberish', '1+'.repeat(61)])('leaves online fallback unfilled for %j', async (text) => {
    const cluster = { clusterId: 'math:integral', strokes: integralStrokes() };
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: async () => ({ clusterId: cluster.clusterId, provider: 'web-backend', text }),
    });

    await expect(resolveHandwrittenMathPipeline(cluster, backend, { allowBackend: false })).resolves.toEqual({
      answer: null, complexFallback: true, ocrAvailable: true,
    });
  });

  it('does not open a fallback for a non-math scribble followed by equals', async () => {
    const ink = [stroke('scribble', [[0, 0], [15, 18], [0, 13], [19, 2], [0, 24], [21, 21], [4, 2]]),
      stroke('top', [[28, 8], [45, 8]]), stroke('bottom', [[28, 15], [45, 15]])];
    const cluster = { clusterId: 'math:doodle', strokes: collectLeftExpressionStrokes(ink, detectTrailingEquals(ink, 'bottom')!) };
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: async () => ({ clusterId: cluster.clusterId, provider: 'tauri-sidecar', text: 'scribble' }),
    });
    await expect(resolveHandwrittenMathPipeline(cluster, backend)).resolves.toEqual({
      answer: null, complexFallback: false, ocrAvailable: true,
    });
  });
});

describe('handwritten answer strokes', () => {
  const equals = { minX: 40, minY: 10, maxX: 58, maxY: 18 };
  const midY = (equals.minY + equals.maxY) / 2;
  const cap = (equals.maxX - equals.minX) * 1.35;
  const answerBrush: BrushPreset = { ...brush, kind: 'fountain', color: '#cc5500', size: 3.5, opacity: .63 };
  const draw = (text: string, options?: BuildAnswerStrokesOptions) =>
    buildAnswerStrokes(text, equals, answerBrush, 'board:answer', 'annotation', options);
  const shape = (text: string) => draw(text).map(({ points }) => points.map(({ x, y }) => [x, y]));
  const inkBounds = (strokes: Stroke[]) => computePointsBBox(strokes.flatMap(({ points }) => points));
  const isFractionBar = ({ points }: Stroke) => points.length === 3 && points.every(({ y }) => y === midY);

  function gelStems(lean: number, pressure = .22): Stroke[] {
    return [0, 16].map((x, index) => {
      const stem = stroke(`stem-${index}`, Array.from({ length: 21 }, (_, y) => [x + lean * (1 - y / 20), y + 4]),
        { brush: { ...brush, size: 1.2 + index * .4 } });
      return { ...stem, points: stem.points.map((point) => ({ ...point, pressure })) };
    });
  }

  it('finds line measurements from densely sampled fine pen strokes and ignores decorative ink', () => {
    const left = gelStems(5);
    const highlight = { ...left[0], brush: { ...left[0].brush, kind: 'highlighter' as const, size: 40 } };
    const style = analyzeLineHandwritingStyle([...left, highlight], equals, answerBrush);
    expect(style).toMatchObject({ brushSize: 1.4, medianPressure: .22, capHeight: 20, lineMidY: midY });
    expect(style.spacingRatio).toBe(.42);
    expect(style.slantAngleDeg).toBeCloseTo(Math.atan(.25) * 180 / Math.PI);
    expect(analyzeLineHandwritingStyle(gelStems(11, .01), equals)).toMatchObject({ medianPressure: .12, slantAngleDeg: 18 });
    expect(analyzeLineHandwritingStyle(gelStems(-11, 1), equals)).toMatchObject({ medianPressure: .92, slantAngleDeg: -14 });
    expect(analyzeLineHandwritingStyle([], equals, answerBrush)).toEqual({
      brushSize: answerBrush.size, medianPressure: .55, capHeight: cap, spacingRatio: .24, slantAngleDeg: 0, lineMidY: midY,
    });
  });

  it('attaches an offset dot above a thin stem with its original stroke metadata', () => {
    const stem = stroke('i-stem', [[12, 11], [11.8, 19], [11.5, 25]]);
    const dot = stroke('i-dot', [[13.4, 5]]);
    const { groups } = segmentExpressionStrokes([dot, stem]);
    expect(groups).toHaveLength(1);
    expect(groups[0].strokes).toEqual(expect.arrayContaining([stem, dot]));
    expect(groups[0].box).toEqual({ minX: 11.5, minY: 5, maxX: 13.4, maxY: 25 });
  });

  it('applies the fine pen brush, tapered low pressure, slant and larger fraction proportions', () => {
    const expressionStrokes = gelStems(5);
    const [one] = draw('1', { expressionStrokes });
    expect(one.brush).toEqual({ ...answerBrush, size: 1.4 });
    expect(one.points.map(({ pressure }) => pressure)).toEqual([.22 * .82, .22, .22 * .82]);
    expect(one.points[1].x - one.points[2].x).toBeCloseTo(5);
    expect(inkBounds([one]).maxY - inkBounds([one]).minY).toBeCloseTo(20);
    const fraction = draw('11/2', { expressionStrokes });
    const index = fraction.findIndex(isFractionBar);
    const numerator = inkBounds(fraction.slice(0, index));
    const denominator = inkBounds(fraction.slice(index + 1));
    const bar = inkBounds([fraction[index]]);
    const subCap = 20 * .74;
    expect(numerator.maxY - numerator.minY).toBeCloseTo(subCap);
    expect(numerator.maxY).toBeCloseTo(midY - 4);
    expect(denominator.minY).toBeCloseTo(midY + 4);
    expect(bar.maxX - bar.minX).toBeCloseTo(
      Math.max(numerator.maxX - numerator.minX, denominator.maxX - denominator.minX) + subCap * .46,
    );
  });

  it('rotates personal samples across repeated answer glyphs and falls back to built-ins', () => {
    const sample = (id: string, p: number): PersonalGlyphSample => ({
      id, paths: [[{ x: .25, y: 0, p }, { x: 0, y: 1, p }]], advanceWidth: .26,
      slantDeg: Math.atan(.25) * 180 / Math.PI, createdAt: 0, source: 'manual',
    });
    const options = { personalGlyphs: { '5': [sample('a', .5), sample('b', 1.5)] }, seed: 'seed-55',
      style: { capHeight: 20, slantAngleDeg: sample('a', 1).slantDeg, medianPressure: .4 } };
    const rendered = draw('5552', options);
    const geometry = (answer: Stroke[]) => answer.map(({ points }) => points.map(({ x, y, pressure }) => ({ x, y, pressure })));
    expect(geometry(rendered)).toEqual(geometry(draw('5552', options)));
    expect(rendered).toHaveLength(4);
    const [first, second, third, fallback] = rendered;
    expect(first.points[0].pressure).toBe(third.points[0].pressure);
    expect(new Set([first.points[0].pressure, second.points[0].pressure])).toEqual(new Set([.2, .4 * 1.5]));
    for (const { points: [top, bottom] } of [first, second, third]) {
      const ratio = Math.hypot(top.x - bottom.x, top.y - bottom.y) / (20 * Math.hypot(.25, 1));
      const angle = Math.atan2(top.x - bottom.x, bottom.y - top.y) * 180 / Math.PI;
      expect(ratio).toBeGreaterThanOrEqual(.975);
      expect(ratio).toBeLessThanOrEqual(1.025);
      expect(Math.abs(angle - options.style.slantAngleDeg)).toBeLessThanOrEqual(1.5);
      expect(Math.abs((top.y + bottom.y) / 2 - midY)).toBeLessThanOrEqual(.24);
    }
    expect(fallback.points.length).toBeGreaterThan(2);
    expect(geometry(draw('5/5', options)).filter((path) => path.length === 2).map((path) => path[0].pressure))
      .toEqual([first.points[0].pressure, second.points[0].pressure]);
  });

  it.each(['25/2', '125/3', '12.5', '41.666667', '-25/2'])('draws %s to the right in the original brush', (result) => {
    const equals = { minX: 278, minY: -4, maxX: 308, maxY: 14 };
    const thinBrush = { ...brush, color: '#202124', size: 1.5 };
    const answer = buildAnswerStrokes(result, equals, thinBrush, 'board:answer', 'main');
    expect(answer.length).toBeGreaterThanOrEqual(result.length);
    for (const { bbox, brush: answerBrush } of answer) {
      expect(bbox.minX).toBeGreaterThan(equals.maxX);
      expect(answerBrush).toEqual(thinBrush);
    }
  });

  it.each(['1/2', '125/3', '-5/6', '-125/3', 'sqrt(2)/2', 'pi/4', '3*pi/2', '(1+sqrt(5))/2', 'y/2'])(
    'stacks %s around the equals midline', (text) => {
      const answer = draw(text);
      const barIndex = answer.findIndex(isFractionBar);
      const negative = text.startsWith('-');
      expect(barIndex).toBeGreaterThan(negative ? 1 : 0);
      expect(barIndex).toBeLessThan(answer.length - 1);
      const numerator = inkBounds(answer.slice(negative ? 1 : 0, barIndex));
      const denominator = inkBounds(answer.slice(barIndex + 1));
      const bar = inkBounds([answer[barIndex]]);
      const barGap = Math.max(cap * .20, answerBrush.size * 1.35);
      expect(numerator.maxY).toBeLessThanOrEqual(midY - barGap + 1e-10);
      expect(denominator.minY).toBeCloseTo(midY + barGap);
      expect(bar.maxX - bar.minX).toBeCloseTo(
        Math.max(numerator.maxX - numerator.minX, denominator.maxX - denominator.minX) + cap * .74 * .46,
      );
      expect(numerator.minX + numerator.maxX).toBeCloseTo(bar.minX + bar.maxX);
      expect(denominator.minX + denominator.maxX).toBeCloseTo(bar.minX + bar.maxX);
      if (negative) {
        expect(answer[0].points.every(({ y }) => y === midY)).toBe(true);
        expect(inkBounds([answer[0]]).maxX).toBeLessThan(bar.minX);
      }
      expect(answer.every(({ brush: applied }) => applied !== answerBrush)).toBe(true);
      expect(answer.map(({ brush: applied }) => applied)).toEqual(answer.map(() => answerBrush));
    },
  );

  it.each([['1/2 + 3/4', 2], ['1/2 + x', 1], ['3*pi/2 - 1/4', 2], ['-3/4 + sin(x)', 1]])(
    'stacks fraction terms in %s without overlapping adjacent ink', (text, amount) => {
      const answer = draw(text);
      const bars = answer.flatMap((stroke, index) => isFractionBar(stroke) ? [index] : []);
      expect(bars).toHaveLength(amount);
      for (const index of bars) {
        const bar = answer[index];
        const bounds = inkBounds([bar]);
        const withinBar = answer.filter((stroke) => stroke !== bar && stroke.points.every(({ x }) => (
          x >= bounds.minX && x <= bounds.maxX
        )));
        const above = withinBar.filter((stroke) => stroke.points.every(({ y }) => y < midY));
        const below = withinBar.filter((stroke) => stroke.points.every(({ y }) => y > midY));
        expect(above.length).toBeGreaterThan(0);
        expect(below.length).toBeGreaterThan(0);
        expect(withinBar).toHaveLength(above.length + below.length);
        expect(answer.filter((stroke) => !withinBar.includes(stroke) && stroke !== bar).every((stroke) => {
          const other = inkBounds([stroke]);
          return other.maxX < bounds.minX || other.minX > bounds.maxX;
        })).toBe(true);
      }
    },
  );

  it('keeps fraction bars clear of adjacent signs when using a wide brush', () => {
    const wideBrush = { ...brush, size: 12 };
    const answer = buildAnswerStrokes('-1/2+3/4', equals, wideBrush, 'board:answer', 'annotation');
    const [firstBar, secondBar] = answer.filter(isFractionBar);
    const [minus, plus] = answer.filter(({ points }) => points.length === 2 && points.every(({ y }) => y === midY));
    expect(minus.bbox.maxX).toBeLessThan(firstBar.bbox.minX);
    expect(firstBar.bbox.maxX).toBeLessThan(plus.bbox.minX);
    expect(plus.bbox.maxX).toBeLessThan(secondBar.bbox.minX);
  });

  it('draws the same radical strokes for plain text and LaTeX and draws pi', () => {
    const radical = shape('sqrt(2)/2');
    expect(radical).toHaveLength(4);
    expect(shape('\\sqrt{2}/2')).toEqual(radical);
    expect(shape('\u221a2/2')).toEqual(radical);
    expect(shape('((sqrt(2)))/((2))')).toEqual(radical);
    const pi = shape('pi/4');
    expect(pi).toHaveLength(6);
    expect(shape('\\pi/4')).toEqual(pi);
    expect(shape('\u03c0/4')).toEqual(pi);
  });

  it.each([...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ()[],\u00b7\u221e'])(
    'draws handwritten glyph %s with finite points', (char) => {
      const strokes = draw(char);
      expect(strokes.length).toBeGreaterThan(0);
      for (const { points } of strokes) {
        expect(points.length).toBeGreaterThan(0);
        expect(points.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
      }
    },
  );

  it('draws a complete trigonometric answer on one line with implicit multiplication', () => {
    const text = '-34*cos(6) + 12*sin(6) - 2';
    const strokes = draw(text);
    expect(strokes.length).toBeGreaterThan(0);
    expect(shape(text)).toEqual(shape('-34 cos(6) + 12 sin(6) - 2'));
    for (const { brush: appliedBrush, bbox } of strokes) {
      expect(appliedBrush).toEqual(answerBrush);
      expect(bbox.minX).toBeGreaterThan(equals.maxX);
    }
    expect(inkBounds(strokes).minY).toBeCloseTo(midY - cap / 2);
    expect(inkBounds(strokes).maxY).toBeCloseTo(midY + cap / 2);
  });

  it.each([
    ['2*pi', '2\u03c0'], ['3*x', '3x'], ['2*sqrt(3)', '2\u221a3'], ['(x+1)*(x-1)', '(x+1)(x-1)'],
    ['2*10^5', '2\u00b710^5'], ['2\\cdot3', '2\u00b73'], ['2\\times3', '2\u00b73'], ['2\u00d73', '2\u00b73'],
  ])('draws %s as %s', (input, formatted) => {
    expect(draw(input).length).toBeGreaterThan(0);
    expect(shape(input)).toEqual(shape(formatted));
  });

  it('raises simple superscripts and draws a caret for a compound exponent', () => {
    const strokes = draw('x^2 + C');
    const base = draw('x');
    const power = draw('2');
    expect(strokes).toHaveLength(base.length + power.length + draw('+C').length);
    const raised = inkBounds(strokes.slice(base.length, base.length + power.length));
    expect(raised.minY).toBeLessThan(midY - cap / 2);
    expect(raised.maxY - raised.minY).toBeCloseTo(cap * .55);
    expect(shape('x**2')).toEqual(shape('x^{2}'));
    expect(shape('x^{12}')).toEqual(shape('x^12'));
    expect(shape('x^{x}')).toEqual(shape('x^x'));
    expect(shape('x^{-1}')).toEqual(shape('x^-1'));
    expect(shape('x^{-1}')).toEqual(shape('x^(-1)'));
    expect(shape('x^{x+1}')).toEqual(shape('x^(x+1)'));
    expect(draw('x^{x+1}')).toHaveLength(draw('x').length + draw('^').length + draw('(x+1)').length);
  });

  it('uses the active brush and places the full answer beside the equals sign', () => {
    const answer = draw('-2.5');
    expect(answer).toHaveLength(4);
    expect(new Set(answer.map(({ id }) => id)).size).toBe(answer.length);
    for (const item of answer) {
      expect(item).toMatchObject({
        targetId: 'board:answer', layerId: 'annotation', brush: answerBrush, dirty: true, cluster_id: null,
      });
      expect(item.bbox.minX).toBeGreaterThan(equals.maxX);
      expect(item.points.length).toBeGreaterThanOrEqual(1);
      for (const point of item.points) {
        expect(point.x).toBeGreaterThanOrEqual(item.bbox.minX);
        expect(point.x).toBeLessThanOrEqual(item.bbox.maxX);
        expect(point.y).toBeGreaterThanOrEqual(item.bbox.minY);
        expect(point.y).toBeLessThanOrEqual(item.bbox.maxY);
      }
    }
    expect(answer.map(({ bbox }) => bbox.minX)).toEqual(answer.map(({ bbox }) => bbox.minX).sort((a, b) => a - b));
    const digitYs = answer[1].points.map(({ y }) => y);
    expect(Math.max(...digitYs) - Math.min(...digitYs)).toBeCloseTo(24.3);
    expect((Math.max(...digitYs) + Math.min(...digitYs)) / 2).toBeCloseTo(14);
  });
});

describe('handwritten math backend', () => {
  const proxy = '/api/math/eval';
  const fallback = 'http://127.0.0.1:8765/api/math/eval';

  function useProxy(): void {
    vi.stubGlobal('window', { location: new URL('http://localhost:5173') });
    vi.stubEnv('VITE_INKOS_OCR_URL', '');
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ['\\int_0^\\pi \\sin(x) dx', '2', '2', '2'],
    ['\\det\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}', '-2', '-2', '-2'],
    ['\\sum_{i=1}^5 i', '15', '15', '15'],
    ['\\sqrt{2}/2', 'sqrt(2)/2', '\\frac{\\sqrt{2}}{2}', '0.707107'],
    ['\\sin(\\pi/4)', 'sqrt(2)/2', '\\frac{\\sqrt{2}}{2}', '0.707107'],
  ])('upgrades %s with SymPy exact and numeric values', async (expression, exactText, exactLatex, decimalText) => {
    useProxy();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ exact: exactText, numeric: decimalText }));
    await expect(evaluateHandwrittenMath(expression, { fetchImpl })).resolves.toMatchObject({
      expression, exactText, exactLatex, decimalText, hasAlternateFormat: exactText !== decimalText,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(proxy, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ latex: expression }),
    }));
  });

  it.each(['network error', '502', 'non-JSON'])('tries the direct backend after a proxy %s', async (failure) => {
    useProxy();
    const fetchImpl = vi.fn<typeof fetch>();
    if (failure === 'network error') fetchImpl.mockRejectedValueOnce(new TypeError('Unavailable'));
    else if (failure === '502') fetchImpl.mockResolvedValueOnce(new Response(null, { status: 502 }));
    else fetchImpl.mockResolvedValueOnce(new Response('<html>'));
    fetchImpl.mockResolvedValueOnce(Response.json({ exact: 'sqrt(2)/2', numeric: '0.707107' }));
    await expect(evaluateHandwrittenMath('\\sqrt{2}/2', {
      fetchImpl, preferredFormat: 'decimal', serverUrl: 'http://localhost:5173', authToken: 'sync-token',
    })).resolves.toMatchObject({
      exactText: 'sqrt(2)/2', resultText: '0.707107', resultLatex: '0.707107', hasAlternateFormat: true,
    });
    const [[primary, request], [alternate, retry]] = fetchImpl.mock.calls;
    expect(primary).toBe(proxy);
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer sync-token');
    expect(alternate).toBe(fallback);
    expect(new Headers(retry?.headers).has('Authorization')).toBe(false);
  });

  it('returns a successful null payload without retrying the direct backend', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(null));
    await expect(evaluateMathWithBackend('\\sqrt{2}/2', { endpoints: [proxy, fallback], fetchImpl })).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(proxy, expect.objectContaining({ method: 'POST' }));
  });

  it('normalizes Unicode arithmetic and respects the anti-echo rule for the extended payload', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      exact_text: '-1/3', exact_latex: '-\\frac{1}{3}', decimal_text: '-0.333333',
    }));
    const result = await evaluateMathWithBackend('\u22121\u00f73\uff1d', { endpoints: [proxy], fetchImpl });
    expect(fetchImpl).toHaveBeenCalledWith(proxy, expect.objectContaining({ body: '{"latex":"-1/3="}' }));
    expect(result).toMatchObject({
      exactText: '-1/3', exactLatex: '-\\frac{1}{3}', resultText: '-0.333333', hasAlternateFormat: true,
      preferDecimalByDefault: true,
    });
  });

  it('formats SymPy constants and exponents and accepts numeric approximation fields', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      exact: 'pi**2', approx: Math.PI ** 2,
    }));
    await expect(evaluateMathWithBackend('\u03c0^2', { endpoints: [proxy], fetchImpl })).resolves.toMatchObject({
      exactText: 'pi**2', exactLatex: '\\pi^2', decimalText: '9.869604',
    });
  });

  it('keeps local exact, ordinary decimal, integral, and symbolic answers offline and excludes plot inputs', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const [input, resultText] of [
      ['1/2 + 1/3', '5/6'], ['1\u00f73', '0.333333'], ['7.5/3=', '2.5'],
      ['\\int_1^5 x^2 dx', '124/3'], ['diff(sin(x), x)', 'cos(x)'],
      ['sin(0)', '0'],
    ]) {
      await expect(evaluateHandwrittenMath(input, { fetchImpl })).resolves.toMatchObject({ resultText });
    }
    await expect(evaluateHandwrittenMath('y=sin(x)', { fetchImpl })).resolves.toBeNull();
    await expect(evaluateHandwrittenMath('f(x)=\\unknown(x)', { fetchImpl })).resolves.toBeNull();
    await expect(evaluateHandwrittenMath('(-42)', { fetchImpl })).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['\\lambda = \\frac{d \\sin\\theta_3}{3} = \\frac{6 \\times 10^{-6} \\times 0.3}{3}', '6e-7'],
    ['\\lambda = \\frac{d \\sin\\theta_3}{3} = \\frac{6 \\times 10^{-6} \\times 0.3}{3} =', '6e-7'],
    ['λ = (6 * 10^-6 * 0.3) / 3', '6e-7'],
  ])('evaluates handwritten derivation %s locally', async (input, resultText) => {
    await expect(evaluateHandwrittenMath(input, { allowBackend: false })).resolves.toMatchObject({
      resultText, exactText: resultText,
    });
  });

  it('preserves the complete handwritten derivation in the backend evaluation request', async () => {
    useProxy();
    const input = '\\lambda = \\frac{d \\sin\\theta_3}{3} = \\frac{6 \\times 10^{-6} \\times 0.3}{3}';
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ exact: '3/5000000', numeric: '6e-7' }));
    await expect(evaluateHandwrittenMath(input, { fetchImpl })).resolves.toMatchObject({
      exactText: '3/5000000', decimalText: '6e-7',
    });
    expect(fetchImpl).toHaveBeenCalledWith(proxy, expect.objectContaining({ body: JSON.stringify({ latex: input }) }));
  });

  it('returns the local approximation or null when the backend is unreachable', async () => {
    useProxy();
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Unavailable'));
    const radical = '\\sqrt{2}/2';
    await expect(evaluateHandwrittenMath(radical, { fetchImpl })).resolves.toEqual(evaluateMathNote(radical + '='));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(evaluateHandwrittenMath('\\sum_{i=1}^5 i', { fetchImpl })).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    await expect(evaluateHandwrittenMath(radical, { fetchImpl, allowBackend: false }))
      .resolves.toEqual(evaluateMathNote(radical + '='));
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('does not start a fallback request after cancellation', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('Aborted');
    });
    await expect(evaluateMathWithBackend('\\sqrt{2}', {
      endpoints: [proxy, fallback], signal: controller.signal, fetchImpl,
    })).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('resolves indefinite integrals with integration constant', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      exact: 'x^3/3 + C', exact_latex: '\\frac{x^3}{3} + C', evalStatus: 'ok',
    }));
    await expect(evaluateMathWithBackend('\\int x^2 dx', { endpoints: [proxy], fetchImpl })).resolves.toMatchObject({
      exactText: 'x^3/3 + C', exactLatex: '\\frac{x^3}{3} + C',
    });
  });

  it('resolves numerical approximate integrals', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      exact: '0.746824', exact_latex: '\\approx 0.746824', approximate: true, evalStatus: 'ok',
    }));
    await expect(evaluateMathWithBackend('\\int_0^1 \\sin(x^2) dx', { endpoints: [proxy], fetchImpl })).resolves.toMatchObject({
      exactText: '0.746824', exactLatex: '\\approx 0.746824',
    });
  });

  it('captures evalStatus for unsolvable or timeout errors', async () => {
    useProxy();
    for (const [evalStatus, fields] of [
      ['unsolvable', { exact: null, latex: null }],
      ['timeout', { exact_text: 'timeout', exact_latex: null }],
    ] as const) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ evalStatus, ...fields }));
      await expect(evaluateHandwrittenMath('\\sum_{i=1}^{\\infty} i', { fetchImpl, backendUrl: proxy.toString(), serverUrl: proxy.toString(), authToken: '' })).resolves.toBeNull();
    }
  });
});
