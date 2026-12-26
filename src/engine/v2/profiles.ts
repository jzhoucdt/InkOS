import type { StrokePoint } from "../../types/ink";
import type { V2BrushProfile } from "./types";

export const PX_PER_MM = 96 / 25.4;
export const DP_PER_MM = 160 / 25.4;

const pxPerMs = (mmPerSec: number) => (mmPerSec * PX_PER_MM) / 1000;

export const V2_BRUSH_PROFILES = {
	fountain: {
		aspect: 0.58,
		nibAngleDeg: -28,
		baseScale: 1.12,
		thinning: 0.62,
		minBodyRatio: 0.4,
		velocityCoupling: 0.11,
		simulatedVelocityGain: 0.28,
		entrySlow: 0.86,
		entryFast: 0.55,
		entryWidths: 1.2,
		vStop: pxPerMs(48),
		vFlick: pxPerMs(146),
		minExitWidths: 1.5,
		maxExitWidths: 4.6,
		exitVelocitySpanMs: 14,
		minTipRatio: 0.08,
		exitExponent: 0.72,
		defaultSmoothing: 0.28,
		cornerAngleDeg: 45,
	},
	gel: {
		aspect: 0.86,
		nibAngleDeg: -28,
		baseScale: 1.04,
		thinning: 0.28,
		minBodyRatio: 0.68,
		velocityCoupling: 0.06,
		simulatedVelocityGain: 0.16,
		entrySlow: 0.92,
		entryFast: 0.72,
		entryWidths: 0.9,
		vStop: pxPerMs(58),
		vFlick: pxPerMs(172),
		minExitWidths: 1.1,
		maxExitWidths: 3.2,
		exitVelocitySpanMs: 10,
		minTipRatio: 0.18,
		exitExponent: 0.65,
		defaultSmoothing: 0.28,
		cornerAngleDeg: 48,
	},
	ballpoint: {
		aspect: 0.94,
		nibAngleDeg: -25,
		baseScale: 1,
		thinning: 0.14,
		minBodyRatio: 0.82,
		velocityCoupling: 0.03,
		simulatedVelocityGain: 0.08,
		entrySlow: 0.95,
		entryFast: 0.84,
		entryWidths: 0.7,
		vStop: pxPerMs(74),
		vFlick: pxPerMs(212),
		minExitWidths: 0.8,
		maxExitWidths: 2,
		exitVelocitySpanMs: 6,
		minTipRatio: 0.35,
		exitExponent: 0.6,
		defaultSmoothing: 0.25,
		cornerAngleDeg: 50,
	},
} as const satisfies Record<"fountain" | "gel" | "ballpoint", V2BrushProfile>;

export function smoothingToTauMs(smoothing: number): number {
	return smoothing > 0 ? 2 + 22 * Math.min(smoothing / 0.75, 1) : 0;
}

/** Match strokeCompactCodec's decoded values before modeling and persistence. */
export function canonicalizeStrokePoint(point: StrokePoint): StrokePoint {
	return {
		x: Math.round(point.x * 100) / 100,
		y: Math.round(point.y * 100) / 100,
		pressure: Math.round((point.pressure ?? 0.5) * 1000) / 1000,
		timestamp: Math.round(point.timestamp ?? 0),
		tiltX: Math.round((point.tiltX ?? 0) * 10) / 10,
		tiltY: Math.round((point.tiltY ?? 0) * 10) / 10,
	};
}

export function minimumV2DotRadius(
	size: number,
	profile: Pick<V2BrushProfile, "aspect" | "nibAngleDeg">,
): number {
	const angle = (profile.nibAngleDeg * Math.PI) / 180;
	const verticalSupport = Math.hypot(
		Math.sin(angle),
		profile.aspect * Math.cos(angle),
	);
	// The world-space height must survive nib rotation and 16-vertex ellipse sampling.
	return (
		Math.max(size * 0.72, 1.35) / (2 * verticalSupport * Math.cos(Math.PI / 16))
	);
}
