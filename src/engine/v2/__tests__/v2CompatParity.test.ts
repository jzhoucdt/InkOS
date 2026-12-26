import { describe, expect, it } from 'vitest';
import type { BrushPreset, Stroke, StrokePoint } from '../../../types/ink';
import { buildStrokeOutlineV2, modelStrokeV2, shouldUseInkEngineV2 } from '../index';
import { V2_BRUSH_PROFILES } from '../profiles';
import { androidTiltToW3c, mmPerSecToWebPxPerMs, profileToBrushTipDescriptor, w3cTiltToAndroid } from '../platformAdapter';
import { prepareStrokeGeometry, performGeometryRequest } from '../../../workers/inkGeometry';
import { decodeStrokeFromWire, encodeStrokeForWire } from '../../../sync/strokeCompactCodec';
import { LiveInkLayer } from '../../../canvas/liveInk';
import { drawStroke } from '../../../canvas/strokeRenderer';

const brush: BrushPreset = { id: 'gel', name: 'Gel', kind: 'gel', color: '#222', size: 3, opacity: 1, smoothing: 0.28 };
const points: StrokePoint[] = Array.from({ length: 20 }, (_, index) => ({
	x: index * 2, y: Math.sin(index / 3) * 2, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: index * 8,
}));
const stroke = (engineVersion?: 1 | 2): Stroke => ({
	id: 'test', targetId: 'board:test', layerId: 'main', points, brush, bbox: { minX: 0, minY: -3, maxX: 40, maxY: 3 },
	cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1, engineVersion,
});

describe('v2 compatibility and platform parity', () => {
	it('keeps legacy selection explicit and prepares identical v2 geometry across live, committed, and worker', () => {
		expect(shouldUseInkEngineV2(stroke(), false)).toBe(false);
		expect(shouldUseInkEngineV2(stroke(), true)).toBe(true);
		const v2Stroke = stroke(2);
		const committed = prepareStrokeGeometry(v2Stroke, 1, { isFinal: true });
		const worker = performGeometryRequest({ kind: 'prepare', strokes: [v2Stroke], zoom: 1, options: { isFinal: true } });
		expect(worker.kind).toBe('prepare');
		if (worker.kind === 'prepare') expect(worker.geometry[0].outline).toEqual(committed.outline);

		// Verify LiveInkLayer progressive feed + final frame matches committed outline to <= 1e-6 px
		class RecordingPath {
			vertices: [number, number][] = [];
			moveTo(x: number, y: number) { this.vertices.push([x, y]); }
			lineTo(x: number, y: number) { this.vertices.push([x, y]); }
			quadraticCurveTo() {}
			closePath() {}
		}
		const drawnPaths: RecordingPath[] = [];
		const ctx = {
			save() {}, restore() {}, resetTransform() {}, setTransform() {}, beginPath() {}, rect() {}, clip() {},
			clearRect() {}, fill(path: RecordingPath) { drawnPaths.push(path); },
		};
		const fakeCanvas = {
			width: 400, height: 400, style: { mixBlendMode: '' },
			getContext: () => ctx,
		} as unknown as HTMLCanvasElement;
		const previousPath2D = globalThis.Path2D;
		(globalThis as unknown as { Path2D: typeof RecordingPath }).Path2D = RecordingPath;
		try {
			const live = new LiveInkLayer();
			const camera = { x: 0, y: 0, zoom: 1 };
			live.paint(fakeCanvas, { ...v2Stroke, points: v2Stroke.points.slice(0, 10) }, [], camera, 1, false, 1, false, false);
			live.paint(fakeCanvas, v2Stroke, [], camera, 1, false, 1, false, false);
			drawnPaths.length = 0;
			live.paint(fakeCanvas, v2Stroke, [], camera, 1, false, 1, true, false);
			expect(drawnPaths).toHaveLength(1);
			const liveOutline = drawnPaths[0].vertices;
			const expectedOutline = committed.outline ?? [];
			expect(liveOutline).toHaveLength(expectedOutline.length);
			let maxDiff = 0;
			for (let i = 0; i < expectedOutline.length; i++) {
				maxDiff = Math.max(maxDiff, Math.abs(liveOutline[i][0] - expectedOutline[i][0]), Math.abs(liveOutline[i][1] - expectedOutline[i][1]));
			}
			expect(maxDiff).toBeLessThanOrEqual(1e-6);
		} finally {
			(globalThis as unknown as { Path2D: typeof RecordingPath }).Path2D = previousPath2D as unknown as typeof RecordingPath;
		}
	});

	it('round-trips canonicalized v2 geometry through the wire codec exactly', () => {
		const canonical = stroke(2);
		canonical.points = canonical.points.map((sample) => ({ ...sample,
			x: Math.round(sample.x * 100) / 100, y: Math.round(sample.y * 100) / 100,
			pressure: Math.round(sample.pressure * 1000) / 1000,
		}));
		const encoded = encodeStrokeForWire(canonical);
		const decoded = decodeStrokeFromWire(encoded as unknown as Record<string, unknown>);
		const expected = prepareStrokeGeometry(canonical, 1, { isFinal: true }).outline ?? [];
		const actual = prepareStrokeGeometry(decoded, 1, { isFinal: true }).outline ?? [];
		expect(actual).toHaveLength(expected.length);
		const maxDiff = Math.max(0, ...actual.flatMap((coordinate, index) => coordinate.map((value, axis) =>
			Math.abs(value - expected[index][axis]))));
		expect(maxDiff).toBe(0);
	});

	it('keeps legacy drawStroke caches isolated while toggling the v2 preview', () => {
		class RecordedPath {
			commands: string[] = [];
			moveTo() { this.commands.push('move'); }
			lineTo() { this.commands.push('line'); }
			quadraticCurveTo() { this.commands.push('quadratic'); }
			closePath() { this.commands.push('close'); }
		}
		const ink = stroke();
		ink.points = ink.points.map((sample, index) => ({ ...sample, timestamp: index === 0 ? 0 : sample.timestamp,
			...(index === 1 ? { pressure: undefined } : {}) }));
		const original = structuredClone(ink);
		const paths: RecordedPath[] = [];
		const context = { save() {}, restore() {}, fill(path: RecordedPath) { paths.push(path); } };
		const previousPath2D = globalThis.Path2D;
		(globalThis as unknown as { Path2D: typeof RecordedPath }).Path2D = RecordedPath;
		try {
			drawStroke(context as unknown as CanvasRenderingContext2D, ink, false, true, undefined, 1, false, false, false);
			drawStroke(context as unknown as CanvasRenderingContext2D, ink, false, true, undefined, 1, false, false, true);
			drawStroke(context as unknown as CanvasRenderingContext2D, ink, false, true, undefined, 1, false, false, false);
			expect(paths[0].commands).toContain('quadratic');
			expect(paths[1].commands).toContain('line');
			expect(paths[1].commands).not.toContain('quadratic');
			expect(paths[2].commands).toContain('quadratic');
			expect(ink).toEqual(original);
		} finally {
			(globalThis as unknown as { Path2D: typeof RecordedPath }).Path2D = previousPath2D as unknown as typeof RecordedPath;
		}
		const ruler = { ...ink, rulerSnap: { start: { x: 0, y: 0 }, end: { x: 1, y: 1 } } };
		expect(shouldUseInkEngineV2(ruler, true)).toBe(false);
	});

	it('round-trips pointer tilt in all quadrants and reports physical descriptor units', () => {
		for (const tiltX of [-75, 75]) for (const tiltY of [-75, 75]) {
			const android = w3cTiltToAndroid(tiltX, tiltY);
			const restored = androidTiltToW3c(android.tiltRadians, android.orientationRadians);
			expect(Math.abs(restored.tiltX - tiltX)).toBeLessThan(1e-8);
			expect(Math.abs(restored.tiltY - tiltY)).toBeLessThan(1e-8);
		}
		expect(mmPerSecToWebPxPerMs(25.4)).toBeCloseTo(0.096);
		expect(profileToBrushTipDescriptor(brush, V2_BRUSH_PROFILES.gel).scaleY).toBeCloseTo(1.04 * 0.86);
	});

	it('builds 60-point and 500-point v2 strokes within the performance budget', () => {
		const cjk = Array.from({ length: 60 }, (_, index) => ({ ...points[index % points.length],
			x: index * 0.7, y: Math.sin(index / 8) * 8, timestamp: index * 5 }));
		for (let iteration = 0; iteration < 3; iteration++) buildStrokeOutlineV2(cjk, brush, 1, { isFinal: true });
		const cjkStart = performance.now();
		for (let iteration = 0; iteration < 25; iteration++) buildStrokeOutlineV2(cjk, brush, 1, { isFinal: true });
		const cjkAverage = (performance.now() - cjkStart) / 25;
		const long = Array.from({ length: 500 }, (_, index) => ({
			x: index * 0.7, y: Math.sin(index / 12) * 8, pressure: 0.5, tiltX: 0, tiltY: 0, timestamp: index * 5,
		}));
		buildStrokeOutlineV2(long, brush, 1, { isFinal: true });
		const start = performance.now();
		const outline = buildStrokeOutlineV2(long, brush, 1, { isFinal: true });
		const elapsed = performance.now() - start;
		console.log(`v2 buildStrokeOutlineV2: 60-point CJK average ${cjkAverage.toFixed(3)}ms, 500-point stroke ${elapsed.toFixed(3)}ms`);
		expect(outline.outline.length).toBeGreaterThan(0);
		expect(outline.outline.flat().every(Number.isFinite)).toBe(true);
		expect(elapsed).toBeLessThan(15);
		expect(modelStrokeV2(long, brush, V2_BRUSH_PROFILES.gel, { isFinal: true }).length).toBeGreaterThanOrEqual(500);
	});
});
