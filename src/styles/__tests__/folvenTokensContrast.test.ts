import { describe, expect, it } from 'vitest';
import coreCss from '@folven/tokens/core.css?raw';
import appCss from '../tokens.css?raw';

const stylesheets = [coreCss, appCss];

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

function collectThemeColors(selector: string) {
  const colors = new Map<string, number>();
  for (const sheet of stylesheets) {
    const blocks = sheet.split(selector + ' {').slice(1);
    for (const tail of blocks) {
      const block = tail.split('}')[0] ?? '';
      for (const [, name, hex] of block.matchAll(/--fv-([\w-]+):\s*(#[\da-f]{6});/gi)) {
        colors.set(name, luminance(hex));
      }
    }
  }
  return colors;
}

for (const [theme, selector] of [['light', ':root'], ['dark', ':root.dark, [data-theme="dark"]']]) {
  describe(theme + ' neutral contrast', () => {
    const colors = collectThemeColors(selector);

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
