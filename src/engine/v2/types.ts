import type { BrushPreset, Stroke, StrokePoint } from "../../types/ink";

/** A modeled point in ink-space CSS pixels, with time in milliseconds. */
export interface ModeledSample extends StrokePoint {
	/** Velocity in ink-space px/ms, when provided by the modeler. */
	velocity?: { x: number; y: number };
	/** Confirmed contact anchor used to catch up the display-only preview tip. */
	rawX?: number;
	rawY?: number;
	isCornerPin?: boolean;
	/** True for ModelEndOfStroke catch-up samples emitted after the last contact timestamp. */
	isEndCatchUp?: boolean;
}

export interface V2OutlineSample extends ModeledSample {
	/** Major semi-axis of the nib ellipse in ink-space pixels. */
	radius: number;
}

export interface V2BrushProfile {
	aspect: number;
	nibAngleDeg: number;
	baseScale: number;
	thinning: number;
	minBodyRatio: number;
	velocityCoupling: number;
	simulatedVelocityGain: number;
	entrySlow: number;
	entryFast: number;
	entryWidths: number;
	vStop: number;
	vFlick: number;
	minExitWidths: number;
	maxExitWidths: number;
	exitVelocitySpanMs: number;
	minTipRatio: number;
	exitExponent: number;
	defaultSmoothing: number;
	cornerAngleDeg: number;
}

export interface V2OutlineResult {
	outline: number[][];
	outlineMode: "polyline";
}

export interface V2BuildOptions {
	pointerType?: Stroke["pointerType"];
	simulatePressure?: boolean;
	isFinal?: boolean;
	/** Receives canonical contact samples and returns modeled contact geometry. */
	modelSamples?: (
		points: readonly StrokePoint[],
		brush: BrushPreset,
		options: Readonly<V2BuildOptions>,
	) => readonly ModeledSample[];
}

/** Platform-independent nib description aligned with AndroidX Ink's BrushTip. */
export interface BrushTipDescriptor {
	/** Scales relative to nominal brush size. */
	scaleX: number;
	scaleY: number;
	/** 0 is a chisel rectangle and 1 is an ellipse or stadium. */
	cornerRounding: number;
	/** Shear angle in radians between -PI/2 and PI/2. */
	slantRadians: number;
	rotationRadians: number;
	pinch: number;
	vStopMmPerSec: number;
	vFlickMmPerSec: number;
}

export interface BrushBehaviorSpec {
	source: "pressure" | "speedMmPerSec" | "tiltRadians" | "orientationRadians";
	target: "scaleX" | "scaleY" | "rotationRadians" | "opacity";
	sourceRange: readonly [number, number];
	targetRange: readonly [number, number];
}

/** Optional wet-ink presenter with no dependency on platform event types. */
export interface LowLatencyTrailPresenter {
	begin(stroke: Pick<Stroke, "id" | "brush">): void;
	append(points: readonly StrokePoint[]): void;
	end(): void;
	cancel(): void;
}
