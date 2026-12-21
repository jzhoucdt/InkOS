import { computePointsBBox, strokePaths } from '../engine/spatialIndex';
import { isClosedShape } from '../engine/shapeStroke';
import type { BBox, CanvasImage, CanvasPageFrame, DocRefCard, InkSelection, PdfClipCard, Stroke } from '../types/ink';

export function applyModifierSelection(currentIds: readonly string[], hitId: string | undefined, additive: boolean): string[] {
  if (!additive) return hitId ? [hitId] : [];
  if (!hitId) return [...currentIds];
  return currentIds.includes(hitId) ? currentIds.filter((id) => id !== hitId) : [...currentIds, hitId];
}

export function selectedElementIds({ strokes, notes, images, clips, docRefs = [], pageFrames }: InkSelection): string[] {
  return [...strokes, ...notes, ...images, ...clips, ...docRefs, ...pageFrames].map(({ id }) => id);
}
import type { SpatialAnchorTransform, TargetSpatialLink } from '../store/spatialLinks';
import { applyMatrix, boxCorners, getSelectionBounds, intersectsPolygon, objectCorners,
  polygonBoxIntersectionArea, type Matrix, type Point } from './geometry';

const backdropCoverageThreshold = 0.55;

function hasForeground({ strokes, notes }: Pick<InkSelection, 'strokes' | 'notes'>): boolean {
  return strokes.length > 0 || notes.length > 0;
}

export function isMixedSelection(selection: InkSelection): boolean {
  return hasForeground(selection) && (selection.images.length > 0 || selection.clips.length > 0 ||
    !!selection.docRefs?.length || selection.pageFrames.length > 0);
}

export function foregroundSelectionIds({ strokes, notes }: Pick<InkSelection, 'strokes' | 'notes'>): string[] {
  return [...strokes.map(({ id }) => id), ...notes.map(({ id }) => id)];
}

export const spatialAnchorSelectionId = ({ link, side }: TargetSpatialLink) => `spatial-anchor:${side}:${link.id}`;

export function areaSpatialAnchorIds(polygon: Point[], elementIds: readonly string[], anchors: readonly TargetSpatialLink[]): string[] {
  const elements = new Set(elementIds);
  return anchors.filter(({ localAnchor }) => {
    const boundIds = localAnchor.elementIds;
    if (boundIds?.length) {
      if (boundIds.some((id) => elements.has(id))) return true;
      if (elements.size > 0) return false;
    }
    const { bbox } = localAnchor;
    if (!intersectsPolygon(boxCorners(bbox), polygon, true)) return false;
    const area = (bbox.maxX - bbox.minX) * (bbox.maxY - bbox.minY);
    if (!(area > 0 && Number.isFinite(area))) return true;
    return polygonBoxIntersectionArea(polygon, bbox) / area >= backdropCoverageThreshold;
  }).map(spatialAnchorSelectionId);
}

export function getSpatialSelectionBounds(selection: InkSelection, anchors: readonly TargetSpatialLink[]): BBox | null {
  const inkBounds = getSelectionBounds(selection);
  const points = anchors.flatMap(({ localAnchor }) => boxCorners(localAnchor.bbox));
  if (inkBounds) points.push(...boxCorners(inkBounds));
  return points.length ? computePointsBBox(points) : null;
}

export function transformSpatialSelection(anchors: readonly TargetSpatialLink[], matrix: Matrix): SpatialAnchorTransform[] {
  return anchors.map(({ link, side, localAnchor }) => {
    const { bbox, badgeOffset } = localAnchor;
    return {
      linkId: link.id, side,
      bbox: computePointsBBox(boxCorners(bbox).map((point) => applyMatrix(point, matrix))),
      badgeOffset: badgeOffset && {
        dx: matrix.a * badgeOffset.dx + matrix.c * badgeOffset.dy,
        dy: matrix.b * badgeOffset.dx + matrix.d * badgeOffset.dy,
      },
    };
  });
}

type BackgroundCard = CanvasImage | CanvasPageFrame | PdfClipCard | DocRefCard;

export function backgroundCardsInPaintOrder({ images, clips, docRefs = [], pageFrames }: Omit<InkSelection, 'strokes' | 'notes'>): BackgroundCard[] {
  return [...[...pageFrames].sort((a, b) => a.z - b.z), ...images, ...clips, ...docRefs];
}

export function areaSelectionIds(polygon: Point[], region: BBox, candidates: readonly Stroke[],
  objects: Omit<InkSelection, 'strokes'>,
  { getCardLayerRank = () => 0 }: { getCardLayerRank?: (card: BackgroundCard) => number } = {}): string[] {
  const strokes = candidates.filter((stroke) => {
    const { shape } = stroke;
    const filled = !!shape && isClosedShape(shape) && (shape.fillMode !== 'stroke' || Boolean(shape.maskReveal));
    return strokePaths(stroke).some((path) => intersectsPolygon(path, polygon, filled));
  });
  const notes = objects.notes.filter((note) => intersectsPolygon(objectCorners(note), polygon, true));
  const intersectingCards = backgroundCardsInPaintOrder(objects).flatMap((card) => {
    const corners = objectCorners(card);
    const bounds = computePointsBBox(corners);
    const cardArea = (bounds.maxX - bounds.minX) * (bounds.maxY - bounds.minY);
    if (bounds.maxX < region.minX || bounds.minX > region.maxX || bounds.maxY < region.minY || bounds.minY > region.maxY ||
      !(cardArea > 0 && Number.isFinite(cardArea) && ('w' in card ? card.w > 0 && card.h > 0 : card.width > 0 && card.height > 0)) ||
      !intersectsPolygon(corners, polygon, true)) return [];
    return [{ card, coverageRatio: polygonBoxIntersectionArea(polygon, bounds) / cardArea }];
  });
  const coveredCards = intersectingCards.filter(({ coverageRatio }) => coverageRatio >= backdropCoverageThreshold);
  if (hasForeground({ strokes, notes }) || coveredCards.length) {
    return [...foregroundSelectionIds({ strokes, notes }), ...coveredCards.map(({ card }) => card.id)];
  }

  let topmost: BackgroundCard | undefined;
  let topRank = -Infinity;
  // Cards paint in collection order within each layer.
  for (const { card } of intersectingCards) {
    const rank = getCardLayerRank(card);
    if (rank >= topRank) {
      topmost = card;
      topRank = rank;
    }
  }
  return topmost ? [topmost.id] : [];
}
