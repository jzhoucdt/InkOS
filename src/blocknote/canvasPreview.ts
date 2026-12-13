import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { renderSpatialAnchorPreview } from '../store/spatialLinkPreview';
import { useInkStore } from '../store/useInkStore';
import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, CanvasTargetId, SpatialAnchor } from '../types/ink';
import type { BlockBounds } from './blockModel';

export function toBounds({ minX, minY, maxX, maxY }: BBox): BlockBounds {
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function toBBox({ x, y, width, height }: BlockBounds): BBox {
  return { minX: x, minY: y, maxX: x + width, maxY: y + height };
}

export function canvasAnchor(targetId: CanvasTargetId, bounds: BlockBounds): SpatialAnchor {
  return { targetId, docId: documentIdForTarget(targetId), kind: 'canvas-selection', bbox: toBBox(bounds) };
}

export async function canvasSnapshot(targetId: CanvasTargetId, bounds: BlockBounds) {
  const state = useInkStore.getState();
  const preview = await renderSpatialAnchorPreview(canvasAnchor(targetId, bounds), {
    collections: state, documents: state.documents, padding: 4,
  });
  return preview?.dataUrl;
}

export function useCanvasPreview(target: CanvasTargetId | undefined, bounds: BlockBounds) {
  const [preview, setPreview] = useState<string>();
  const contents = useInkStore(useShallow((state) => target ? [
    state.strokesByTarget[target], state.notesByTarget[target], state.imagesByTarget[target],
    state.clipsByTarget[target], state.docRefsByTarget[target], state.pageFramesByTarget[target],
  ] : []));
  useEffect(() => {
    if (!target) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void canvasSnapshot(target, bounds).then((url) => { if (current) setPreview(url); });
    }, 90);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [target, bounds, contents]);
  return target && preview;
}
