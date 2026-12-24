import { describe, expect, it } from 'vitest';
import css from '../folven-tokens.css?raw';

const backgrounds = ['bg-canvas', 'bg-raised', 'bg-subtle', 'bg-muted', 'canvas-stage'];
const text = ['ink-primary', 'ink-secondary', 'ink-tertiary', 'ink-muted'];
const borders = ['border-control', 'border-strong'];

function luminance(hex: string) {
  const [red, green, blue] = [1, 3, 5].map((offset) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

for (const [theme, selector] of [['light', ':root'], ['dark', ':root.dark, [data-theme="dark"]']]) {
  describe(theme + ' neutral contrast', () => {
    const block = css.split(selector + ' {')[1]?.split('}')[0] ?? '';
    const colors = new Map([...block.matchAll(/--fv-([\w-]+):\s*(#[\da-f]{6});/gi)]
      .map(([, name, hex]) => [name, luminance(hex)] as const));

    it.each(backgrounds)('meets WCAG AA on --fv-%s', (background) => {
      const surface = colors.get(background)!;
      for (const token of [...text, ...borders]) {
        const foreground = colors.get(token)!;
        const ratio = (Math.max(surface, foreground) + 0.05) / (Math.min(surface, foreground) + 0.05);
        expect(ratio, '--fv-' + token + ' on --fv-' + background).toBeGreaterThanOrEqual(text.includes(token) ? 4.5 : 3);
      }
    });
  });
}
