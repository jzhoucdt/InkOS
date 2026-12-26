/*
 * Adapted from google/ink-stroke-modeler (Copyright 2022-2023 Google LLC)
 * and google/ink (Copyright 2024 Google LLC), licensed under Apache License 2.0.
 * Modifications: pure TypeScript port with critically damped closed-form
 * integration and CJK corner apex pin-and-split behavior.
 */
import type { BrushPreset } from '../../types/ink';
import { V2_BRUSH_PROFILES } from './profiles';
import type { BrushTipDescriptor, LowLatencyTrailPresenter, V2BrushProfile } from './types';

export interface AndroidTiltOrientation {
	tiltRadians: number;
	orientationRadians: number;
}

export function mmPerSecToWebPxPerMs(mmPerSec: number): number { return (mmPerSec * 96 / 25.4) / 1000; }
export function mmPerSecToAndroidDpPerMs(mmPerSec: number): number { return (mmPerSec * 160 / 25.4) / 1000; }
export function webPxPerMsToMmPerSec(pxPerMs: number): number { return pxPerMs * 1000 * 25.4 / 96; }
export function androidDpPerMsToMmPerSec(dpPerMs: number): number { return dpPerMs * 1000 * 25.4 / 160; }

export function profileToBrushTipDescriptor(brush: BrushPreset, profile: V2BrushProfile): BrushTipDescriptor {
	void brush;
	return {
		scaleX: profile.baseScale,
		scaleY: profile.baseScale * profile.aspect,
		cornerRounding: 1,
		slantRadians: profile.nibAngleDeg * Math.PI / 180,
		rotationRadians: profile.nibAngleDeg * Math.PI / 180,
		pinch: profile.thinning,
		vStopMmPerSec: webPxPerMsToMmPerSec(profile.vStop),
		vFlickMmPerSec: webPxPerMsToMmPerSec(profile.vFlick),
	};
}

export function w3cTiltToAndroid(tiltXDeg: number, tiltYDeg: number): AndroidTiltOrientation {
	const tx = Math.tan(Math.max(-89.5, Math.min(89.5, tiltXDeg)) * Math.PI / 180);
	const ty = Math.tan(Math.max(-89.5, Math.min(89.5, tiltYDeg)) * Math.PI / 180);
	let orientationRadians = Math.atan2(ty, tx);
	if (orientationRadians < 0) orientationRadians += Math.PI * 2;
	return { tiltRadians: Math.atan(Math.hypot(tx, ty)), orientationRadians };
}

export function androidTiltToW3c(tiltRadians: number, orientationRadians: number): { tiltX: number; tiltY: number } {
	const tangent = Math.tan(Math.max(0, Math.min(Math.PI / 2 - 0.008, tiltRadians)));
	return {
		tiltX: Math.atan(tangent * Math.cos(orientationRadians)) * 180 / Math.PI,
		tiltY: Math.atan(tangent * Math.sin(orientationRadians)) * 180 / Math.PI,
	};
}

export class NullTrailPresenter implements LowLatencyTrailPresenter {
	begin(): void {}
	append(): void {}
	end(): void {}
	cancel(): void {}
}

export { V2_BRUSH_PROFILES };
