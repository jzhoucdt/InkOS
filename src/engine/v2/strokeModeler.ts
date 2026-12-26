/*
 * Adapted from google/ink-stroke-modeler (Copyright 2022-2023 Google LLC)
 * and google/ink (Copyright 2024 Google LLC), licensed under Apache License 2.0.
 * Modifications: pure TypeScript port with critically damped closed-form
 * integration and CJK corner apex pin-and-split behavior.
 */
import type { BrushPreset, StrokePoint } from '../../types/ink';
import { canonicalizeStrokePoint, smoothingToTauMs } from './profiles';
import type { ModeledSample, V2BrushProfile, V2BuildOptions } from './types';

const H_MS = 2;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const lerp = (a: number, b: number, amount: number) => a + (b - a) * amount;
const distance = (a: Pick<StrokePoint, 'x' | 'y'>, b: Pick<StrokePoint, 'x' | 'y'>) => Math.hypot(a.x - b.x, a.y - b.y);

function lowerBoundArc(arc: readonly number[] | Float64Array, target: number, low: number, high: number): number {
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (arc[middle] < target) low = middle + 1;
		else high = middle;
	}
	return low;
}

export function normalizedDt(previous: StrokePoint, current: StrokePoint): number {
	const rawDt = current.timestamp - previous.timestamp;
	return rawDt > 0 ? clamp(rawDt, 1, 33) : clamp(distance(previous, current) / 0.35, 1, 33);
}

interface TimedPosition { point: StrokePoint; time: number }

export class WobbleSmoother {
	private window: TimedPosition[] = [];
	private elapsed = 0;

	constructor(private readonly smoothing: number) {}

	reset(firstPoint: StrokePoint): void {
		this.elapsed = 0;
		this.window = [{ point: firstPoint, time: 0 }];
	}

	push(point: StrokePoint, dtMs: number): StrokePoint {
		if (!this.window.length) {
			this.reset(point);
			return point;
		}
		this.elapsed += dtMs;
		const smoothNorm = clamp(this.smoothing / 0.75, 0, 1);
		const timeoutMs = lerp(12, 24, smoothNorm);
		const windowStart = this.elapsed - timeoutMs;
		this.window.push({ point, time: this.elapsed });
		while (this.window.length > 2 && this.window[1].time <= windowStart) this.window.shift();
		let weightedX = 0;
		let weightedY = 0;
		let duration = 0;
		let distanceSum = 0;
		for (let index = 1; index < this.window.length; index++) {
			const previous = this.window[index - 1];
			const entry = this.window[index];
			const segmentDuration = entry.time - previous.time;
			if (segmentDuration <= 0) continue;
			const start = Math.max(windowStart, previous.time);
			const weight = entry.time - start;
			if (weight <= 0) continue;
			const startFraction = (start - previous.time) / segmentDuration;
			const startX = lerp(previous.point.x, entry.point.x, startFraction);
			const startY = lerp(previous.point.y, entry.point.y, startFraction);
			weightedX += 0.5 * (startX + entry.point.x) * weight;
			weightedY += 0.5 * (startY + entry.point.y) * weight;
			duration += weight;
			distanceSum += Math.hypot(entry.point.x - startX, entry.point.y - startY);
		}
		if (duration <= 0) return point;
		const averageSpeed = distanceSum / duration;
		const alpha = clamp((averageSpeed - 0.045) / (0.19 - 0.045), 0, 1);
		return { ...point, x: lerp(weightedX / duration, point.x, alpha), y: lerp(weightedY / duration, point.y, alpha) };
	}

	get retainedWindowSize(): number { return this.window.length; }
}

interface SpringState { x: number; y: number; vx: number; vy: number }

interface SpeedSample { time: number; speed: number; duration: number }

interface ModelerCheckpoint {
	state: SpringState;
	segmentIndex: number;
	speedWindow: SpeedSample[];
	timestamp: number;
}

function springStep(state: SpringState, target: Pick<StrokePoint, 'x' | 'y'>, h: number, omega: number): SpringState {
	const dx = state.x - target.x;
	const dy = state.y - target.y;
	const tempX = (state.vx + omega * dx) * h;
	const tempY = (state.vy + omega * dy) * h;
	const x = omega * h;
	const e = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
	return {
		x: target.x + (dx + tempX) * e,
		y: target.y + (dy + tempY) * e,
		vx: (state.vx - omega * tempX) * e,
		vy: (state.vy - omega * tempY) * e,
	};
}

function modelEndSteps(
	state: SpringState,
	target: StrokePoint,
	omega: number,
	baseSample: ModeledSample,
): ModeledSample[] {
	const steps: ModeledSample[] = [];
	let current = { ...state };
	let lastEmittedX = baseSample.x;
	let lastEmittedY = baseSample.y;
	let timestamp = baseSample.timestamp;
	const initialDistance = Math.hypot(current.x - target.x, current.y - target.y);
	if (initialDistance < 0.08) return steps;
	for (let iteration = 0; iteration < 16; iteration++) {
		const before = Math.hypot(current.x - target.x, current.y - target.y);
		if (before < 0.08) break;
		let h = H_MS;
		let next = springStep(current, target, h, omega);
		const moveX = next.x - current.x;
		const moveY = next.y - current.y;
		const targetX = target.x - current.x;
		const targetY = target.y - current.y;
		const nearestT = (moveX * targetX + moveY * targetY) / Math.max(1e-12, targetX * targetX + targetY * targetY);
		if (nearestT < 1) {
			h *= 0.5;
			next = springStep(current, target, h, omega);
		}
		const stepDist = Math.hypot(next.x - current.x, next.y - current.y);
		current = next;
		timestamp += h;
		if (Math.hypot(current.x - lastEmittedX, current.y - lastEmittedY) >= 0.25) {
			steps.push({
				...baseSample,
				rawX: target.x,
				rawY: target.y,
				x: current.x,
				y: current.y,
				timestamp,
				velocity: { x: current.vx, y: current.vy },
				isCornerPin: false,
				isEndCatchUp: true,
			});
			lastEmittedX = current.x;
			lastEmittedY = current.y;
		}
		if (stepDist < 0.04) break;
	}
	if (Math.hypot(lastEmittedX - target.x, lastEmittedY - target.y) >= 0.08) {
		steps.push({
			...baseSample,
			rawX: target.x,
			rawY: target.y,
			x: target.x,
			y: target.y,
			timestamp: timestamp + H_MS,
			velocity: { x: 0, y: 0 },
			isCornerPin: false,
			isEndCatchUp: true,
		});
	}
	return steps;
}

function modelEndPoint(state: SpringState, target: StrokePoint, omega: number): SpringState {
	let current = { ...state };
	for (let iteration = 0; iteration < 16; iteration++) {
		const before = Math.hypot(current.x - target.x, current.y - target.y);
		if (before < 0.08) break;
		let h = H_MS;
		let next = springStep(current, target, h, omega);
		const moveX = next.x - current.x;
		const moveY = next.y - current.y;
		const targetX = target.x - current.x;
		const targetY = target.y - current.y;
		const nearestT = (moveX * targetX + moveY * targetY) / Math.max(1e-12, targetX * targetX + targetY * targetY);
		if (nearestT < 1) {
			h *= 0.5;
			next = springStep(current, target, h, omega);
		}
		const stepDist = Math.hypot(next.x - current.x, next.y - current.y);
		current = next;
		if (stepDist < 0.04) break;
	}
	return { x: target.x, y: target.y, vx: 0, vy: 0 };
}

function findCornersRange(
	points: readonly StrokePoint[],
	arc: readonly number[] | Float64Array,
	profile: V2BrushProfile,
	isFinal: boolean,
	rangeStart = 1,
): number[] {
	if (points.length < 3) return [];
	const start = Math.max(1, rangeStart);
	const threshold = Math.cos((profile.cornerAngleDeg * Math.PI) / 180);
	const cosine = new Float64Array(points.length).fill(1);
	const cross = new Float64Array(points.length);
	const evalStart = Math.max(1, start - 2);
	for (let index = evalStart; index < points.length - 1; index++) {
		const before = Math.max(0, lowerBoundArc(arc, arc[index] - 4, 0, index) - 1);
		const after = Math.min(points.length - 1, lowerBoundArc(arc, arc[index] + 4, index + 1, points.length - 1));
		const inX = points[index].x - points[before].x;
		const inY = points[index].y - points[before].y;
		const outX = points[after].x - points[index].x;
		const outY = points[after].y - points[index].y;
		const inLength = Math.hypot(inX, inY);
		const outLength = Math.hypot(outX, outY);
		if (inLength < 1 || outLength < 1) continue;
		cosine[index] = (inX * outX + inY * outY) / (inLength * outLength);
		cross[index] = inX * outY - inY * outX;
	}
	const corners: number[] = [];
	for (let index = start; index < points.length - 1; index++) {
		if (cosine[index] > threshold) continue;
		const zigzag = [index - 1, index, index + 1].every((candidate) => candidate > 0 && candidate < points.length - 1 && cosine[candidate] <= threshold) && cross[index - 1] * cross[index] < 0 && cross[index] * cross[index + 1] < 0;
		if (zigzag) continue;
		if (!isFinal && arc[points.length - 1] - arc[index] < 6 && points[points.length - 1].timestamp - points[index].timestamp < 12) continue;
		corners.push(index);
	}
	const merged: number[] = [];
	let group: number[] = [];
	const appendGroup = () => {
		const first = group[0];
		const last = group[group.length - 1];
		const targetTime = (points[first].timestamp + points[last].timestamp) / 2;
		let selected = first;
		for (let candidate = first; candidate <= last; candidate++) {
			if (Math.abs(points[candidate].timestamp - targetTime) < Math.abs(points[selected].timestamp - targetTime)) selected = candidate;
		}
		merged.push(selected);
	};
	for (const candidate of corners) {
		if (group.length && arc[candidate] - arc[group[group.length - 1]] > 8) {
			appendGroup();
			group = [];
		}
		group.push(candidate);
	}
	if (group.length) appendGroup();
	return merged;
}

function project(point: Pick<StrokePoint, 'x' | 'y'>, points: readonly StrokePoint[], startIndex: number, maxSegmentIndex: number) {
	if (points.length === 1) return { index: 0, t: 0, x: points[0].x, y: points[0].y,
		pressure: points[0].pressure, tiltX: points[0].tiltX, tiltY: points[0].tiltY };
	const upper = Math.min(maxSegmentIndex, points.length - 2);
	let bestIndex = Math.min(startIndex, upper);
	let bestT = 0;
	let bestDistance = Infinity;
	for (let index = bestIndex; index <= upper; index++) {
		const a = points[index];
		const b = points[index + 1];
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const t = clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / Math.max(1e-12, dx * dx + dy * dy), 0, 1);
		const d = Math.hypot(point.x - lerp(a.x, b.x, t), point.y - lerp(a.y, b.y, t));
		if (d < bestDistance) { bestDistance = d; bestIndex = index; bestT = t; }
	}
	const a = points[bestIndex];
	const b = points[Math.min(bestIndex + 1, points.length - 1)];
	return { index: bestIndex, t: bestT, x: lerp(a.x, b.x, bestT), y: lerp(a.y, b.y, bestT),
		pressure: lerp(a.pressure, b.pressure, bestT), tiltX: lerp(a.tiltX, b.tiltX, bestT), tiltY: lerp(a.tiltY, b.tiltY, bestT) };
}

function advanceSample(
	index: number,
	canonical: readonly StrokePoint[],
	targets: readonly StrokePoint[],
	cumulativeArc: readonly number[] | Float64Array,
	cornerSet: ReadonlySet<number>,
	brush: BrushPreset,
	omega: number,
	checkpoint: ModelerCheckpoint,
): { sample: ModeledSample; next: ModelerCheckpoint } {
	const raw = canonical[index];
	let state = { ...checkpoint.state };
	let segmentIndex = checkpoint.segmentIndex;
	const speedWindow = checkpoint.speedWindow.slice();
	let timestamp = checkpoint.timestamp;
	let dt = 0;

	if (index > 0) {
		dt = normalizedDt(canonical[index - 1], raw);
		timestamp += dt;
		const steps = Math.max(1, Math.min(16, Math.ceil(dt / H_MS)));
		for (let step = 1; step <= steps; step++) {
			const u = step / steps;
			const target = {
				x: lerp(targets[index - 1].x, targets[index].x, u),
				y: lerp(targets[index - 1].y, targets[index].y, u),
			};
			state = springStep(state, target, dt / steps, omega);
		}
	}

	const isCorner = cornerSet.has(index);
	if (isCorner) {
		state = modelEndPoint(state, raw, omega);
		segmentIndex = index;
	}

	const maxSegmentIndex = Math.min(index, Math.max(0, canonical.length - 2));
	const projection = project(state, canonical, Math.max(segmentIndex, maxSegmentIndex - 8), maxSegmentIndex);
	segmentIndex = Math.max(segmentIndex, projection.index);

	if (index > 0) {
		const speed = distance(raw, canonical[index - 1]) / dt;
		speedWindow.push({ time: timestamp, speed, duration: dt });
		while (speedWindow.length > 1 && speedWindow[1].time < timestamp - 20) speedWindow.shift();
	}
	let weightedSpeed = 0;
	let speedDuration = 0;
	for (const entry of speedWindow) {
		const start = Math.max(timestamp - 20, entry.time - entry.duration);
		const weight = Math.max(0, entry.time - start);
		weightedSpeed += entry.speed * weight;
		speedDuration += weight;
	}
	const averageSpeed = speedDuration > 0 ? weightedSpeed / speedDuration : 0;
	const interp = averageSpeed <= 0.25 ? 1 : averageSpeed >= 0.85 ? 0.45 : lerp(1, 0.45, (averageSpeed - 0.25) / 0.6);

	let x = isCorner ? raw.x : lerp(projection.x, state.x, interp);
	let y = isCorner ? raw.y : lerp(projection.y, state.y, interp);
	if (brush.smoothing > 0.75 && brush.smoothing < 0.999 && !isCorner) {
		const amount = (brush.smoothing - 0.75) / 0.25;
		const blend = amount * amount * (3 - 2 * amount);
		const totalArc = cumulativeArc[cumulativeArc.length - 1];
		const fraction = totalArc === 0 ? index / Math.max(1, canonical.length - 1) : cumulativeArc[index] / totalArc;
		x = lerp(x, lerp(canonical[0].x, canonical.at(-1)!.x, fraction), blend);
		y = lerp(y, lerp(canonical[0].y, canonical.at(-1)!.y, fraction), blend);
	}

	const sample: ModeledSample = {
		...raw,
		rawX: raw.x,
		rawY: raw.y,
		x,
		y,
		pressure: projection.pressure,
		tiltX: projection.tiltX,
		tiltY: projection.tiltY,
		velocity: { x: state.vx, y: state.vy },
		...(isCorner ? { isCornerPin: true } : {}),
	};
	return { sample, next: { state, segmentIndex, speedWindow, timestamp } };
}

export function modelStrokeV2(points: readonly StrokePoint[], brush: BrushPreset, profile: V2BrushProfile,
	options: V2BuildOptions = {}): ModeledSample[] {
	const canonical = points.map(canonicalizeStrokePoint);
	if (!canonical.length || brush.smoothing === 0) return canonical;
	const smoothing = Math.min(brush.smoothing, 0.75);
	const tauMs = smoothingToTauMs(smoothing);
	const omega = 2 / tauMs;
	const smoother = new WobbleSmoother(smoothing);
	smoother.reset(canonical[0]);
	const targets: StrokePoint[] = [canonical[0]];
	for (let index = 1; index < canonical.length; index++) {
		const dt = normalizedDt(canonical[index - 1], canonical[index]);
		targets.push(smoother.push(canonical[index], dt));
	}
	const cumulativeArc = new Float64Array(canonical.length);
	for (let index = 1; index < canonical.length; index++) {
		cumulativeArc[index] = cumulativeArc[index - 1] + distance(canonical[index - 1], canonical[index]);
	}
	const corners = findCornersRange(canonical, cumulativeArc, profile, options.isFinal !== false, 1);
	const cornerSet = new Set(corners);
	const samples: ModeledSample[] = [];
	let checkpoint: ModelerCheckpoint = {
		state: { x: targets[0].x, y: targets[0].y, vx: 0, vy: 0 },
		segmentIndex: 0,
		speedWindow: [],
		timestamp: canonical[0].timestamp,
	};
	for (let index = 0; index < canonical.length; index++) {
		const step = advanceSample(index, canonical, targets, cumulativeArc, cornerSet, brush, omega, checkpoint);
		samples.push(step.sample);
		checkpoint = step.next;
	}
	if (options.isFinal !== false && samples.length) {
		const catchUp = modelEndSteps(checkpoint.state, canonical.at(-1)!, omega, samples.at(-1)!);
		for (const extra of catchUp) samples.push(extra);
	}
	return samples;
}

/** Display-only tail extension. It is applied after pressure and exit-speed analysis. */
export function predictStrokeEnd<T extends ModeledSample>(samples: readonly T[], smoothing: number): T[] {
	if (!samples.length || smoothing <= 0) return [...samples];
	const last = samples.at(-1)!;
	const tauMs = smoothingToTauMs(Math.min(smoothing, 0.75));
	const velocity = last.velocity ?? { x: 0, y: 0 };
	const target: StrokePoint = { ...last, x: last.rawX ?? last.x, y: last.rawY ?? last.y };
	const extra = modelEndSteps({ x: last.x, y: last.y, vx: velocity.x, vy: velocity.y }, target, 2 / tauMs, last);
	if (!extra.length) return [...samples];
	return [...samples, ...extra.map((step) => ({ ...last, ...step }))];
}

export class StrokeModelerV2 {
	private points: StrokePoint[] = [];
	private targets: StrokePoint[] = [];
	private cumulativeArc: number[] = [];
	private checkpoints: ModelerCheckpoint[] = [];
	private committed: ModeledSample[] = [];
	private frozenCorners = new Set<number>();
	private frozenCount = 0;
	private finished = false;
	private readonly smoother: WobbleSmoother;
	private readonly omega: number;
	private readonly dirtyTailArc: number;

	constructor(private readonly brush: BrushPreset, private readonly profile: V2BrushProfile) {
		this.smoother = new WobbleSmoother(Math.min(brush.smoothing, 0.75));
		this.omega = brush.smoothing > 0 ? 2 / smoothingToTauMs(Math.min(brush.smoothing, 0.75)) : 0;
		this.dirtyTailArc = Math.max(brush.size * 5.5 + 16, 40);
	}

	private recomputeTail(isFinal: boolean): void {
		const totalPoints = this.points.length;
		if (!totalPoints || this.brush.smoothing === 0) return;

		const highSmoothingBlend = this.brush.smoothing > 0.75 && this.brush.smoothing < 0.999;
		const startFrom = highSmoothingBlend ? 0 : this.frozenCount;
		const cornerScanStart = Math.max(1, startFrom);
		const tailCorners = findCornersRange(this.points, this.cumulativeArc, this.profile, isFinal, cornerScanStart);
		const activeCorners = new Set<number>();
		if (!highSmoothingBlend) {
			for (const c of this.frozenCorners) if (c < startFrom) activeCorners.add(c);
		}
		for (const c of tailCorners) activeCorners.add(c);

		let checkpoint: ModelerCheckpoint = startFrom === 0
			? {
				state: { x: this.targets[0].x, y: this.targets[0].y, vx: 0, vy: 0 },
				segmentIndex: 0,
				speedWindow: [],
				timestamp: this.points[0].timestamp,
			}
			: {
				state: { ...this.checkpoints[startFrom - 1].state },
				segmentIndex: this.checkpoints[startFrom - 1].segmentIndex,
				speedWindow: this.checkpoints[startFrom - 1].speedWindow.slice(),
				timestamp: this.checkpoints[startFrom - 1].timestamp,
			};

		this.committed.length = startFrom;
		this.checkpoints.length = startFrom;
		for (let index = startFrom; index < totalPoints; index++) {
			const step = advanceSample(
				index,
				this.points,
				this.targets,
				this.cumulativeArc,
				activeCorners,
				this.brush,
				this.omega,
				checkpoint,
			);
			this.committed.push(step.sample);
			this.checkpoints.push(step.next);
			checkpoint = step.next;
		}

		if (!isFinal && !highSmoothingBlend) {
			const totalArc = this.cumulativeArc[totalPoints - 1];
			const freezeArcLimit = totalArc - (this.dirtyTailArc + 16);
			while (this.frozenCount < totalPoints - 2 && this.cumulativeArc[this.frozenCount] < freezeArcLimit) {
				if (activeCorners.has(this.frozenCount)) this.frozenCorners.add(this.frozenCount);
				this.frozenCount++;
			}
		}

		if (isFinal && this.committed.length) {
			const catchUp = modelEndSteps(checkpoint.state, this.points.at(-1)!, this.omega, this.committed.at(-1)!);
			for (const extra of catchUp) this.committed.push(extra);
		}
	}

	feed(point: StrokePoint): void {
		if (this.finished) throw new Error('Cannot feed a finished stroke modeler');
		const raw = canonicalizeStrokePoint(point);
		if (!this.points.length) {
			this.points.push(raw);
			this.cumulativeArc.push(0);
			this.smoother.reset(raw);
			this.targets.push(raw);
			if (this.brush.smoothing === 0) {
				this.committed.push({ ...raw, velocity: { x: 0, y: 0 } });
				return;
			}
			this.recomputeTail(false);
			return;
		}
		const prev = this.points[this.points.length - 1];
		const dt = normalizedDt(prev, raw);
		this.points.push(raw);
		this.cumulativeArc.push(this.cumulativeArc[this.cumulativeArc.length - 1] + distance(prev, raw));
		if (this.brush.smoothing === 0) {
			this.targets.push(raw);
			this.committed.push({ ...raw, velocity: { x: 0, y: 0 } });
			return;
		}
		this.targets.push(this.smoother.push(raw, dt));
		this.recomputeTail(false);
	}

	getCommittedSamples(): readonly ModeledSample[] { return this.committed; }

	getPreviewSamples(): readonly ModeledSample[] {
		return this.committed;
	}

	finish(): readonly ModeledSample[] {
		if (this.finished) return this.committed;
		this.finished = true;
		if (this.brush.smoothing === 0) return this.committed;
		this.recomputeTail(true);
		return this.committed;
	}
}
