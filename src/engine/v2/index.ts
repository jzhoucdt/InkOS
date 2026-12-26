import type { BrushPreset, Stroke, StrokePoint } from '../../types/ink';
import { rulerSmoothingThreshold } from '../pressure';
import { buildDynamicsProfile, trimStationaryTail } from './dynamicsProfile';
import { buildEllipticalNibOutline } from './ellipticalNibOutline';
import { modelStrokeV2, predictStrokeEnd } from './strokeModeler';
import { canonicalizeStrokePoint, V2_BRUSH_PROFILES } from './profiles';
import type { V2BuildOptions, V2OutlineResult } from './types';

export function shouldUseInkEngineV2(
  stroke: Pick<Stroke, 'brush' | 'engineVersion' | 'rulerSnap' | 'snappedShape' | 'shape'>,
  previewLegacy = false,
): boolean {
  const { brush, engineVersion, rulerSnap, snappedShape, shape } = stroke;
  return (brush.kind === 'fountain' || brush.kind === 'gel') &&
    !rulerSnap && !snappedShape && !shape && brush.smoothing < rulerSmoothingThreshold &&
    (engineVersion === 2 || (engineVersion === undefined && previewLegacy));
}

export function buildStrokeOutlineV2(
  points: readonly StrokePoint[], brush: BrushPreset, pressureGamma: number, options: V2BuildOptions = {},
): V2OutlineResult {
  if (brush.kind !== 'fountain' && brush.kind !== 'gel' && brush.kind !== 'ballpoint') {
    return { outline: [], outlineMode: 'polyline' };
  }
  const profile = V2_BRUSH_PROFILES[brush.kind];
  const canonical = trimStationaryTail(points.map(canonicalizeStrokePoint));
  const modeled = options.modelSamples?.(canonical, brush, options) ?? modelStrokeV2(canonical, brush, profile, options);
  const { samples, flickStrength } = buildDynamicsProfile(modeled, brush, profile, pressureGamma, options);
  const displaySamples = options.isFinal === false ? predictStrokeEnd(samples, brush.smoothing) : samples;
  return buildEllipticalNibOutline(displaySamples, profile, brush.size, flickStrength);
}

export { modelStrokeV2, predictStrokeEnd, StrokeModelerV2, WobbleSmoother } from './strokeModeler';
export { V2_BRUSH_PROFILES } from './profiles';
export {
  androidDpPerMsToMmPerSec,
  androidTiltToW3c,
  mmPerSecToAndroidDpPerMs,
  mmPerSecToWebPxPerMs,
  NullTrailPresenter,
  profileToBrushTipDescriptor,
  webPxPerMsToMmPerSec,
  w3cTiltToAndroid,
} from './platformAdapter';
export type { AndroidTiltOrientation } from './platformAdapter';
export type { BrushBehaviorSpec, BrushTipDescriptor, LowLatencyTrailPresenter, ModeledSample, V2BrushProfile, V2BuildOptions, V2OutlineResult } from './types';
