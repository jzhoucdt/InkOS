// @vitest-environment node
import cascadeLayers from '@csstools/postcss-cascade-layers';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import { legacyCssFallbacks } from '../../../vite.cssFallbacks';

async function transform(css: string): Promise<string> {
  const result = await postcss([cascadeLayers(), legacyCssFallbacks()]).process(css, { from: undefined });
  return result.css;
}

describe('legacyCssFallbacks PostCSS pipeline', () => {
  it('unwraps @layer blocks completely', async () => {
    const output = await transform(`
      @layer base { body { margin: 0; } }
      @layer components { .card { padding: 12px; } }
    `);
    expect(output).not.toContain('@layer');
    expect(output).toContain('margin: 0');
    expect(output).toContain('padding: 12px');
  });

  it('prepends rgb()/rgba() fallbacks before color-mix() declarations while preserving modern declarations', async () => {
    const output = await transform(`
      .a { color: color-mix(in srgb, #2563eb 50%, #ffffff); }
      .b { background: color-mix(in srgb, #2563eb 20%, transparent); }
      .c { border-color: color-mix(in srgb, var(--accent) 40%, var(--border)); }
    `);
    expect(output).toContain('color: rgb(146, 177, 245); color: color-mix(in srgb, #2563eb 50%, #ffffff)');
    expect(output).toContain('background: rgba(37, 99, 235, 0.2); background: color-mix(in srgb, #2563eb 20%, transparent)');
    expect(output).toContain('border-color: var(--border); border-color: color-mix(in srgb, var(--accent) 40%, var(--border))');
  });

  it('prepends light fallback before light-dark() declarations and guards custom properties', async () => {
    const output = await transform(`
      .dialog { background: light-dark(#ffffff, #161719); }
      .vars { --surface: light-dark(#fafafa, #121212); }
    `);
    expect(output).toContain('background: #ffffff; background: light-dark(#ffffff, #161719)');
    expect(output).toContain('@supports not (color: light-dark(red, blue))');
    expect(output).toContain('--surface: #fafafa');
  });

  it('strips in oklab gradient interpolation in preceding fallbacks and guards custom properties', async () => {
    const output = await transform(`
      .grad { background-image: linear-gradient(in oklab, #fff, #000); }
      .tw { --tw-gradient-position: to right in oklab; }
    `);
    expect(output).toContain('background-image: linear-gradient(#fff, #000); background-image: linear-gradient(in oklab, #fff, #000)');
    expect(output).toContain('@supports not (background-image: linear-gradient(in oklab, red, blue))');
    expect(output).toContain('--tw-gradient-position: to right');
  });

  it('mirrors individual translate/rotate/scale properties under @supports not (translate: 0)', async () => {
    const output = await transform(`
      .moved { translate: 10px 20px; scale: 1.1; rotate: 45deg; }
    `);
    expect(output).toContain('@supports not (translate: 0)');
    expect(output).toContain('transform: translate(10px, 20px) rotate(45deg) scale(1.1)');
  });

  it('prepends vh fallbacks before dvh/svh/lvh declarations and skips already-covered ones', async () => {
    const output = await transform(`
      .shell { height: 100dvh; }
      .panel { max-height: min(440px, calc(100svh - 32px)); }
      .large { min-height: 50.5lvh; }
      .covered { height: 100vh; height: 100dvh; }
    `);
    expect(output).toContain('height: 100vh; height: 100dvh');
    expect(output).toContain('max-height: min(440px, calc(100vh - 32px)); max-height: min(440px, calc(100svh - 32px))');
    expect(output).toContain('min-height: 50.5vh; min-height: 50.5lvh');
    expect(output.match(/height: 100vh/g)).toHaveLength(2);
  });
});
