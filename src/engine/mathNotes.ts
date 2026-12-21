export type MathResultFormat = 'exact' | 'decimal';

export function guestMathServiceNotice(status: number, retryAfter: string | null, now = Date.now()) {
  if (status === 403) return { message: '房主已关闭公式识别与求值。', retryAt: now + 15_000 };
  if (status !== 429) return null;
  const value = retryAfter?.trim();
  const delay = value ? (/^\d+$/.test(value) ? Number(value) : (Date.parse(value) - now) / 1000) : NaN;
  const seconds = Number.isFinite(delay) ? delay : 60;
  return {
    message: '房间的公式识别与求值已达到每分钟 20 次上限，请稍后重试。',
    retryAt: now + Math.min(86_400, Math.max(1, seconds)) * 1000,
  };
}

export interface MathNoteResult {
  expression: string;
  resultText: string;
  resultLatex: string;
  exactText: string;
  exactLatex: string;
  decimalText?: string;
  hasAlternateFormat: boolean;
  preferDecimalByDefault?: boolean;
  plotPoints?: Array<{ x: number; y: number }>;
}

export function formatDecimalApproximation(value: number): string {
  if (!Number.isFinite(value) || Number.isInteger(value)) return String(value);
  const magnitude = Math.abs(value);
  const text = magnitude < 1e-6 || magnitude >= 1e15 ? value.toPrecision(6) : value.toFixed(6);
  return text.replace(/(\.\d*?[1-9])0+(?=e|$)|\.0+(?=e|$)/, '$1');
}

export function resolveMathResultFormat(
  result: Pick<MathNoteResult, 'hasAlternateFormat' | 'decimalText' | 'preferDecimalByDefault'>,
  preferredFormat?: MathResultFormat,
): MathResultFormat {
  if (!result.hasAlternateFormat || !result.decimalText) return 'exact';
  return preferredFormat === 'decimal' || result.preferDecimalByDefault ? 'decimal' : 'exact';
}

export function formatMathResultForDisplay(result: MathNoteResult, format: MathResultFormat): { text: string; latex: string } {
  if (format === 'decimal' && result.decimalText) return { text: result.decimalText, latex: result.decimalText };
  return { text: result.exactText, latex: result.exactLatex };
}

export function buildMathNoteResult(input: {
  expression: string;
  exactText: string;
  exactLatex?: string;
  decimalText?: string;
  preferDecimalByDefault?: boolean;
  preferredFormat?: MathResultFormat;
  plotPoints?: MathNoteResult['plotPoints'];
}): MathNoteResult {
  const { expression, exactText, exactLatex = exactText, decimalText, preferDecimalByDefault, preferredFormat, plotPoints } = input;
  const result: MathNoteResult = {
    expression, exactText, exactLatex, resultText: exactText, resultLatex: exactLatex,
    hasAlternateFormat: Boolean(exactText && decimalText && exactText !== decimalText),
    ...(decimalText !== undefined && { decimalText }),
    ...(preferDecimalByDefault !== undefined && { preferDecimalByDefault }),
    ...(plotPoints && { plotPoints }),
  };
  const { text, latex } = formatMathResultForDisplay(result, resolveMathResultFormat(result, preferredFormat));
  return { ...result, resultText: text, resultLatex: latex };
}

type Operator = '=' | '+' | '-' | '*' | '/' | '%' | '^';
type Expression =
  | { kind: 'number'; value: number; integerLiteral?: string }
  | { kind: 'symbol'; name: string }
  | { kind: 'negative'; value: Expression }
  | { kind: 'binary'; op: Operator; left: Expression; right: Expression }
  | { kind: 'call'; name: string; args: Expression[] }
  | { kind: 'list'; items: Expression[] };

const precedence = new Map<string, number>([['=', 1], ['+', 10], ['-', 10], ['*', 20], ['/', 20], ['%', 20], ['^', 40]]);
const numberPattern = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const symbolPattern = /^[a-z][a-z_0-9]*$/i;

function invalid(): never {
  throw new Error('Unsupported math expression');
}

function stripMathDelimiters(input: string): string {
  const match = /^(?:\$\$([\s\S]*?)\$\$|\$([^$]*)\$|\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\))$/.exec(input.trim());
  return (match?.slice(1).find((part) => part !== undefined) ?? input).trim();
}

function normalizeLatex(source: string, mergeSpacedDigits = true): string {
  let result = source.replace(/\\(?:displaystyle|limits|left|right)(?![a-z])/g, '')
    .replace(/\\[,!;: ]|\\(?:quad|qquad)(?![a-z])/g, ' ');
  if (mergeSpacedDigits) result = result.replace(/(?<=\d)[ \t]+(?=\d)/g, '');
  result = result.replace(/\\(?:times|cdot)(?![a-z])/g, '*').replace(/\\div(?![a-z])/g, '/')
    .replace(/\\pi(?![a-z])/g, 'pi');
  let previous: string;
  do {
    previous = result;
    result = previous.replace(/\\(?:mathrm|mathbf|mathit|mathfrak|mathcal|mathsf|text|operatorname)\s*\{([^{}]+)\}/g, '$1');
  } while (result !== previous);
  return result;
}

function greatestCommonDivisor(a: bigint, b: bigint): bigint {
  if (a < 0n) a = -a;
  while (b) [a, b] = [b, a % b];
  return a;
}

export function isIrreducibleSingleDivisionInput(input: string): boolean {
  if (input.length > 512) return false;
  const value = stripMathDelimiters(input.replaceAll('\uff1d', '='));
  let expression = normalizeLatex(stripMathDelimiters(value.replace(/^=|=$/g, '')), false)
    .replaceAll('\u2212', '-').replaceAll('\u00f7', '/').trim();
  const wrapper = /^-?\s*\(([\s\S]*)\)$/;
  for (let group = wrapper.exec(expression); group; group = wrapper.exec(expression)) expression = group[1].trim();
  const match = /^-?\s*(\d+)\s*\/\s*(\d+)$/.exec(expression)
    ?? /^-?\s*\\frac\s*\{\s*(-?\d+)\s*\}\s*\{\s*(\d+)\s*\}$/.exec(expression);
  if (!match) return false;
  const numerator = BigInt(match[1]);
  const denominator = BigInt(match[2]);
  return numerator !== 0n && denominator > 1n && greatestCommonDivisor(numerator, denominator) === 1n;
}

function normalizeLatexGroups(source: string): string {
  let previous: string;
  let result = source;
  do {
    previous = result;
    result = previous.replace(/\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '(($1)/($2))')
      .replace(/\\(sqrt|sin|cos|tan|log|ln)\s*\{([^{}]+)\}/g, '$1($2)')
      .replace(/\^\s*\{([^{}]+)\}/g, '^($1)');
  } while (result !== previous);
  return result.replace(/\\(sqrt|sin|cos|tan|log|ln)\b(?=\s*\()/g, '$1');
}

function parse(source: string, implicitVariable?: string): Expression {
  const input = normalizeLatexGroups(source).replaceAll('\u2212', '-').replaceAll('\u00d7', '*').replaceAll('\u00f7', '/')
    .replaceAll('\u03c0', ' pi ').replaceAll('\u00b2', '^2').replaceAll('\u00b3', '^3');
  const tokens = input.match(/\s+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z][a-z_0-9]*|[-+*/^%(),=\[\]]/gi) ?? [];
  if (tokens.join('') !== input) invalid();
  const parts = tokens.filter((token) => !/^\s/.test(token));
  let position = 0;

  function sequence(end: ')' | ']'): Expression[] {
    const items: Expression[] = [];
    if (parts[position] !== end) {
      items.push(read(0));
      while (parts[position] === ',') {
        position++;
        items.push(read(0));
      }
    }
    if (parts[position++] !== end) invalid();
    return items;
  }

  function primary(): Expression {
    const token = parts[position++];
    if (token === '(') {
      const value = read(0);
      if (parts[position++] !== ')') invalid();
      return value;
    }
    if (token === '[') return { kind: 'list', items: sequence(']') };
    if (token === '+' || token === '-') {
      const value = read(30);
      return token === '-' ? { kind: 'negative', value } : value;
    }
    if (token && numberPattern.test(token)) {
      return { kind: 'number', value: Number(token), integerLiteral: /^\d+$/.test(token) ? token : undefined };
    }
    if (!token || !symbolPattern.test(token)) invalid();
    if (parts[position] === '(' && token !== implicitVariable) {
      position++;
      return { kind: 'call', name: token, args: sequence(')') };
    }
    return { kind: 'symbol', name: token };
  }

  function read(minimum: number): Expression {
    let left = primary();
    for (;;) {
      const next = parts[position];
      const implicitProduct = implicitVariable !== undefined && (next === implicitVariable || next === '(');
      const op = implicitProduct ? '*' : next;
      const priority = precedence.get(op);
      if (!priority || priority < minimum) return left;
      if (!implicitProduct) position++;
      left = { kind: 'binary', op: op as Operator, left, right: read(priority + (op === '^' ? 0 : 1)) };
    }
  }

  const result = read(0);
  if (position !== parts.length) invalid();
  return result;
}

const scalarFunctions = new Map<string, (x: number) => number>([
  ['sin', Math.sin], ['cos', Math.cos], ['tan', Math.tan],
  ['asin', Math.asin], ['acos', Math.acos], ['atan', Math.atan],
  ['sinh', Math.sinh], ['cosh', Math.cosh], ['tanh', Math.tanh],
  ['sqrt', Math.sqrt], ['abs', Math.abs], ['exp', Math.exp],
  ['ln', Math.log], ['log', Math.log10], ['log10', Math.log10],
]);

function determinant(matrix: number[][]): number {
  if (!matrix.length || matrix.some((row) => row.length !== matrix.length)) invalid();
  let result = 1;
  for (let column = 0; column < matrix.length; column++) {
    let pivot = column;
    for (let row = column + 1; row < matrix.length; row++) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row;
    }
    if (matrix[pivot][column] === 0) return 0;
    if (pivot !== column) {
      [matrix[column], matrix[pivot]] = [matrix[pivot], matrix[column]];
      result *= -1;
    }
    const diagonal = matrix[column][column];
    result *= diagonal;
    for (let row = column + 1; row < matrix.length; row++) {
      const multiplier = matrix[row][column] / diagonal;
      for (let offset = column + 1; offset < matrix.length; offset++) {
        matrix[row][offset] -= multiplier * matrix[column][offset];
      }
    }
  }
  return result;
}

function operation(op: Operator, left: number, right: number): number {
  switch (op) {
    case '+': return left + right;
    case '-': return left - right;
    case '*': return left * right;
    case '/': return left / right;
    case '%': return left % right;
    case '^': return left ** right;
    case '=': return NaN;
  }
}

function scalar(expression: Expression, x?: number): number {
  switch (expression.kind) {
    case 'number': return expression.value;
    case 'symbol': {
      if (expression.name === 'pi') return Math.PI;
      if (expression.name === 'e') return Math.E;
      return expression.name === 'x' ? x ?? NaN : NaN;
    }
    case 'negative': return -scalar(expression.value, x);
    case 'binary': {
      const left = scalar(expression.left, x);
      const right = scalar(expression.right, x);
      return Number.isFinite(left) && Number.isFinite(right) ? operation(expression.op, left, right) : NaN;
    }
    case 'call': {
      if (expression.args.length !== 1) return NaN;
      const [argument] = expression.args;
      if (expression.name === 'det' && argument.kind === 'list') {
        const matrix = argument.items.map((row) => row.kind === 'list' ? row.items.map((item) => scalar(item, x)) : []);
        return matrix.every((row) => row.every(Number.isFinite)) ? determinant(matrix) : NaN;
      }
      const value = scalar(argument, x);
      return Number.isFinite(value) ? scalarFunctions.get(expression.name)?.(value) ?? NaN : NaN;
    }
    case 'list': return NaN;
  }
}

const number = (value: number): Expression => ({ kind: 'number', value });
const symbol = (name: string): Expression => ({ kind: 'symbol', name });
const call = (name: string, argument: Expression): Expression => ({ kind: 'call', name, args: [argument] });

interface Rational {
  numerator: bigint;
  denominator: bigint;
}

const maxRationalMagnitude = 10n ** 150n;
const maxRationalExponent = 20n;

function reduceRational(numerator: bigint, denominator: bigint): Rational | undefined {
  if (denominator === 0n) invalid();
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const divisor = greatestCommonDivisor(numerator, denominator);
  numerator /= divisor;
  denominator /= divisor;
  if (numerator <= -maxRationalMagnitude || numerator >= maxRationalMagnitude || denominator >= maxRationalMagnitude) return;
  return { numerator, denominator };
}

function evaluateRational(expression: Expression): Rational | undefined {
  if (expression.kind === 'number') {
    return expression.integerLiteral === undefined ? undefined : reduceRational(BigInt(expression.integerLiteral), 1n);
  }
  if (expression.kind === 'negative') {
    const value = evaluateRational(expression.value);
    return value && { numerator: -value.numerator, denominator: value.denominator };
  }
  if (expression.kind !== 'binary') return;
  const left = evaluateRational(expression.left);
  const right = evaluateRational(expression.right);
  if (!left || !right) return;
  const { numerator: a, denominator: b } = left;
  const { numerator: c, denominator: d } = right;
  switch (expression.op) {
    case '+': return reduceRational(a * d + c * b, b * d);
    case '-': return reduceRational(a * d - c * b, b * d);
    case '*': return reduceRational(a * c, b * d);
    case '/': return reduceRational(a * d, b * c);
    case '^': {
      if (d !== 1n || c < -maxRationalExponent || c > maxRationalExponent) return;
      return c < 0n ? reduceRational(b ** -c, a ** -c) : reduceRational(a ** c, b ** c);
    }
    default: return;
  }
}

function negate(value: Expression): Expression {
  if (value.kind === 'number') return number(-value.value);
  if (value.kind === 'negative') return value.value;
  return { kind: 'negative', value };
}

function binary(op: Operator, left: Expression, right: Expression): Expression {
  const a = left.kind === 'number' ? left.value : undefined;
  const b = right.kind === 'number' ? right.value : undefined;
  if (op !== '=' && a !== undefined && b !== undefined) {
    const value = operation(op, a, b);
    return Number.isFinite(value) ? number(value) : invalid();
  }
  if ((op === '+' || op === '-') && b === 0) return left;
  if (op === '+' && a === 0) return right;
  if (op === '-' && a === 0) return negate(right);
  if (op === '*') {
    if (a === 0 || b === 0) return number(0);
    if (a === 1) return right;
    if (b === 1) return left;
    if (a === -1) return negate(right);
    if (b === -1) return negate(left);
  }
  if ((op === '/' || op === '^') && b === 1) return left;
  if (op === '^' && b === 0) return number(1);
  return { kind: 'binary', op, left, right };
}

const maxPolynomialDegree = 64;

function multiplyPolynomials(left: number[], right: number[]): number[] | undefined {
  const degree = left.length + right.length - 2;
  if (degree > maxPolynomialDegree) return;
  const coefficients = Array<number>(degree + 1).fill(0);
  left.forEach((a, i) => right.forEach((b, j) => { coefficients[i + j] += a * b; }));
  return coefficients;
}

function polynomial(expression: Expression, variable: string): number[] | undefined {
  if (expression.kind === 'symbol' && expression.name === variable) return [0, 1];
  const constant = scalar(expression);
  if (Number.isFinite(constant)) return [constant];
  if (expression.kind === 'negative') return polynomial(expression.value, variable)?.map((value) => -value);
  if (expression.kind !== 'binary') return;
  const left = polynomial(expression.left, variable);
  const right = polynomial(expression.right, variable);
  if (!left || !right) return;
  switch (expression.op) {
    case '+': case '-': {
      const sign = expression.op === '+' ? 1 : -1;
      return Array.from({ length: Math.max(left.length, right.length) }, (_, i) => (left[i] ?? 0) + sign * (right[i] ?? 0));
    }
    case '*': return multiplyPolynomials(left, right);
    case '/': return right.length === 1 && right[0] !== 0 ? left.map((value) => value / right[0]) : undefined;
    case '^': {
      const [exponent] = right;
      if (right.length !== 1 || !Number.isInteger(exponent) || exponent < 0 || exponent > maxPolynomialDegree) return;
      let result: number[] | undefined = [1];
      for (let i = 0; i < exponent && result; i++) result = multiplyPolynomials(result, left);
      return result;
    }
    default: return;
  }
}

function polynomialExpression(coefficients: number[], variable: string, integral = false): Expression {
  let result = number(0);
  for (let index = coefficients.length - 1; index >= 0; index--) {
    const coefficient = coefficients[index];
    if (!Number.isFinite(coefficient)) invalid();
    if (coefficient === 0) continue;
    const power = integral ? index + 1 : index;
    const divisor = integral ? power : 1;
    const magnitude = Math.abs(coefficient);
    const factor = binary('^', symbol(variable), number(power));
    const term = power === 0 ? number(magnitude) : magnitude % divisor === 0
      ? binary('*', number(magnitude / divisor), factor)
      : binary('/', binary('*', number(magnitude), factor), number(divisor));
    result = binary(coefficient < 0 ? '-' : '+', result, term);
  }
  return result;
}

function derivative(expression: Expression, variable: string): Expression {
  const coefficients = polynomial(expression, variable);
  if (coefficients) return polynomialExpression(coefficients.slice(1).map((value, i) => value * (i + 1)), variable);
  if (expression.kind === 'negative') return negate(derivative(expression.value, variable));
  if (expression.kind === 'binary') {
    const { left, right, op } = expression;
    const a = derivative(left, variable);
    if (op === '^') {
      const exponent = scalar(right);
      if (Number.isFinite(exponent)) {
        return binary('*', binary('*', number(exponent), binary('^', left, number(exponent - 1))), a);
      }
      const base = scalar(left);
      const b = derivative(right, variable);
      if (base > 0) return binary('*', binary('*', expression, call('ln', left)), b);
      return binary('*', expression, binary('+', binary('*', b, call('ln', left)), binary('*', right, binary('/', a, left))));
    }
    const b = derivative(right, variable);
    if (op === '+' || op === '-') return binary(op, a, b);
    if (op === '*') return binary('+', binary('*', a, right), binary('*', left, b));
    if (op === '/') return binary('/', binary('-', binary('*', a, right), binary('*', left, b)), binary('^', right, number(2)));
  }
  if (expression.kind === 'call' && expression.args.length === 1) {
    const [argument] = expression.args;
    const slope = derivative(argument, variable);
    switch (expression.name) {
      case 'sin': return binary('*', call('cos', argument), slope);
      case 'cos': return binary('*', negate(call('sin', argument)), slope);
      case 'tan': return binary('/', slope, binary('^', call('cos', argument), number(2)));
      case 'exp': return binary('*', expression, slope);
      case 'ln': return binary('/', slope, argument);
      case 'sqrt': return binary('/', slope, binary('*', number(2), expression));
    }
  }
  return invalid();
}

function linearSlope(expression: Expression, variable: string): number {
  const coefficients = polynomial(expression, variable);
  if (!coefficients || coefficients.slice(2).some((coefficient) => coefficient !== 0)) return NaN;
  return coefficients[1] ?? 0;
}

function antiderivative(expression: Expression, variable: string): Expression {
  const coefficients = polynomial(expression, variable);
  if (coefficients) return polynomialExpression(coefficients, variable, true);
  if (expression.kind === 'negative') return negate(antiderivative(expression.value, variable));
  if (expression.kind === 'binary') {
    const { left, right, op } = expression;
    if (op === '+' || op === '-') return binary(op, antiderivative(left, variable), antiderivative(right, variable));
    const a = scalar(left);
    const b = scalar(right);
    if (op === '*') {
      if (Number.isFinite(a)) return binary('*', left, antiderivative(right, variable));
      if (Number.isFinite(b)) return binary('*', right, antiderivative(left, variable));
    }
    if (op === '/') {
      if (Number.isFinite(b)) return binary('/', antiderivative(left, variable), right);
      const slope = linearSlope(right, variable);
      if (Number.isFinite(a) && Number.isFinite(slope) && slope !== 0) {
        return binary('*', number(a / slope), call('ln', call('abs', right)));
      }
    }
    if (op === '^' && Number.isFinite(b)) {
      const slope = linearSlope(left, variable);
      if (Number.isFinite(slope) && slope !== 0) {
        if (b === -1) return binary('/', call('ln', call('abs', left)), number(slope));
        return binary('/', binary('^', left, number(b + 1)), number(slope * (b + 1)));
      }
    }
  }
  if (expression.kind === 'call' && expression.args.length === 1) {
    const [argument] = expression.args;
    const slope = linearSlope(argument, variable);
    if (Number.isFinite(slope) && slope !== 0) {
      if (expression.name === 'sin') return binary('/', negate(call('cos', argument)), number(slope));
      if (expression.name === 'cos') return binary('/', call('sin', argument), number(slope));
      if (expression.name === 'exp') return binary('/', expression, number(slope));
    }
  }
  return invalid();
}

type FormattedResult = Pick<MathNoteResult, 'exactText' | 'exactLatex' | 'decimalText'>;

function formatRational({ numerator, denominator }: Rational): FormattedResult {
  if (denominator === 1n) {
    const text = String(numerator);
    return { exactText: text, exactLatex: text, decimalText: text };
  }
  return {
    exactText: `${numerator}/${denominator}`,
    exactLatex: `\\frac{${numerator}}{${denominator}}`,
    decimalText: formatDecimalApproximation(Number(numerator) / Number(denominator)),
  };
}

function exactPolynomialIntegral(coefficients: number[], lower: number, upper: number): FormattedResult | undefined {
  if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || !coefficients.every(Number.isSafeInteger)) return;
  let numerator = 0;
  let denominator = 1;
  for (const [index, coefficient] of coefficients.entries()) {
    if (coefficient === 0) continue;
    const power = index + 1;
    const start = lower ** power, end = upper ** power;
    const scaledNumerator = numerator * power;
    const term = coefficient * (end - start) * denominator;
    const sum = scaledNumerator + term;
    const divisor = denominator * power;
    if (![start, end, scaledNumerator, term, sum, divisor].every(Number.isSafeInteger)) return;
    let a = Math.abs(sum), b = divisor;
    while (b) [a, b] = [b, a % b];
    numerator = sum / a;
    denominator = divisor / a;
  }
  return formatRational({ numerator: BigInt(numerator), denominator: BigInt(denominator) });
}

const integralLimit = String.raw`(?:\{((?:[^{}]|\{[^{}]*\})+)\}|([+-]?(?:\d+(?:\.\d*)?|\.\d+)|[a-z]+))`;
const boundedIntegralPattern = new RegExp(
  String.raw`^(?:\\int|\u222b|int)\s*_\s*${integralLimit}\s*\^\s*${integralLimit}\s*(.+?)\s*d\s*([a-z])$`, 'is',
);

function boundedIntegral(expression: string): FormattedResult | undefined {
  const match = boundedIntegralPattern.exec(expression);
  if (!match) return;
  const [, lowerBraced, lowerToken, upperBraced, upperToken, bodySource, variable] = match;
  const lower = scalar(parse(lowerBraced ?? lowerToken));
  const upper = scalar(parse(upperBraced ?? upperToken));
  if (!Number.isFinite(lower) || !Number.isFinite(upper)) invalid();
  const body = parse(bodySource, variable);
  const coefficients = polynomial(body, variable);
  if (!coefficients || variable === 'e') invalid();
  const exact = exactPolynomialIntegral(coefficients, lower, upper);
  if (exact) return exact;
  const value = coefficients.reduce((sum, coefficient, index) => {
    const power = index + 1;
    return sum + coefficient * (upper ** power - lower ** power) / power;
  }, 0);
  if (!Number.isFinite(value)) invalid();
  return formatExpressionResult(number(value));
}

function format(expression: Expression, latex: boolean, minimum = 0): string {
  switch (expression.kind) {
    case 'number': {
      const text = String(Number(expression.value.toPrecision(12)));
      return latex ? text.replace(/e([+-]?\d+)$/, (_, power) => `\\times 10^{${Number(power)}}`) : text;
    }
    case 'symbol': return latex && expression.name === 'pi' ? '\\pi' : latex ? expression.name.replaceAll('_', '\\_') : expression.name;
    case 'negative': {
      const text = `-${format(expression.value, latex, 31)}`;
      return minimum > 30 ? `(${text})` : text;
    }
    case 'list': return `[${expression.items.map((item) => format(item, latex)).join(', ')}]`;
    case 'call': {
      const args = expression.args.map((item) => format(item, latex)).join(', ');
      if (latex && expression.name === 'sqrt') return `\\sqrt{${args}}`;
      if (latex && expression.name === 'abs') return `\\left|${args}\\right|`;
      const name = latex && /^[a-z]{2,}$/i.test(expression.name) ? `\\operatorname{${expression.name}}` : expression.name;
      return latex ? `${name}\\left(${args}\\right)` : `${name}(${args})`;
    }
    case 'binary': {
      const { op, left, right } = expression;
      const priority = precedence.get(op)!;
      if (latex && op === '/') return `\\frac{${format(left, true)}}{${format(right, true)}}`;
      const leftText = format(left, latex, priority + (op === '^' ? 1 : 0));
      const rightText = format(right, latex, latex && op === '^' ? 0 : priority + (op === '^' ? 0 : 1));
      let text: string;
      if (latex && op === '^') text = `${leftText}^{${rightText}}`;
      else if (op === '*') text = `${leftText}${latex ? ' \\cdot ' : '*'}${rightText}`;
      else if (op === '^' || op === '/') text = `${leftText}${op}${rightText}`;
      else text = `${leftText} ${latex && op === '%' ? '\\bmod' : op} ${rightText}`;
      return priority < minimum ? (latex ? `\\left(${text}\\right)` : `(${text})`) : text;
    }
  }
}

function formatExpressionResult(result: Expression): FormattedResult {
  const exactText = format(result, false);
  return { exactText, exactLatex: format(result, true), ...(result.kind === 'number' && { decimalText: exactText }) };
}

function symbolic(expression: Extract<Expression, { kind: 'call' }>): Expression {
  const [body, variable] = expression.args;
  if (expression.args.length !== 2 || variable.kind !== 'symbol' || ['pi', 'e'].includes(variable.name)) invalid();
  if (expression.name === 'diff') return derivative(body, variable.name);
  if (expression.name === 'integrate') return binary('+', antiderivative(body, variable.name), symbol('C'));
  if (body.kind !== 'binary' || body.op !== '=') invalid();
  const difference = binary('-', body.left, body.right);
  const coefficients = polynomial(difference, variable.name);
  const slope = linearSlope(difference, variable.name);
  if (!coefficients || !Number.isFinite(slope) || slope === 0) invalid();
  const solution = -coefficients[0] / slope;
  return Number.isFinite(solution) ? binary('=', variable, number(solution)) : invalid();
}

function isPlot(expression: Expression): expression is Extract<Expression, { kind: 'binary' }> {
  if (expression.kind !== 'binary' || expression.op !== '=') return false;
  const { left } = expression;
  return (left.kind === 'symbol' && left.name === 'y')
    || (left.kind === 'call' && left.name === 'f' && left.args.length === 1
      && left.args[0].kind === 'symbol' && left.args[0].name === 'x');
}

function splitTopLevelEqualities(source: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth--;
    else if (char === '=' && depth === 0
      && !/[<>!]/.test(source[index - 1] ?? '')
      && source[index + 1] !== '=') {
      segments.push(source.slice(start, index));
      start = index + 1;
    }
  }
  segments.push(source.slice(start));
  return segments;
}

function isPlainConstantOrNumber(segment: string): boolean {
  return /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(segment.trim());
}

function isSingleLhsIdentifier(segment: string): boolean {
  const normalized = normalizeLatex(segment).trim();
  return /^(?:[a-z](?:_\{?[a-z0-9]+\}?)?|\\(?:alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|omicron|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega)(?:_\{?[a-z0-9]+\}?)?|[α-ωΑ-Ω](?:_[a-z0-9]+)?|[a-z]\([a-z]\))$/i.test(normalized);
}

function selectEvaluationSegment(source: string): { expression: string; triggered: boolean } {
  const segments = splitTopLevelEqualities(source);
  const trailingEquals = segments.at(-1)?.trim() === '';
  const nonEmpty = segments.map((segment) => segment.trim()).filter(Boolean);
  if (nonEmpty.length <= 1) return { expression: nonEmpty[0] ?? '', triggered: trailingEquals };
  if (trailingEquals) return { expression: nonEmpty.at(-1)!, triggered: true };
  if (nonEmpty.length >= 3) {
    const last = nonEmpty.at(-1)!;
    const previous = nonEmpty.at(-2)!;
    const expression = isPlainConstantOrNumber(last)
      && !isPlainConstantOrNumber(previous) && !isSingleLhsIdentifier(previous) ? previous : last;
    return { expression, triggered: true };
  }

  const [left, right] = nonEmpty;
  if (!isSingleLhsIdentifier(left) || left.replaceAll(' ', '') === right.replaceAll(' ', '')) {
    return { expression: left, triggered: true };
  }
  try {
    return Number.isFinite(scalar(parse(normalizeLatex(right))))
      ? { expression: right, triggered: true }
      : { expression: left, triggered: false };
  } catch {
    return { expression: left, triggered: false };
  }
}

/** Evaluate a complete Math Note without running user input as JavaScript. */
export function evaluateMathNote(input: string, preferredFormat: MathResultFormat = 'exact'): MathNoteResult | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 512) return null;
  const value = stripMathDelimiters(trimmed.replaceAll('\uff1d', '='));
  const selection = selectEvaluationSegment(value.startsWith('=') ? value.slice(1) : value);
  const triggered = selection.triggered || value.startsWith('=');
  const expression = stripMathDelimiters(selection.expression);
  const normalized = normalizeLatex(expression).trim();
  try {
    const integral = boundedIntegral(normalized);
    if (integral) return buildMathNoteResult({ expression, ...integral, preferDecimalByDefault: false, preferredFormat });
    if (!value.includes('=')) return null;
    let result = parse(normalized);
    let plotPoints: MathNoteResult['plotPoints'];
    let original: Expression | undefined;
    try {
      original = parse(normalizeLatex(value.endsWith('=') ? value.slice(0, -1) : value));
    } catch {
      // The ignored left-hand side of an assignment may contain unsupported symbols.
    }
    if (original && isPlot(original)) {
      result = original;
      const { right } = result;
      plotPoints = Array.from({ length: 201 }, (_, i) => {
        const x = (i - 100) / 10;
        return { x, y: scalar(right, x) };
      }).filter(({ y }) => Number.isFinite(y));
      if (!plotPoints.length) return null;
    } else {
      if (!triggered) return null;
      if (result.kind === 'call' && ['solve', 'diff', 'integrate'].includes(result.name)) result = symbolic(result);
      else {
        const rational = evaluateRational(result);
        if (rational) return buildMathNoteResult({
          expression, ...formatRational(rational), preferDecimalByDefault: isIrreducibleSingleDivisionInput(expression), preferredFormat,
        });
        const numeric = scalar(result);
        if (!Number.isFinite(numeric)) return null;
        result = number(numeric);
      }
    }
    return buildMathNoteResult({ expression, ...formatExpressionResult(result), preferredFormat, plotPoints });
  } catch {
    return null;
  }
}
