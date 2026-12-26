import { describe, expect, it } from 'vitest';
import type { BrushPreset, StrokePoint } from '../../../types/ink';
import { modelStrokeV2, StrokeModelerV2 } from '../strokeModeler';
import { V2_BRUSH_PROFILES } from '../profiles';

const brush: BrushPreset = { id: 'fountain', name: 'Fountain', kind: 'fountain', color: '#111', size: 3, opacity: 1, smoothing: 0.28 };
const point = (x: number, y: number, timestamp: number): StrokePoint => ({ x, y, pressure: 0.6, tiltX: 0, tiltY: 0, timestamp });
const interpolate = (samples: readonly { x: number; y: number; timestamp: number }[], timestamp: number) => {
	let upper = samples.findIndex((sample) => sample.timestamp >= timestamp);
	if (upper <= 0) return samples[Math.max(upper, 0)];
	const a = samples[upper - 1];
	const b = samples[upper];
	const amount = (timestamp - a.timestamp) / Math.max(1e-9, b.timestamp - a.timestamp);
	return { x: a.x + (b.x - a.x) * amount, y: a.y + (b.y - a.y) * amount };
};

describe('StrokeModelerV2', () => {
	it('keeps the same analytic curve within 0.5px across frame rates and jittered timestamps', () => {
		const sampleCurve = (intervals: number[]) => {
			let timestamp = 0;
			const points = [point(0, 0, 0)];
			for (const dt of intervals) {
				timestamp = Math.min(320, timestamp + dt);
				const t = timestamp / 320;
				points.push(point(80 * t, 12 * Math.sin(Math.PI * t), timestamp));
				if (timestamp >= 320) break;
			}
			if (timestamp < 320) points.push(point(80, 0, 320));
			return modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		};
		const schedules = [
			Array.from({ length: 20 }, () => 1000 / 60),
			Array.from({ length: 39 }, () => 1000 / 120),
			Array.from({ length: 77 }, () => 1000 / 240),
			Array.from({ length: 40 }, (_, index) => 2 + ((index * 37) % 27)),
		];
		const modeled = schedules.map(sampleCurve);
		let maxDeviation = 0;
		for (let timestamp = 0; timestamp <= 320; timestamp += 2) {
			const positions = modeled.map((samples) => interpolate(samples, timestamp));
			for (const position of positions) {
				maxDeviation = Math.max(maxDeviation, Math.hypot(position.x - positions[0].x, position.y - positions[0].y));
			}
		}
		expect(maxDeviation).toBeLessThan(0.5);
		for (const samples of modeled) {
			expect(samples.every((sample) => Number.isFinite(sample.x) && Number.isFinite(sample.y))).toBe(true);
			for (let index = 2; index < samples.length; index++) {
				const a = samples[index - 2], b = samples[index - 1], c = samples[index];
				const dtAB = Math.max(1, b.timestamp - a.timestamp);
				const dtBC = Math.max(1, c.timestamp - b.timestamp);
				const speedAB = Math.hypot(b.x - a.x, b.y - a.y) / dtAB;
				const speedBC = Math.hypot(c.x - b.x, c.y - b.y) / dtBC;
				expect(speedBC).toBeLessThan(speedAB + 0.5);
			}
		}
	});

	it.each([{ turn: 'horizontal-vertical', angle: Math.PI / 2 }, { turn: 'vertical-hook', angle: 125 * Math.PI / 180 }])('pins a noisy CJK $turn apex within 0.2px', ({ turn, angle }) => {
		const apex = { x: 24, y: 24 };
		const before = turn === 'horizontal-vertical' ? { x: 1, y: 0 } : { x: 0, y: 1 };
		const after = turn === 'horizontal-vertical' ? { x: 0, y: 1 } : { x: -Math.sin(angle), y: Math.cos(angle) };
		const points: StrokePoint[] = [];
		for (let index = -24; index <= 24; index++) {
			if (index === 0) continue;
			const direction = index < 0 ? { x: -before.x, y: -before.y } : after;
			const distance = Math.abs(index) * 0.5;
			const jitterX = (((index * 17 + 101) % 7) - 3) * 0.11;
			const jitterY = (((index * 23 + 203) % 7) - 3) * 0.11;
			points.push(point(apex.x + direction.x * distance + jitterX, apex.y + direction.y * distance + jitterY, index + 24));
		}
		points.push(point(apex.x, apex.y, 24));
		points.sort((a, b) => a.timestamp - b.timestamp);
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		const pin = result.find((sample) => sample.isCornerPin);
		expect(pin).toBeDefined();
		expect(Math.hypot(pin!.x - apex.x, pin!.y - apex.y)).toBeLessThan(0.2);
	});

	it('does not pin smooth curves or noisy straight strokes', () => {
		for (const points of [
			Array.from({ length: 81 }, (_, index) => point(index * 0.5, 8 * Math.sin(index * 0.5 / 18), index * 2)),
			Array.from({ length: 81 }, (_, index) => point(index * 0.5, (((index * 17) % 7) - 3) * 0.11, index * 2)),
		]) {
			expect(modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true }).some((sample) => sample.isCornerPin)).toBe(false);
		}
	});

	it('keeps a figure-eight crossing finite and locally continuous', () => {
		const points = Array.from({ length: 161 }, (_, index) => {
			const t = index * 2 * Math.PI / 160;
			return point(12 * Math.sin(t), 7 * Math.sin(2 * t), index * 2);
		});
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		expect(result.every((sample) => Number.isFinite(sample.x) && Number.isFinite(sample.y))).toBe(true);
		for (let index = 1; index < result.length; index++) {
			expect(Math.hypot(result[index].x - result[index - 1].x, result[index].y - result[index - 1].y)).toBeLessThan(5);
		}
	});

	it('pins a clean right-angle apex incrementally and exactly matches batch when streamed', () => {
		const points = [point(0, 0, 0), point(8, 0, 8), point(16, 0, 16), point(16, 8, 24), point(16, 16, 32)];
		const batch = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		expect(batch.some((sample) => sample.isCornerPin)).toBe(true);
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		for (const sample of points) modeler.feed(sample);
		// Incremental live preview must already pin the corner once lookahead >= 6px / 12ms
		expect(modeler.getPreviewSamples().some((sample) => sample.isCornerPin)).toBe(true);
		const streamed = modeler.finish();
		expect(streamed).toEqual(batch);
	});

	it('suppresses high-frequency grid wobble on a slow horizontal stroke', () => {
		const points = Array.from({ length: 120 }, (_, index) => point(index * 0.3,
			(index % 2 ? 0.55 : -0.55) + ((index * 17) % 5) * 0.06, index * 1000 / 240));
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		const energy = (values: number[]) => values.slice(2).reduce((sum, value, index) =>
			sum + (value - 2 * values[index + 1] + values[index]) ** 2, 0);
		const rawEnergy = energy(points.map(({ y }) => y));
		const modeledEnergy = energy(result.map(({ y }) => y));
		expect(modeledEnergy / rawEnergy).toBeLessThan(0.15);
	});

	it('keeps most of the radius of a fast 12px circle', () => {
		const points = Array.from({ length: 48 }, (_, index) => {
			const angle = index * 2 * Math.PI / 48;
			return point(6 + 6 * Math.cos(angle), 6 + 6 * Math.sin(angle), index * 4);
		});
		const result = modelStrokeV2(points, brush, V2_BRUSH_PROFILES.fountain, { isFinal: true });
		const meanX = result.reduce((sum, sample) => sum + sample.x, 0) / result.length;
		const meanY = result.reduce((sum, sample) => sum + sample.y, 0) / result.length;
		const radius = result.reduce((sum, sample) => sum + Math.hypot(sample.x - meanX, sample.y - meanY), 0) / result.length;
		expect(radius / 6).toBeGreaterThan(0.88);
	});

	it('retains bounded sliding-window state on long strokes', () => {
		const modeler = new StrokeModelerV2(brush, V2_BRUSH_PROFILES.fountain);
		for (let index = 0; index < 1500; index++) modeler.feed(point(index * 0.3, 0, index * 4));
		expect(modeler.getCommittedSamples()).toHaveLength(1500);
		expect(modeler.getCommittedSamples().every((sample) => Number.isFinite(sample.x))).toBe(true);
	});
});
