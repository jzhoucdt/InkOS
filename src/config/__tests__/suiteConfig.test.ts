// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ACCENT_PROPERTIES, accentTokens } from '../suiteConfig';

describe('accentTokens RGB blending', () => {
  it('returns standard rgb()/rgba() tokens without color-mix() in light mode', () => {
    const tokens = accentTokens('light', '#2563EB');
    expect(tokens).not.toBeNull();
    expect(Object.keys(tokens!)).toEqual([...ACCENT_PROPERTIES]);
    expect(tokens!['--accent']).toBe('#2563EB');
    // 86% of (37, 99, 235) blended with 14% black (0, 0, 0)
    expect(tokens!['--accent-hover']).toBe('rgb(32, 85, 202)');
    expect(tokens!['--accent-soft']).toBe('rgba(37, 99, 235, 0.1)');
    expect(tokens!['--accent-ring']).toBe('rgba(37, 99, 235, 0.28)');
    for (const value of Object.values(tokens!)) {
      expect(value).not.toContain('color-mix(');
    }
  });

  it('returns standard rgb()/rgba() tokens without color-mix() in dark mode', () => {
    const tokens = accentTokens('dark', '#2563EB');
    expect(tokens).not.toBeNull();
    expect(tokens!['--accent']).toBe('#2563EB');
    // 86% of (37, 99, 235) blended with 14% white (255, 255, 255)
    expect(tokens!['--accent-hover']).toBe('rgb(68, 121, 238)');
    expect(tokens!['--accent-soft']).toBe('rgba(37, 99, 235, 0.14)');
    expect(tokens!['--accent-ring']).toBe('rgba(37, 99, 235, 0.34)');
    for (const value of Object.values(tokens!)) {
      expect(value).not.toContain('color-mix(');
    }
  });

  it('returns null for default, legacy, or invalid accent colors', () => {
    expect(accentTokens('light', '#0A0A0A')).toBeNull();
    expect(accentTokens('dark', '#ECEDEF')).toBeNull();
    expect(accentTokens('light', '#007AFF')).toBeNull();
    expect(accentTokens('light', 'not-a-color')).toBeNull();
    expect(accentTokens('dark', '#123')).toBeNull();
  });
});
