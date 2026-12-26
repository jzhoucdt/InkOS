import { describe, expect, it } from 'vitest';
import { buildEllipticalNibOutline } from '../ellipticalNibOutline';
import { V2_BRUSH_PROFILES } from '../profiles';

type Point = number[];

const fountain = V2_BRUSH_PROFILES.fountain;
const alignedProfile = { aspect: 0.6, nibAngleDeg: 0 };
const size = 4;

function orientation(a: Point, b: Point, c: Point): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  for (const axis of [0, 1]) {
    if (Math.max(a[axis], b[axis]) < Math.min(c[axis], d[axis]) ||
      Math.max(c[axis], d[axis]) < Math.min(a[axis], b[axis])) return false;
  }
  return orientation(a, b, c) * orientation(a, b, d) <= 0 &&
    orientation(c, d, a) * orientation(c, d, b) <= 0;
}

function expectSimplePolygon(outline: Point[]): void {
  expect(outline.length).toBeGreaterThanOrEqual(3);
  expect(outline.flat().every(Number.isFinite)).toBe(true);
  expect(new Set(outline.map((point) => point.join(','))).size).toBe(outline.length);
  let crossings = 0;
  for (let first = 0; first < outline.length; first++) {
    const firstEnd = (first + 1) % outline.length;
    for (let second = first + 2; second < outline.length; second++) {
      const secondEnd = (second + 1) % outline.length;
      if (first === secondEnd) continue;
      if (segmentsIntersect(outline[first], outline[firstEnd], outline[second], outline[secondEnd])) crossings++;
    }
  }
  expect(crossings).toBe(0);
}

function crossSection(outline: Point[], axis: 0 | 1, position: number): number {
  const across = 1 - axis;
  const intersections: number[] = [];
  for (let index = 0; index < outline.length; index++) {
    const start = outline[index];
    const end = outline[(index + 1) % outline.length];
    if ((start[axis] < position) === (end[axis] < position)) continue;
    const t = (position - start[axis]) / (end[axis] - start[axis]);
    intersections.push(start[across] + t * (end[across] - start[across]));
  }
  return Math.max(...intersections) - Math.min(...intersections);
}

describe('v2 elliptical nib', () => {
  it.each([
    ['fountain', 1.25, 1.38],
    ['gel', 1.05, 1.14],
  ] as const)('gives %s the calibrated vertical/horizontal thickness ratio', (kind, min, max) => {
    const profile = V2_BRUSH_PROFILES[kind];
    const horizontal = buildEllipticalNibOutline([{ x: 0, y: 0, radius: 2 }, { x: 40, y: 0, radius: 2 }], profile, size, 0);
    const vertical = buildEllipticalNibOutline([{ x: 0, y: 0, radius: 2 }, { x: 0, y: 40, radius: 2 }], profile, size, 0);
    const ratio = crossSection(vertical.outline, 1, 20) / crossSection(horizontal.outline, 0, 20);
    expect(horizontal.outlineMode).toBe('polyline');
    expect(ratio).toBeGreaterThanOrEqual(min);
    expect(ratio).toBeLessThanOrEqual(max);
  });

  it.each([150, 179.99, 180])('closes a %s-degree hairpin without crossings', (angle) => {
    const turn = angle * Math.PI / 180;
    const samples = [
      { x: 0, y: 0, radius: 2 },
      { x: 18, y: 0, radius: 2, isCornerPin: true },
      { x: 18 + Math.cos(turn) * 18, y: Math.sin(turn) * 18, radius: 2 },
    ];
    expectSimplePolygon(buildEllipticalNibOutline(samples, fountain, size, 0).outline);
  });

  it.each([0.2, 4, 12])('handles sudden pressure changes on %s px segments', (spacing) => {
    const samples = [0.05, 1, 0.05].map((pressure, index) => ({
      x: index * spacing,
      y: 0,
      radius: size / 2 * fountain.baseScale * (1 - fountain.thinning + pressure * fountain.thinning),
      isCornerPin: index === 1,
    }));
    const result = buildEllipticalNibOutline(samples, fountain, size, 0);
    expectSimplePolygon(result.outline);
    expect(Math.max(...result.outline.map(([x]) => x))).toBeGreaterThan(spacing * 2);
  });

  it('handles consecutive duplicates and a coincident two-sample dot', () => {
    const start = { x: 10, y: -3, radius: 2 };
    const duplicate = { ...start, radius: 1.5, isCornerPin: true };
    const middle = { x: 15, y: -1, radius: 2.5 };
    const end = { x: 20, y: 2, radius: 1 };
    const singles = buildEllipticalNibOutline([start], fountain, size, 0);
    const coincident = buildEllipticalNibOutline([start, duplicate], fountain, size, 0);
    expect(singles.outline).toHaveLength(16);
    expect(coincident).toEqual(singles);
    expectSimplePolygon(coincident.outline);
    expectSimplePolygon(buildEllipticalNibOutline([start, duplicate, middle, middle, end], fountain, size, 0).outline);
  });

  it('retains the concave exterior of a stroke that crosses itself', () => {
    const samples = [[0, 0], [20, 20], [40, 0], [22, -4], [22, 25]].map(([x, y]) => ({ x, y, radius: 1 }));
    const { outline } = buildEllipticalNibOutline(samples, alignedProfile, size, 0);
    expectSimplePolygon(outline);
    expect(crossSection(outline, 0, 10)).toBeLessThan(3);
  });

  it('closes both curved caps continuously with no gap from a two-sample contour', () => {
    const radius = 2;
    const endX = 12;
    const samples = [{ x: 0, y: 0, radius }, { x: endX, y: 0, radius }];
    const { outline } = buildEllipticalNibOutline(samples, alignedProfile, size, 0);
    expectSimplePolygon(outline);
    expect(Math.min(...outline.map(([x]) => x))).toBeCloseTo(-radius);
    expect(Math.max(...outline.map(([x]) => x))).toBeCloseTo(endX + radius);
    let segmentsOnCaps = 0;
    for (let index = 0; index < outline.length; index++) {
      const [x, y] = outline[index];
      const [nextX, nextY] = outline[(index + 1) % outline.length];
      if (Math.abs(nextX - x) > endX / 2) continue;
      segmentsOnCaps++;
      const transformedDistance = Math.hypot(nextX - x, (nextY - y) / alignedProfile.aspect);
      expect(transformedDistance).toBeLessThanOrEqual(2 * radius * Math.sin(Math.PI / 20) + 1e-10);
    }
    expect(segmentsOnCaps).toBeGreaterThanOrEqual(20);
  });

  it('puts a three-point apex cap on a narrow flick', () => {
    const { outline } = buildEllipticalNibOutline(
      [{ x: 0, y: 0, radius: 2 }, { x: 12, y: 0, radius: 0.45 }],
      alignedProfile,
      size,
      1,
    );
    expectSimplePolygon(outline);
    expect(outline.filter(([x]) => x >= 12)).toHaveLength(3);
    expect(outline).toContainEqual([12.45, 0]);
  });
});
