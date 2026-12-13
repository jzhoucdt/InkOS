import { useLayoutEffect, useRef } from 'react';
import { createCanvasImage } from '../canvas/clipboard';
import { documentIdForTarget } from '../sync/syncClient';
import type { BBox, CanvasTargetId, SpatialAnchor, WorkspaceResource } from '../types/ink';
import { randomUuid } from '../utils/randomUuid';
import { readCanvasCamera } from './canvasCameraStore';
import { addNamedCanvasToWorkspace } from './library';
import { formatSpatialAnchorLabel } from './spatialLinks';
import { useInkStore } from './useInkStore';
import {
  DEFAULT_GLOBAL_CANVAS_TITLE, getVisiblePanes, resolveCanvasTargetId, resolveDefaultWorkspaceCanvas, resolveStudyWorkspace,
} from './workspaceModel';

export interface ResourcePaneProps {
  workspaceId: string;
  paneId: string;
  resource: WorkspaceResource;
  readOnly?: boolean;
  getCanvasCenter?(target: CanvasTargetId): { x: number; y: number } | undefined;
}

type JumpHandler = (anchor: SpatialAnchor) => void;
const listeners = new Map<string, JumpHandler>();
const pending = new Map<string, { anchor: SpatialAnchor; timer: number }>();

/** A dock switch may finish before React mounts the destination. Only the latest jump per pane matters. */
export function dispatchResourceJump(workspaceId: string, paneId: string, anchor: SpatialAnchor) {
  const key = JSON.stringify([workspaceId, paneId, anchor.resourceId]);
  const handler = listeners.get(key);
  window.clearTimeout(pending.get(key)?.timer);
  if (handler) {
    pending.delete(key);
    handler(anchor);
  } else {
    pending.set(key, { anchor, timer: window.setTimeout(() => pending.delete(key), 15_000) });
  }
}

export function useResourceJump(workspaceId: string, paneId: string, resourceId: string, handler: JumpHandler) {
  const callback = useRef(handler);
  useLayoutEffect(() => { callback.current = handler; });
  useLayoutEffect(() => {
    const key = JSON.stringify([workspaceId, paneId, resourceId]);
    const receive = (anchor: SpatialAnchor) => callback.current(anchor);
    listeners.set(key, receive);
    queueMicrotask(() => {
      const jump = pending.get(key);
      if (jump && listeners.get(key) === receive) {
        window.clearTimeout(jump.timer);
        pending.delete(key);
        receive(jump.anchor);
      }
    });
    return () => { listeners.delete(key); };
  }, [workspaceId, paneId, resourceId]);
}

type ResourcePosition =
  | { kind: 'video-timestamp'; timestampSec: number }
  | { kind: 'image-region'; bbox: BBox }
  | { kind: 'web-anchor'; url: string; timestampSec?: number; scrollY?: number };

export async function captureResourceAnchor(
  workspaceId: string, resource: WorkspaceResource, position: ResourcePosition, image?: Blob,
  getCanvasCenter?: ResourcePaneProps['getCanvasCenter'],
): Promise<void> {
  const { documents } = useInkStore.getState();
  const root = documents.find((doc) => doc.id === workspaceId && doc.trashedAt === null);
  if (!root) throw new Error('工作区不可用');
  const config = resolveStudyWorkspace(root, documents);
  const visible = new Set(getVisiblePanes(config).map(({ resourceId }) => resourceId));
  const canvas = config.resources.find((item) => item.kind === 'canvas' && visible.has(item.id))
    ?? resolveDefaultWorkspaceCanvas(config.resources, workspaceId)
    ?? config.resources.find(({ kind }) => kind === 'canvas')
    ?? await addNamedCanvasToWorkspace(workspaceId, DEFAULT_GLOBAL_CANVAS_TITLE);
  const targetId = resolveCanvasTargetId(canvas);
  if (!targetId) throw new Error('目标画布不可用');
  const owner = documentIdForTarget(targetId);
  const camera = readCanvasCamera(targetId, documents.find(({ id }) => id === owner));
  const center = getCanvasCenter?.(targetId) ?? { x: (340 - camera.x) / camera.zoom, y: (220 - camera.y) / camera.zoom };
  const to: SpatialAnchor = {
    docId: workspaceId, targetId: `doc:${workspaceId}`, resourceId: resource.id,
    bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, ...position,
  };
  const label = formatSpatialAnchorLabel(to, [resource], documents);
  const now = Date.now();
  const card = image ? await createCanvasImage(image, targetId, center) : {
    id: randomUuid(), targetId, x: center.x - 120, y: center.y - 36, width: 240, height: 72,
    content: label === resource.label ? label : resource.label + '\n' + label,
    collapsed: false, createdAt: now, updatedAt: now,
  };
  const state = useInkStore.getState();
  const previous = state.spatialLinks.filter(({ from, to }) => from.targetId === targetId && to.resourceId);
  for (const { from: { bbox } } of previous.sort((a, b) => a.from.bbox.minY - b.from.bbox.minY)) {
    if (card.x < bbox.maxX && card.x + card.width > bbox.minX && card.y < bbox.maxY && card.y + card.height > bbox.minY) {
      card.y = bbox.maxY + 24;
    }
  }
  const { x, y, width, height } = card;
  const added = state.addResourceCard(card, {
    id: randomUuid(), kind: 'link', workspaceId, label, createdAt: now, to,
    from: { docId: owner, targetId, kind: 'content' in card ? 'note' : 'canvas-selection', elementIds: [card.id],
      bbox: { minX: x, minY: y, maxX: x + width, maxY: y + height } },
  });
  if (!added) throw new Error('无法插入，请检查目标图层');
}
