import katex from 'katex';
import { Marked, type MarkedExtension, type TokenizerAndRendererExtension } from 'marked';
import { evaluateMathNote, type MathNoteResult } from '../engine/mathNotes';

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function mathExtension(displayMode: boolean): TokenizerAndRendererExtension {
  const name = displayMode ? 'displayMath' : 'inlineMath';
  return {
    name,
    level: displayMode ? 'block' : 'inline',
    start: (source) => source.indexOf(displayMode ? '$$' : '$'),
    tokenizer(source) {
      const pattern = displayMode ? /^\$\$\s*([\s\S]+?)\s*\$\$(?:\n|$)/ : /^\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)/;
      const match = pattern.exec(source);
      if (match) return { type: name, raw: match[0], text: match[1] };
    },
    renderer(token) {
      return katex.renderToString(token.text, { displayMode, throwOnError: false, trust: false });
    },
  };
}

function safeLink(href: string): boolean {
  return /^(?:https?:\/\/|mailto:|#)/i.test(href);
}

function renderPlot(points: NonNullable<MathNoteResult['plotPoints']>): string {
  if (points.length < 2) return '';
  const width = 240, height = 96, inset = 6;
  const xMin = Math.min(...points.map(({ x }) => x), 0), xMax = Math.max(...points.map(({ x }) => x), 0);
  const yMin = Math.min(...points.map(({ y }) => y), 0), yMax = Math.max(...points.map(({ y }) => y), 0);
  const px = (x: number) => inset + (x - xMin) / (xMax - xMin || 1) * (width - 2 * inset);
  const py = (y: number) => height - inset - (y - yMin) / (yMax - yMin || 1) * (height - 2 * inset);
  const step = (xMax - xMin) / 200;
  const path = points.map(({ x, y }, i) => `${i && x - points[i - 1].x < step * 1.5 &&
    Math.abs(py(y) - py(points[i - 1].y)) < height / 2 ? 'L' : 'M'}${px(x).toFixed(2)} ${py(y).toFixed(2)}`).join(' ');
  return `<svg class="ink-math-plot" viewBox="0 0 ${width} ${height}" role="img" aria-label="Function plot">` +
    `<path class="ink-math-axes" d="M0 ${py(0)}H${width} M${px(0)} 0V${height}"/>` +
    `<path d="${path}"/></svg>`;
}

const latexOperators = new Map([
  ['*', '\\cdot '], ['×', '\\times '], ['÷', '\\div '], ['−', '-'], ['%', '\\bmod '],
  ['π', '\\pi '], ['∫', '\\int '], ['²', '^2'], ['³', '^3'], ['≤', '\\le '], ['≥', '\\ge '],
  ['pi', '\\pi '], ['int', '\\int '],
]);

const numericPower = String.raw`\^\s*[+−-]?\s*(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?`;
const uprightFunction = String.raw`(?:sin|cos|tan|sec|csc|cot|arcsin|arccos|arctan|sinh|cosh|tanh|ln|log|exp)`;
const mathTokens = new RegExp([
  String.raw`\\(?:operatorname\*?|text|mathrm)\s*\{[^{}]*\}`,
  String.raw`\\(?:[a-z]+|[^a-z])`,
  String.raw`(?<=[a-z\dπ)\]}])\s*(\*)\s*(?=[a-zπ√(]|\\(?:pi|sqrt|${uprightFunction})\b|\\left\s*\()`,
  String.raw`(?<!\w)sqrt\s*\(|√\s*\(|\^\s*\(`,
  String.raw`${numericPower}(?:\s*${numericPower})*`,
  String.raw`\b(${uprightFunction})\b`,
  String.raw`\bpi\b|\bint(?=\s*_)|[()*×÷−%π∫²³≤≥]`,
].join('|'), 'gi');

export function expressionToLatex(expression: string): string {
  const closingParens: string[] = [];
  return expression.replace(mathTokens, (token, implicitProduct: string | undefined, fn: string | undefined, offset: number) => {
    if (token.startsWith('\\')) return token;
    if (implicitProduct) {
      // An omitted product after a LaTeX control word must leave its name delimited.
      return /\\[a-z]+$/i.test(expression.slice(0, offset)) ? ' ' : '';
    }
    if (fn) return `\\${fn.toLowerCase()}`;
    if (token === ')') return closingParens.pop() ?? token;
    if (token.endsWith('(')) {
      closingParens.push(token === '(' ? ')' : '}');
      if (token.startsWith('^')) return '^{';
      return token === '(' ? token : '\\sqrt{';
    }
    if (token.startsWith('^')) {
      if (/^\^\s*\d$/.test(token)) return token;
      const exponents = token.slice(1).split('^').map((exponent) => exponent.replaceAll('−', '-').trim());
      return `^{${exponents.join('^{')}${'}'.repeat(exponents.length)}`;
    }
    return latexOperators.get(token.toLowerCase()) ?? token;
  });
}

const mathNoteExtension: TokenizerAndRendererExtension = {
  name: 'inkMathNote', level: 'block',
  start: (source) => {
    const match = /^(?:[ \t]*[=\uff1d][^\n]+|[^\n]+[=\uff1d][ \t]*$|[ \t]*(?:y|f\(x\))[ \t]*[=\uff1d][^\n]+)/m.exec(source);
    return match?.index;
  },
  tokenizer(source) {
    const raw = source.match(/^[^\n]+(?:\n|$)/)?.[0];
    if (!raw || /^(?: {4}|\t)/.test(raw)) return;
    const result = evaluateMathNote(raw);
    if (result) return { type: 'inkMathNote', raw, result };
  },
  renderer(token) {
    const { expression, resultText, resultLatex, plotPoints } = token.result as MathNoteResult;
    const showExpression = !plotPoints && !/^(?:solve|diff|integrate)\s*\(/i.test(expression);
    const equation = showExpression ? `${expressionToLatex(expression)} = ${resultLatex}` : resultLatex;
    const handwriting = showExpression ? `${expression} = ${resultText}` : resultText;
    const latex = katex.renderToString(equation, { throwOnError: false, trust: false });
    return `<div class="ink-math-result"><span class="ink-math-katex">${latex}</span>` +
      `<span class="ink-math-handwriting">${escapeHtml(handwriting)}</span>${plotPoints ? renderPlot(plotPoints) : ''}</div>`;
  },
};

const markdownOptions: MarkedExtension = {
  gfm: true,
  breaks: true,
  renderer: {
    html: ({ text }) => escapeHtml(text),
    link({ href, tokens, title }) {
      const label = this.parser.parseInline(tokens);
      if (!safeLink(href)) return label;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noopener noreferrer">${label}</a>`;
    },
    image({ href, text, title }) {
      const alt = escapeHtml(text);
      if (!/^https?:\/\//i.test(href) && !/^data:image\/(png|jpeg|gif|webp);base64,/i.test(href)) return alt;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<img src="${escapeHtml(href)}" alt="${alt}"${titleAttr} loading="lazy" referrerpolicy="no-referrer">`;
    },
  },
};

const mathExtensions = [mathExtension(true), mathExtension(false)];
const markdown = new Marked({ ...markdownOptions, extensions: mathExtensions });
const mathMarkdown = new Marked({ ...markdownOptions, extensions: [...mathExtensions, mathNoteExtension] });

export function renderMarkdown(content: string, autoEvaluate = true): string {
  return (autoEvaluate ? mathMarkdown : markdown).parse(content, { async: false });
}
