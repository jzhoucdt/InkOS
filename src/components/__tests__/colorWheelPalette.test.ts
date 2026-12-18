import { describe, expect, it } from 'vitest';
import { CURRENT_SETTINGS_VERSION, migrateStoredPreferences, pushRecentColor } from '../../store/useInkStore';
import {
  CURATED_INK_GROUPS, DEFAULT_QUICK_INKS, contrastTextColor, hexToHsl, hslToHex, normalizeHex,
  PRISM_ANGLE_MIN, PRISM_ANGLE_MAX, PRISM_STOPS, buildInkLensGradient, prismAngleForColor, prismColorAtAngle,
  resolveQuickInks, visibleInkOnDark,
} from '../colorWheelPalette';
import paletteSource from '../colorWheelPalette.ts?raw';
import pickerSource from '../OpticalColorPopover.tsx?raw';
import pickerStyles from '../opticalColorPopover.css?raw';

describe('orbital inks', () => {
  it('uses the same continuous sRGB gradient for the prism and its inverse', () => {
    expect(PRISM_ANGLE_MIN).toBe(5);
    expect(PRISM_ANGLE_MAX).toBe(85);
    expect(PRISM_STOPS).toHaveLength(8);
    for (const { angle, hex } of PRISM_STOPS) {
      expect(prismColorAtAngle(angle)).toBe(hex);
      expect(prismAngleForColor(hex)).toBeCloseTo(angle);
    }
    expect(prismColorAtAngle(-100)).toBe('#885780');
    expect(prismColorAtAngle(100)).toBe('#535990');
    expect(prismColorAtAngle(10.5)).toBe('#A56886');
    expect(prismAngleForColor('#2563eb')).toBe(73.5);
    for (let angle = PRISM_ANGLE_MIN; angle <= PRISM_ANGLE_MAX; angle += .25) {
      expect(Math.abs(prismAngleForColor(prismColorAtAngle(angle)) - angle)).toBeLessThan(.2);
    }
  });

  it('returns three distinct normalized quick inks from the newest valid entries', () => {
    expect(DEFAULT_QUICK_INKS).toEqual(['#1E2430', '#B83B3B', '#2563EB']);
    expect(resolveQuickInks([])).toEqual(DEFAULT_QUICK_INKS);
    expect(resolveQuickInks(['bad value', '#abc', 'AABBCC', '#1e2430'])).toEqual(['#AABBCC', '#1E2430', '#B83B3B']);
    expect(resolveQuickInks(['#123', '#456', '#789', '#abc'])).toEqual(['#112233', '#445566', '#778899']);
  });

  it('preserves four curated groups of six named inks', () => {
    expect(CURATED_INK_GROUPS.map((group) => group.inks.length)).toEqual([6, 6, 6, 6]);
    const inks = CURATED_INK_GROUPS.flatMap((group) => group.inks);
    expect(new Set(inks.map((item) => item.code)).size).toBe(24);
    expect(inks.every((item) => item.name && normalizeHex(item.hex) === item.hex)).toBe(true);
  });

  it('uses a neutral ramp for missing and achromatic inks, with a configurable count', () => {
    for (const hex of ['#fff', '#000', '#808080', 'invalid']) {
      const ramp = buildInkLensGradient(hex, 6);
      expect(ramp).toHaveLength(6);
      expect(new Set(ramp).size).toBe(6);
      expect(ramp.every((tone) => hexToHsl(tone).s === 0)).toBe(true);
      expect(prismAngleForColor(hex)).toBe(73.5);
    }
    expect(buildInkLensGradient('#2563eb', 5)).toHaveLength(5);
    expect(buildInkLensGradient('#abc', 1)).toEqual(['#AABBCC']);
    expect(buildInkLensGradient('#abc', 0)).toEqual([]);
  });

  it('anchors eight ink lenses to the selected ink in descending lightness', () => {
    expect(buildInkLensGradient('#2563eb')).toEqual([
      '#DBEAFE', '#ACCFFB', '#74A9F6', '#2563EB', '#2053BD', '#244892', '#213E78', '#1E3A5F',
    ]);
    for (const hex of ['#A81E50', '#2563EB', '#234', '#808080']) {
      const ramp = buildInkLensGradient(hex);
      expect(ramp[3]).toBe(normalizeHex(hex));
      expect(new Set(ramp).size).toBe(8);
      const levels = ramp.map((color) => hexToHsl(color).l);
      expect(levels).toEqual([...levels].sort((first, second) => second - first));
    }
  });
});

describe('ink colors', () => {
  it('never ships third-party marker branding in the palette or the color picker', () => {
    for (const source of [paletteSource, pickerSource, pickerStyles]) {
      expect(source.length).toBeGreaterThan(0);
      expect(source).not.toMatch(/co\x70ic/i);
    }
  });

  it('normalizes hex, round-trips HSL, and chooses contrasting labels', () => {
    expect(normalizeHex('#abc')).toBe('#AABBCC');
    expect(normalizeHex('3758ca')).toBe('#3758CA');
    expect(normalizeHex('nope')).toBeNull();
    const { h, s, l } = hexToHsl('#3758CA');
    expect(hslToHex(h, s, l)).toBe('#3758CA');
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
