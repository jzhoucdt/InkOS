import { describe, expect, it } from 'vitest';
import folvenTokensCss from '../folven-tokens.css?raw';
import indexCss from '../../index.css?raw';
import glassOpticsCss from '../../ui/glass/glassOptics.css?raw';
import cloudAuthModalCss from '../../components/cloudAuthModal.css?raw';
import timeMachineCss from '../../components/timeMachine.css?raw';
import exportModalCss from '../../components/exportModal.css?raw';
import { ACCENT_PROPERTIES, accentTokens } from '../../config/suiteConfig';
// @ts-expect-error ESM script without .d.ts
import { checkFocusRingsInText, scanDirectory } from '../../../scripts/check-focus-rings.mjs';

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractBlock(css: string, selectorStart: string): string {
  const idx = css.indexOf(selectorStart);
  if (idx === -1) return '';
  const open = css.indexOf('{', idx);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

function extractToken(block: string, tokenName: string): string | null {
  const match = new RegExp(`${tokenName}\\s*:\\s*([^;]+);`).exec(block);
  return match ? match[1].trim() : null;
}

describe('Two-color focus ring system (WCAG 2.2 SC 2.4.7 / 1.4.11 / C40)', () => {
  it('defines light and dark two-color focus tokens achieving >= 3.0:1 contrast on all backdrops', () => {
    const lightBlock = extractBlock(folvenTokensCss, ':root {');
    const darkBlock = extractBlock(folvenTokensCss, ':root.dark, [data-theme="dark"] {');

    const lightOuter = extractToken(lightBlock, '--fv-focus-outer');
    const lightInner = extractToken(lightBlock, '--fv-focus-inner');
    const lightRing = extractToken(lightBlock, '--fv-focus-ring');
    const darkOuter = extractToken(darkBlock, '--fv-focus-outer');
    const darkInner = extractToken(darkBlock, '--fv-focus-inner');
    const darkRing = extractToken(darkBlock, '--fv-focus-ring');

    expect(lightOuter).toMatch(/^#[0-9a-f]{6}$/i);
    expect(lightInner).toMatch(/^#[0-9a-f]{6}$/i);
    expect(lightRing).toMatch(/^#[0-9a-f]{6}$/i);
    expect(darkOuter).toMatch(/^#[0-9a-f]{6}$/i);
    expect(darkInner).toMatch(/^#[0-9a-f]{6}$/i);
    expect(darkRing).toMatch(/^#[0-9a-f]{6}$/i);

    // Outer vs inner must contrast >= 3:1 (WCAG 2.2 C40)
    expect(contrastRatio(lightOuter!, lightInner!)).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(darkOuter!, darkInner!)).toBeGreaterThanOrEqual(3.0);

    // Light-mode focus ring vs light surfaces
    expect(contrastRatio(lightOuter!, '#FFFFFF')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(lightOuter!, '#F4F4F5')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(lightRing!, '#FFFFFF')).toBeGreaterThanOrEqual(3.0);

    // Dark-mode focus ring vs dark surfaces
    expect(contrastRatio(darkOuter!, '#0F1012')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(darkOuter!, '#1D1E22')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(darkRing!, '#0F1012')).toBeGreaterThanOrEqual(3.0);

    // Arbitrary backdrops (including worst-case mid-grey #767676): at least one ring >= 3:1
    for (const bg of ['#FFFFFF', '#F4F4F5', '#0F1012', '#1D1E22', '#767676']) {
      expect(
        Math.max(contrastRatio(lightOuter!, bg), contrastRatio(lightInner!, bg)),
      ).toBeGreaterThanOrEqual(3.0);
      expect(
        Math.max(contrastRatio(darkOuter!, bg), contrastRatio(darkInner!, bg)),
      ).toBeGreaterThanOrEqual(3.0);
    }
  });

  it('does not override --accent-ring with low-alpha colors in suiteConfig or modal stylesheets', () => {
    expect(ACCENT_PROPERTIES).not.toContain('--accent-ring');
    const customLight = accentTokens('light', '#2266AA');
    const customDark = accentTokens('dark', '#2266AA');
    expect(customLight).not.toBeNull();
    expect(customDark).not.toBeNull();
    expect('--accent-ring' in (customLight ?? {})).toBe(false);
    expect('--accent-ring' in (customDark ?? {})).toBe(false);

    expect(cloudAuthModalCss).not.toMatch(/--accent-ring\s*:/);
    expect(timeMachineCss).not.toMatch(/--accent-ring\s*:/);
    expect(exportModalCss).not.toMatch(/--accent-ring\s*:/);
  });

  it('removes html.is-kbd-nav gating and adds LiquidSlider :has() + forced-colors rules', () => {
    expect(indexCss).not.toContain('is-kbd-nav');
    expect(glassOpticsCss).not.toContain('is-kbd-nav');
    expect(exportModalCss).not.toContain('is-kbd-nav');

    expect(glassOpticsCss).toContain('.lg-glass-slider:has(> input[type="range"]:focus-visible)');
    expect(glassOpticsCss).toContain('@supports selector(:has(*))');
    expect(glassOpticsCss).toContain('@media (forced-colors: active)');
    expect(glassOpticsCss).toContain('outline: 2px solid Highlight;');
  });

  it('static focus-ring CI guard passes on src/ and rejects bare outline removals', () => {
    const srcDir = decodeURIComponent(new URL('../..', import.meta.url).pathname);
    const repoRoot = decodeURIComponent(new URL('../../..', import.meta.url).pathname);
    expect(scanDirectory(srcDir, repoRoot)).toEqual([]);

    const bareTw = checkFocusRingsInText(
      '<button className="px-2 focus:outline-none">Save</button>',
      'fixture.tsx',
    );
    expect(bareTw).toHaveLength(1);

    const bareCss = checkFocusRingsInText(
      '.btn:focus { outline: none; }',
      'fixture.css',
    );
    expect(bareCss).toHaveLength(1);

    const allowedWithComment = checkFocusRingsInText(
      '/* focus-guard-allow: custom stroke focus indicator */\n.rail:focus-visible { outline: none; stroke: currentColor; }',
      'fixture.css',
    );
    expect(allowedWithComment).toHaveLength(0);

    const allowedWithFocusVisible = checkFocusRingsInText(
      '<button className="focus:outline-none focus-visible:outline-2">Save</button>',
      'fixture.tsx',
    );
    expect(allowedWithFocusVisible).toHaveLength(0);

    const fractionalOutline = checkFocusRingsInText(
      '.card { outline: 0.5px solid var(--lg-outer-border); }',
      'fixture.css',
    );
    expect(fractionalOutline).toHaveLength(0);
  });
});
