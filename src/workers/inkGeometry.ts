import { assignDirtyClusters } from '../engine/cluster';
import { decimatePointsForZoom } from '../engine/lod';
import { appendSmoothedPoints, buildStrokeOutline, isWritingBrush, rulerSmoothingThreshold, smoothPoints } from '../engine/pressure';
import { buildStrokeOutlineV2, shouldUseInkEngineV2 } from '../engine/v2';
import type { V2BuildOptions } from '../engine/v2/types';
import type { Stroke, StrokePoint } from '../types/ink';

type ClusterStroke = Pick<Stroke, 'bbox' | 'targetId' | 'cluster_id'>;

export interface PreparedCenterlinePart {
  points: StrokePoint[];
  startsPath: boolean;
  endsPath: boolean;
}

export interface PreparedStrokeGeometry {
  points?: StrokePoint[];
  outline?: number[][];
  outlineMode?: 'midpoint-quadratic' | 'polyline';
  centerline?: StrokePoint[];
  centerlineParts?: PreparedCenterlinePart[];
}

export interface PrepareStrokeOptions {
  isFinal?: boolean;
  previewLegacyWithV2?: boolean;
  modelSamples?: V2BuildOptions['modelSamples'];
}

export function prepareStrokeGeometry(stroke: Stroke, zoom: number, options?: PrepareStrokeOptions,
  previous?: PreparedStrokeGeometry): PreparedStrokeGeometry {
  const { points, brush, snappedShape, shape } = stroke;
  if (shape || snappedShape || !points.length) return {};
  if (shouldUseInkEngineV2(stroke, options?.previewLegacyWithV2)) {
    return buildStrokeOutlineV2(points, brush, stroke.pressureGamma ?? 1, {
      pointerType: stroke.pointerType,
      isFinal: options?.isFinal,
      modelSamples: options?.modelSamples,
    });
  }

  // Keep every raw corner at zero and preserve the original arc length and pressure in ruler mode.
  const smoothing = brush.smoothing;
  const centerline = brush.kind === 'engineering' || brush.kind === 'neon';
  const adaptive = !centerline && isWritingBrush(brush.kind);
  const samples = smoothing > 0 && smoothing < rulerSmoothingThreshold ? decimatePointsForZoom(points, zoom) : points;
  const smoothed = previous?.points && previous.points.length < points.length && zoom >= .75 &&
    smoothing > 0 && smoothing <= .75 ? appendSmoothedPoints(points, smoothing, previous.points, adaptive) :
    smoothPoints(samples, smoothing, stroke.rulerSnap, adaptive);
  const geometry: PreparedStrokeGeometry = samples !== points || smoothing > 0 ? { points: smoothed } : {};
  if (centerline) geometry.centerline = smoothed;
  else geometry.outline = buildStrokeOutline(smoothed, brush, stroke.pressureGamma ?? 1, {
    pointerType: stroke.pointerType,
    pressureSamples: points,
    isFinal: options?.isFinal,
  });
  return geometry;
}

export type GeometryRequest =
  | { kind: 'prepare'; strokes: readonly Stroke[]; zoom: number; options?: PrepareStrokeOptions }
  | { kind: 'cluster'; strokes: readonly ClusterStroke[]; proximityThreshold?: number };

export type GeometryResponse =
  | { kind: 'prepare'; geometry: PreparedStrokeGeometry[] }
  | { kind: 'cluster'; clusterIds: Stroke['cluster_id'][] }
  | { kind: 'error' };

export function performGeometryRequest(request: GeometryRequest): GeometryResponse {
  if (request.kind === 'prepare') {
    return { kind: 'prepare', geometry: request.strokes.map((stroke) => prepareStrokeGeometry(stroke, request.zoom, request.options)) };
  }
  const clusterIds = assignDirtyClusters(request.strokes, request.proximityThreshold).map((stroke) => stroke.cluster_id);
  return { kind: 'cluster', clusterIds };
}
