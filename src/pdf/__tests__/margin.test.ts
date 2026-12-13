import { describe, expect, it } from 'vitest';
import { effectiveMarginPx, MAX_PDF_MARGIN_PX } from '../margin';

describe('effectiveMarginPx', () => {
  it('inherits the current default when there is no document override', () => {
    expect(effectiveMarginPx(undefined, 120)).toBe(120);
    expect(effectiveMarginPx({}, 220)).toBe(220);
  });

  it('uses an explicit document value, including zero', () => {
    expect(effectiveMarginPx({ marginPx: 145.5 }, 120)).toBe(145.5);
    expect(effectiveMarginPx({ marginPx: 0 }, 220)).toBe(0);
  });

  it('clamps document values and inherited defaults', () => {
    expect(effectiveMarginPx({ marginPx: -5 }, 120)).toBe(0);
    expect(effectiveMarginPx({ marginPx: 500 }, 120)).toBe(MAX_PDF_MARGIN_PX);
    expect(effectiveMarginPx({}, -5)).toBe(0);
    expect(effectiveMarginPx(undefined, 500)).toBe(MAX_PDF_MARGIN_PX);
  });
});
