import { describe, expect, it } from 'vitest';
import {
  buildMathNoteResult,
  evaluateMathNote,
  formatDecimalApproximation,
  formatMathResultForDisplay,
  isIrreducibleSingleDivisionInput,
  resolveMathResultFormat,
} from '../mathNotes';

describe('exact Math Notes results', () => {
  it.each([
    ['1/2 + 1/3 =', '5/6', '\\frac{5}{6}', '0.833333'],
    ['7/4 - 1/2 =', '5/4', '\\frac{5}{4}', '1.25'],
    ['2\u00f74=', '1/2', '\\frac{1}{2}', '0.5'],
    ['\\frac{1}{2} + \\frac{1}{3} =', '5/6', '\\frac{5}{6}', '0.833333'],
    ['\\int_1^5 x^2 dx =', '124/3', '\\frac{124}{3}', '41.333333'],
    ['\\int_{1}^{5} \\mathrm{x}^{2} \\; \\mathrm{dx}', '124/3', '\\frac{124}{3}', '41.333333'],
    ['(2/3)^-2 =', '9/4', '\\frac{9}{4}', '2.25'],
    ['1/-3=', '-1/3', '\\frac{-1}{3}', '-0.333333'],
  ])('evaluates %s in both formats and displays the simplified exact result', (input, exactText, exactLatex, decimalText) => {
    expect(evaluateMathNote(input, 'exact')).toMatchObject({
      exactText, exactLatex, decimalText, resultText: exactText, resultLatex: exactLatex,
      hasAlternateFormat: true, preferDecimalByDefault: false,
    });
    expect(evaluateMathNote(input, 'decimal')).toMatchObject({
      exactText, exactLatex, decimalText, resultText: decimalText, resultLatex: decimalText, hasAlternateFormat: true,
    });
  });

  it.each([
    ['4\u00f72=', '2'], ['2 + 3 * 4 =', '14'], ['0/3=', '0'], ['5/1=', '5'],
    ['(1/2 + 1/3)*6=', '5'], ['-2^2=', '-4'], ['\\mathbf{2+3}=', '5'],
    ['9007199254740993 - 9007199254740992 =', '1'],
    ['999999999999999999 / 3 =', '333333333333333333'],
  ])('displays %s as an integer without a toggle', (input, text) => {
    expect(evaluateMathNote(input, 'decimal')).toMatchObject({
      exactText: text, exactLatex: text, decimalText: text, resultText: text, hasAlternateFormat: false,
    });
  });

  it.each([
    ['1\u00f73=', '1/3', '0.333333'],
    ['1/3=', '1/3', '0.333333'],
    ['5\u00f72=', '5/2', '2.5'],
    ['7/3=', '7/3', '2.333333'],
    ['\\frac{1}{3}=', '1/3', '0.333333'],
    ['-\\frac{1}{3}=', '-1/3', '-0.333333'],
    ['-(7/3)=', '-7/3', '-2.333333'],
  ])('defaults %s to a decimal without losing the exact fraction', (input, exactText, decimalText) => {
    const result = evaluateMathNote(input, 'exact');
    expect(result).toMatchObject({
      exactText, decimalText, resultText: decimalText, resultLatex: decimalText,
      hasAlternateFormat: true, preferDecimalByDefault: true,
    });
    expect(formatMathResultForDisplay(result!, 'exact').text).toBe(exactText);
  });

  it.each([
    ['7.5/3=', '2.5'], ['1e0/3=', '0.333333333333'], ['sin(pi/6) + cos(0) =', '1.5'],
    ['2^21/3=', '699050.666667'], ['9^(1/2)=', '3'],
  ])('keeps the existing numerical evaluation of %s', (input, resultText) => {
    expect(evaluateMathNote(input)).toMatchObject({ resultText, exactText: resultText, hasAlternateFormat: false });
  });

  it.each(['1/0=', '1/(2-2)=', '0^-1='])('rejects undefined rational expression %s', (input) => {
    expect(evaluateMathNote(input)).toBeNull();
  });

  it.each([
    ['solve(2*x + 5 = 13, x) =', 'x = 4'],
    ['diff(x^3, x) =', '3*x^2'],
    ['integrate(3*x^2, x) =', 'x^3 + C'],
    ['y = sin(x)', 'y = sin(x)'],
  ])('provides a single format for %s', (input, text) => {
    const result = evaluateMathNote(input, 'decimal');
    expect(result).toMatchObject({
      exactText: text, resultText: text, exactLatex: expect.any(String), hasAlternateFormat: false,
    });
    expect(result?.decimalText).toBeUndefined();
  });

  it.each([
    ['\\lambda = \\frac{6 \\times 10^{-6} \\times 0.3}{3}', '6e-7'],
    ['v_0 = 2 + 3 \\times 4', '14'],
    ['λ = (6 * 10^-6 * 0.3) / 3', '6e-7'],
    ['\\lambda = \\frac{d \\sin\\theta_3}{3} = \\frac{6 \\times 10^{-6} \\times 0.3}{3}', '6e-7'],
    ['\\lambda = \\frac{d \\sin\\theta_3}{3} = \\frac{6 \\times 10^{-6} \\times 0.3}{3} =', '6e-7'],
    ['\\lambda = 1 + 1 = 2', '2'],
    ['1 + 1 = 2', '2'],
  ])('evaluates derivation %s as %s', (input, resultText) => {
    expect(evaluateMathNote(input)).toMatchObject({ resultText, exactText: resultText });
  });

  it.each(['x + 2 = 5', '2*x = 10', 'x^2 - 4 = 0'])('does not reinterpret equation %s as a derivation', (input) => {
    expect(evaluateMathNote(input)).toBeNull();
  });
});

describe('Math Notes formatting', () => {
  it.each([
    [124 / 3, '41.333333'], [1 / 3, '0.333333'], [5 / 6, '0.833333'], [5 / 2, '2.5'],
    [5 / 4, '1.25'], [Math.SQRT2 / 2, '0.707107'], [-0, '0'], [42, '42'],
    [0.0000001, '1e-7'], [-0.000000123456789, '-1.23457e-7'], [1e15 + 0.25, '1e+15'],
  ])('formats %s as %s', (value, expected) => {
    expect(formatDecimalApproximation(value)).toBe(expected);
  });

  it.each([
    '1/3', '1\u00f73=', '5\u00f72=', '7/3=', '-1/3=', '\\frac{1}{3}=', '1 \\div 3 =',
    '-(7/3)=', '-\\frac{7}{3}', '$1/3$', '\\(1\\div3\\)', '\\[1/3\\]',
    '\uff1d $$\\displaystyle \\left(-7/3\\right)$$ \uff1d',
  ])('recognizes irreducible single division in %s', (input) => {
    expect(isIrreducibleSingleDivisionInput(input)).toBe(true);
  });

  it.each([
    '2\u00f74=', '2/4=', '4\u00f72=', '6/9=', '1/2 + 1/3 =', '7/4 - 1/2 =', '(1+1)/3=',
    '0/3=', '5/1=', '1/-3=', '\\int_1^5 x^2 dx =', '7.5/3=', '1e0/3=', '1/3.0=', '1 2/7=',
  ])('does not apply the single division rule to %s', (input) => {
    expect(isIrreducibleSingleDivisionInput(input)).toBe(false);
  });

  it('only selects a decimal default when there is an alternate format', () => {
    const result = buildMathNoteResult({ expression: '2+2', exactText: '4', decimalText: '4', preferredFormat: 'decimal' });
    expect(result).toMatchObject({ exactLatex: '4', hasAlternateFormat: false, resultText: '4' });
    expect(resolveMathResultFormat({ ...result, preferDecimalByDefault: true }, 'decimal')).toBe('exact');
  });
});
