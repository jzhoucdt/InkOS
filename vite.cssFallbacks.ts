import postcss, { type AtRule, type Declaration, type Node, type Plugin, type Rule } from 'postcss';

// Older Chrome (<111), Safari (<16.2 / <17.5 / <15.4), and Firefox (<113 / <120) discard declarations
// that use color-mix(), light-dark(), `in <space>` gradient interpolation, or dvh/svh/lvh units.
// Each affected declaration gets a plain fallback BEFORE it; modern browsers still apply the original after it.
const space = String.raw`(?:oklab|oklch|srgb-linear|srgb|lab|lch|hsl|hwb|display-p3|xyz(?:-d50|-d65)?)(?:\s+(?:shorter|longer|increasing|decreasing)\s+hue)?`;
const interpolationStart = new RegExp(String.raw`\(\s*in\s+${space}\s*,\s*`, 'g');
const interpolationHint = new RegExp(String.raw`\s+in\s+${space}(?=\s*(?:,|$))`, 'g');
const dynamicVhPattern = /(\d(?:\.\d+)?|\.\d+)[dsl]vh\b/gi;

function matchEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return i;
  }
  return -1;
}

function split(text: string, comma: boolean): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (depth === 0 && (comma ? char === ',' : /\s/.test(char))) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function hex(color: string): number[] | undefined {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color);
  if (!match) return undefined;
  const digits = match[1]!.length === 3 ? [...match[1]!].map((char) => char + char).join('') : match[1]!;
  return [0, 2, 4].map((index) => parseInt(digits.slice(index, index + 2), 16));
}

function withAlpha(color: string, alpha: number): string {
  const rgb = hex(color);
  if (rgb) return `rgba(${rgb.join(', ')}, ${+alpha.toFixed(3)})`;
  return alpha >= 0.5 ? color : 'transparent';
}

function operand(text: string): { color: string; share: number | undefined } {
  const words = split(text, false);
  const index = words.findIndex((word) => /^[\d.]+%$/.test(word));
  return {
    color: words.filter((_word, position) => position !== index).join(' '),
    share: index === -1 ? undefined : parseFloat(words[index]!) / 100,
  };
}

function mixFallback(inner: string): string {
  const [, first = '', second = ''] = split(inner, true);
  const a = operand(first);
  const b = operand(second);
  const x = a.share ?? (b.share === undefined ? 0.5 : 1 - b.share);
  const y = b.share ?? 1 - x;
  const sum = x + y || 1;
  const wa = x / sum;
  const wb = y / sum;
  if (/^transparent$/i.test(b.color)) return withAlpha(a.color, wa);
  if (/^transparent$/i.test(a.color)) return withAlpha(b.color, wb);
  const ca = hex(a.color);
  const cb = hex(b.color);
  if (ca && cb) return `rgb(${ca.map((value, i) => Math.round(value * wa + cb[i]! * wb)).join(', ')})`;
  return wb > wa ? b.color : a.color;
}

function replaceMixes(value: string): string {
  let next = value;
  for (let at = next.indexOf('color-mix('); at !== -1; at = next.indexOf('color-mix(')) {
    const open = at + 'color-mix'.length;
    const end = matchEnd(next, open);
    if (end === -1) break;
    next = next.slice(0, at) + mixFallback(replaceMixes(next.slice(open + 1, end))) + next.slice(end + 1);
  }
  return next;
}

function replaceLightDark(value: string): string {
  let next = value;
  for (let at = next.indexOf('light-dark('); at !== -1; at = next.indexOf('light-dark(')) {
    const open = at + 'light-dark'.length;
    const end = matchEnd(next, open);
    if (end === -1) break;
    const inner = replaceLightDark(next.slice(open + 1, end));
    const [light = ''] = split(inner, true);
    next = next.slice(0, at) + light + next.slice(end + 1);
  }
  return next;
}

const hasDynamicVh = (value: string) => /(\d(?:\.\d+)?|\.\d+)[dsl]vh\b/i.test(value);

const needsFallback = (value: string) =>
  value.includes('color-mix(')
  || value.includes('light-dark(')
  || value.search(interpolationStart) >= 0
  || value.search(interpolationHint) >= 0
  || hasDynamicVh(value);

const legacyValue = (value: string) =>
  replaceMixes(replaceLightDark(value))
    .replace(interpolationStart, '(')
    .replace(interpolationHint, '')
    .replace(dynamicVhPattern, '$1vh');

/** A feature-guarded @supports block only applies where the feature exists, so it needs no fallback. */
function underSupports(node: Node): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'atrule' && (parent as AtRule).name === 'supports' && needsFallback((parent as AtRule).params)) return true;
  }
  return false;
}

function skipRule(rule: Node): boolean {
  for (let parent = rule.parent; parent; parent = parent.parent) {
    if (parent.type !== 'atrule') continue;
    const at = parent as AtRule;
    if (/keyframes$/i.test(at.name) || (at.name === 'supports' && /^not\b/i.test(at.params))) return true;
  }
  return false;
}

function transformFunction(prop: string, value: string): string | undefined {
  const words = split(value, false);
  if (words.length === 0 || words.length > 3 || words.some((word) => /^(none|initial|inherit|unset)$/i.test(word))) return undefined;
  if (prop === 'rotate') return words.length === 1 ? `rotate(${words[0]})` : undefined;
  const args = words.join(', ');
  if (prop === 'scale') return words.length === 3 ? `scale3d(${args})` : `scale(${args})`;
  return words.length === 3 ? `translate3d(${args})` : `translate(${args})`;
}

export function legacyCssFallbacks(): Plugin {
  return {
    postcssPlugin: 'folven-canvas-legacy-css-fallbacks',
    Once(root) {
      root.walkDecls((decl) => {
        if (!needsFallback(decl.value) || underSupports(decl)) return;
        if (decl.prop.startsWith('--')) {
          // A repeated custom property would simply override the original, so gate the plain value on
          // feature support instead (e.g. Tailwind's --tw-gradient-position: ... in oklab).
          const owner = decl.parent;
          if (!owner || owner.type !== 'rule') return;
          const plain = legacyValue(decl.value);
          if (plain === decl.value) return;
          let supportsParam: string | undefined;
          if (decl.value.search(interpolationHint) >= 0) {
            supportsParam = 'not (background-image: linear-gradient(in oklab, red, blue))';
          } else if (decl.value.includes('light-dark(')) {
            supportsParam = 'not (color: light-dark(red, blue))';
          } else if (decl.value.includes('color-mix(')) {
            supportsParam = 'not (color: color-mix(in srgb, red, blue))';
          } else if (hasDynamicVh(decl.value)) {
            supportsParam = 'not (height: 100dvh)';
          }
          if (!supportsParam) return;
          const fallback = postcss.rule({ selector: (owner as Rule).selector });
          fallback.append({ prop: decl.prop, value: plain });
          const guard = postcss.atRule({ name: 'supports', params: supportsParam });
          guard.append(fallback);
          owner.after(guard);
          return;
        }
        const siblings = decl.parent?.nodes ?? [];
        const covered = siblings.slice(0, siblings.indexOf(decl))
          .some((node) => node.type === 'decl' && node.prop === decl.prop && !needsFallback(node.value));
        if (covered) return;
        const value = legacyValue(decl.value);
        if (value !== decl.value) decl.before(decl.clone({ value }));
      });

      // Chrome < 104 ignores translate/rotate/scale; mirror them as `transform` only where they are unsupported.
      root.walkRules((rule) => {
        if (skipRule(rule)) return;
        const functions = (['translate', 'rotate', 'scale'] as const).flatMap((prop) => {
          const decl = rule.nodes.filter((node): node is Declaration => node.type === 'decl' && node.prop === prop).pop();
          const fn = decl && transformFunction(prop, decl.value);
          return fn ? [fn] : [];
        });
        if (functions.length === 0) return;
        const fallback = postcss.rule({ selector: rule.selector });
        fallback.append({ prop: 'transform', value: functions.join(' ') });
        const guard = postcss.atRule({ name: 'supports', params: 'not (translate: 0)' });
        guard.append(fallback);
        rule.after(guard);
      });
    },
  };
}
legacyCssFallbacks.postcss = true;
