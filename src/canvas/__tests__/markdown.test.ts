// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { expressionToLatex, renderMarkdown } from '../markdown';

function renderNote(content: string, autoEvaluate = true): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = renderMarkdown(content, autoEvaluate);
  return template.content;
}

describe('Math Notes in Markdown', () => {
  it.each([
    [String.raw`\int_{0}^{5} x^{2} dx =`, String.raw`\int_{0}^{5} x^{2} dx = \frac{125}{3}`, '125/3'],
    ['2 + 3 * 4 =', String.raw`2 + 3 \cdot  4 = 14`, '14'],
  ])('renders %s and its answer as one KaTeX equation', (input, latex, result) => {
    const note = renderNote(input);
    expect(note.querySelectorAll('.katex')).toHaveLength(1);
    expect(note.querySelector('.ink-math-katex annotation')?.textContent).toBe(latex);
    expect(note.querySelector('.ink-math-handwriting')?.textContent).toBe(`${input} ${result}`);
    const equation = note.querySelector('.ink-math-result')!;
    expect([...equation.childNodes]).toEqual([
      equation.querySelector('.ink-math-katex'),
      equation.querySelector('.ink-math-handwriting'),
    ]);
  });

  it('renders only the evaluated result for symbolic commands', () => {
    const note = renderNote('solve(2*x + 5 = 13, x) =');
    expect(note.querySelector('.ink-math-katex annotation')?.textContent).toBe('x = 4');
    expect(note.querySelector('.ink-math-handwriting')?.textContent).toBe('x = 4');
    expect(note.textContent).not.toContain('solve');
  });

  it('renders a plot below the KaTeX equation for a function', () => {
    const note = renderNote('y = sin(x)');
    expect(note.querySelectorAll('.katex')).toHaveLength(1);
    expect(note.querySelector('.ink-math-katex annotation')?.textContent)
      .toBe(String.raw`y = \operatorname{sin}\left(x\right)`);
    expect(note.querySelector('.ink-math-result')?.lastElementChild?.matches('.ink-math-plot')).toBe(true);
  });

  it('respects disabled auto-evaluation and fenced code blocks', () => {
    const disabled = renderNote('2 + 3 * 4 =', false);
    expect(disabled.querySelector('.ink-math-result')).toBeNull();
    expect(disabled.querySelector('p')?.textContent).toBe('2 + 3 * 4 =');

    const fenced = renderNote('```\n2 + 3 * 4 =\n```');
    expect(fenced.querySelector('.ink-math-result')).toBeNull();
    expect(fenced.querySelector('pre code')?.textContent).toBe('2 + 3 * 4 =\n');
  });
});

describe('expressionToLatex', () => {
  it.each([
    [String.raw`\int_{0}^{5} \frac{x^{2}}{\sqrt{2}} \, dx + \sum`,
      String.raw`\int_{0}^{5} \frac{x^{2}}{\sqrt{2}} \, dx + \sum`],
    ['∫_0^5 x² dx − 2×π÷3 + 2³ ≤ 6 ≥ 1',
      String.raw`\int _0^5 x^2 dx - 2\times \pi \div 3 + 2^3 \le  6 \ge  1`],
    ['sqrt((1 + √(4)) * 3)', String.raw`\sqrt{(1 + \sqrt{4}) \cdot  3}`],
    ['2^10 + 3^(-2) + 2^3^2 % 7', String.raw`2^{10} + 3^{-2} + 2^{3^{2}} \bmod  7`],
    ['-34*cos(6) + 12*sin(6) - 2', String.raw`-34\cos(6) + 12\sin(6) - 2`],
    ['3*x + 2*pi + 2*sqrt(3) + (x+1)*(x-1)', String.raw`3x + 2\pi  + 2\sqrt{3} + (x+1)(x-1)`],
    [String.raw`\pi * x + 2*\sqrt{3} + 3*\cos(x)`, String.raw`\pi x + 2\sqrt{3} + 3\cos(x)`],
    ['2*3 + 2*10^5', String.raw`2\cdot 3 + 2\cdot 10^5`],
    ['sinh(x) + arcsin(x) + ln(x) + exp(x) + since', String.raw`\sinh(x) + \arcsin(x) + \ln(x) + \exp(x) + since`],
    [String.raw`\operatorname{sin}(x) + \text{cos or tan}`, String.raw`\operatorname{sin}(x) + \text{cos or tan}`],
  ])('converts %s to LaTeX', (expression, latex) => {
    expect(expressionToLatex(expression)).toBe(latex);
  });
});
