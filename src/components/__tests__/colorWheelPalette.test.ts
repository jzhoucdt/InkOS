import { describe, expect, it } from 'vitest';
import { CURRENT_SETTINGS_VERSION, migrateStoredPreferences, pushRecentColor } from '../../store/useInkStore';
import {
  COLOR_COLUMNS, COLOR_FAMILIES, CURATED_INK_GROUPS, GRAYSCALE_SWATCHES, contrastTextColor, findScientificCode, hexToHsl, hslToHex, normalizeHex,
  visibleInkOnDark,
} from '../colorWheelPalette';
import paletteSource from '../colorWheelPalette.ts?raw';
import pickerSource from '../RadialColorWheel.tsx?raw';
import pickerStyles from '../radialColorWheel.css?raw';

describe('color wheel palette', () => {
  it('ships 26 grays, 12 families × 5 tiers, and 4 curated groups of 6 with unique codes', () => {
    expect(GRAYSCALE_SWATCHES).toHaveLength(26);
    expect(COLOR_FAMILIES).toHaveLength(12);
    expect(COLOR_FAMILIES.every((family) => family.tones.length === 5)).toBe(true);
    expect(CURATED_INK_GROUPS.map((group) => group.inks.length)).toEqual([6, 6, 6, 6]);
    const codes = [...GRAYSCALE_SWATCHES, ...COLOR_FAMILIES.flatMap((f) => f.tones), ...CURATED_INK_GROUPS.flatMap((g) => g.inks)]
      .map((swatch) => swatch.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('ships 36 stepped fan columns with staggered 3–7 chip depths, unique codes, and valid hex', () => {
    expect(COLOR_COLUMNS).toHaveLength(36);
    const depths = COLOR_COLUMNS.map((column) => column.tones.length);
    expect(Math.min(...depths)).toBeGreaterThanOrEqual(3);
    expect(Math.max(...depths)).toBeLessThanOrEqual(7);
    expect(Math.min(...depths)).toBeLessThan(Math.max(...depths));
    const tones = COLOR_COLUMNS.flatMap((column) => column.tones);
    expect(tones.every((tone) => /^#[0-9A-F]{6}$/.test(tone.hex))).toBe(true);
    const codes = [...GRAYSCALE_SWATCHES, ...tones].map((swatch) => swatch.code);
    expect(new Set(codes).size).toBe(codes.length);
    // Inner chip is the deepest tone, stepping out to the palest tint.
    for (const column of COLOR_COLUMNS) {
      const lightness = column.tones.map((tone) => hexToHsl(tone.hex).l);
      expect(lightness[0]).toBeLessThan(lightness[lightness.length - 1]);
    }
  });

  it('never ships third-party marker branding in the palette or the color picker', () => {
    for (const source of [paletteSource, pickerSource, pickerStyles]) {
      expect(source.length).toBeGreaterThan(0);
      expect(source).not.toMatch(/co\x70ic/i);
    }
  });

  it('normalizes hex, round-trips HSL, and looks up scientific codes', () => {
    expect(normalizeHex('#abc')).toBe('#AABBCC');
    expect(normalizeHex('3758ca')).toBe('#3758CA');
    expect(normalizeHex('nope')).toBeNull();
    const { h, s, l } = hexToHsl('#3758CA');
    expect(hslToHex(h, s, l)).toBe('#3758CA');
    expect(findScientificCode('#3050aa')).toMatchObject({ code: 'B1', family: '钴蓝' });
    expect(contrastTextColor('#111214')).toBe('#FFFFFF');
    expect(contrastTextColor('#FBD8D4')).not.toBe('#FFFFFF');
  });
});

describe('recent colors and v5 settings', () => {
  it('puts the newest color first, deduplicates case-insensitively, and caps at six', () => {
    const list = ['#111111', '#222222', '#333333', '#444444', '#555555', '#666666'];
    expect(pushRecentColor(list, '#444444'.toLowerCase())).toEqual(['#444444', '#111111', '#222222', '#333333', '#555555', '#666666']);
    expect(pushRecentColor(list, '#abc')).toEqual(['#AABBCC', ...list.slice(0, 5)]);
    expect(pushRecentColor(list, 'not-a-color')).toEqual(list);
  });

  it('migrates older settings to the wheel and keeps an explicit v5 capsule choice', () => {
    expect(migrateStoredPreferences({ settingsVersion: 4, penBoxStyle: 'capsule' })).toMatchObject({
      settingsVersion: CURRENT_SETTINGS_VERSION, penBoxStyle: 'wheel', recentColors: expect.any(Array),
    });
    expect(migrateStoredPreferences({ settingsVersion: 5, penBoxStyle: 'capsule' })).toMatchObject({ penBoxStyle: 'capsule' });
  });

  it('lifts only very dark inks to a same-hue display tone for dark surfaces', () => {
    expect(visibleInkOnDark('#202124')).toBe('#DEE0E6');
    expect(visibleInkOnDark('#172554')).toBe('#7A96F5');
    expect(visibleInkOnDark('#3f3f46')).toBe('#B5B5C5');
    expect(Math.abs(hexToHsl(visibleInkOnDark('#172554')).h - hexToHsl('#172554').h)).toBeLessThan(2);
    for (const ink of ['#facc15', '#DC2626', '#059669', '#1D4ED8', '#3758CA', 'not-a-color']) expect(visibleInkOnDark(ink)).toBe(ink);
  });
});
