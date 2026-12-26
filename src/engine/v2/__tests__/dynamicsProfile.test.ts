import { describe, expect, it } from "vitest";
import type { BrushPreset, StrokePoint } from "../../../types/ink";
import { buildDynamicsProfile } from "../dynamicsProfile";
import { buildEllipticalNibOutline } from "../ellipticalNibOutline";
import { V2_BRUSH_PROFILES } from "../profiles";

const fountain: BrushPreset = {
	id: "fountain",
	name: "Fountain",
	kind: "fountain",
	color: "#000",
	size: 4.5,
	opacity: 1,
	smoothing: 0.28,
};

const sample = (
	x: number,
	timestamp: number,
	pressure = 0.65,
): StrokePoint => ({
	x,
	y: 0,
	pressure,
	tiltX: 0,
	tiltY: 0,
	timestamp,
});

function strokeAtSpeed(
	length: number,
	speed: number,
	spacing: number,
): StrokePoint[] {
	const steps = Math.ceil(length / spacing);
	return Array.from({ length: steps + 1 }, (_, index) => {
		const x = (length * index) / steps;
		return sample(x, x / speed);
	});
}

function build(points: readonly StrokePoint[], brush = fountain) {
	const profile =
		brush.kind === "gel" ? V2_BRUSH_PROFILES.gel : V2_BRUSH_PROFILES.fountain;
	const dynamics = buildDynamicsProfile(points, brush, profile, 1, {
		pointerType: "pen",
	});
	const outline = buildEllipticalNibOutline(
		dynamics.samples,
		profile,
		brush.size,
		dynamics.flickStrength,
	).outline;
	return { ...dynamics, outline };
}

/** Vertical section of a closed outline through a horizontal stroke. */
function widthAt(outline: number[][], x: number): number {
	const intersections: number[] = [];
	for (let index = 0; index < outline.length; index++) {
		const [x0, y0] = outline[index];
		const [x1, y1] = outline[(index + 1) % outline.length];
		if ((x0 <= x && x < x1) || (x1 <= x && x < x0)) {
			intersections.push(y0 + ((y1 - y0) * (x - x0)) / (x1 - x0));
		}
	}
	expect(intersections).toHaveLength(2);
	return Math.max(...intersections) - Math.min(...intersections);
}

describe("v2 width dynamics", () => {
	it.each(["fountain", "gel"] as const)(
		"keeps slow starts and stops full with a %s nib",
		(kind) => {
			const { outline, flickStrength, taperLength } = build(
				strokeAtSpeed(40, 0.1, 0.5),
				{ ...fountain, kind },
			);
			const bodyWidth = widthAt(outline, 20);
			expect(widthAt(outline, 1)).toBeGreaterThanOrEqual(0.75 * bodyWidth);
			expect(widthAt(outline, 39)).toBeGreaterThanOrEqual(0.75 * bodyWidth);
			expect(flickStrength).toBe(0);
			expect(taperLength).toBe(0);
		},
	);

	it.each(["fountain", "gel"] as const)(
		"tapers a fast %s flick below 20% of body width",
		(kind) => {
			const stroke = strokeAtSpeed(42, 0.75, 1.5);
			const { outline, flickStrength, exitVelocity, samples } = build(stroke, {
				...fountain,
				kind,
			});
			const bodyRadius = samples[Math.floor(samples.length / 2)].radius;
			expect(exitVelocity).toBeCloseTo(0.75, 12);
			expect(flickStrength).toBeGreaterThan(0.9);
			expect(samples.at(-1)?.radius).toBeLessThan(0.2 * bodyRadius);
			expect(widthAt(outline, 42)).toBeLessThan(0.2 * widthAt(outline, 21));
		},
	);

	it.each([0, 2, 5])(
		"protects a low-pressure %ipx mark with a full dot",
		(length) => {
			const { outline, dotWeight, flickStrength } = build([
				sample(0, 0, 0.05),
				sample(length, 12, 0.05),
			]);
			const heights = outline.map(([, y]) => y);
			expect(dotWeight).toBe(1);
			expect(flickStrength).toBe(0);
			expect(outline).toHaveLength(16);
			expect(
				Math.max(...heights) - Math.min(...heights),
			).toBeGreaterThanOrEqual(Math.max(fountain.size * 0.72, 1.35));
		},
	);

	it("preserves the absolute 1.35px height for fine nibs", () => {
		const { outline } = build([sample(0, 0, 0.05)], { ...fountain, size: 1.5 });
		const heights = outline.map(([, y]) => y);
		expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThanOrEqual(
			1.35,
		);
	});

	it.each([0, 0.2])(
		"ignores a delayed zero-pressure pointerup with %ipx movement",
		(movement) => {
			const points = strokeAtSpeed(42, 0.75, 1.5);
			const last = points[points.length - 1];
			const live = build(points);
			const committed = build([
				...points,
				sample(last.x + movement, last.timestamp + 20, 0),
			]);
			expect(committed.exitVelocity).toBe(live.exitVelocity);
			expect(committed.flickStrength).toBe(live.flickStrength);
			expect(committed.outline).toHaveLength(live.outline.length);
			const maxDiff = Math.max(
				...committed.outline.map(([x, y], index) =>
					Math.hypot(x - live.outline[index][0], y - live.outline[index][1]),
				),
			);
			expect(maxDiff).toBe(0);
		},
	);

	it("keeps genuine sub-quarter-pixel motion at slow speeds", () => {
		const { samples, flickStrength } = build(strokeAtSpeed(20, 0.1, 0.2));
		expect(samples.at(-1)?.x).toBe(20);
		expect(flickStrength).toBe(0);
	});
});
