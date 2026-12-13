import { createContext, useContext } from 'react';
import type { CanvasTargetId, InkDocument, SpatialAnchor, SpatialLink, WorkspaceResource } from '../types/ink';

/**
 * Workspace-level spatial-link wiring, provided by `StudyWorkspaceView` so deep surfaces
 * (canvases, PDF pages) can render badges and take part in 2-step linking without prop drilling.
 * Surfaces outside a study workspace see `null` and render no link UI.
 */
export interface SpatialLinkContextValue {
  workspaceId: string;
  resources: WorkspaceResource[];
  allDocs: InkDocument[];
  jumpToAnchor?(anchor: SpatialAnchor, sourcePaneId?: string): Promise<void>;
  /** Badge click: push history, resolve the destination pane and jump with a soft pulse. */
  jumpToLink(link: SpatialLink, remoteAnchor: SpatialAnchor, fromTargetId: CanvasTargetId): void;
  /** A PDF region or canvas rect picked while linking: starts a draft, or completes the active one. */
  linkRegion(anchor: SpatialAnchor, suggestedLabel: string): void;
}

export const SpatialLinkContext = createContext<SpatialLinkContextValue | null>(null);

export function useSpatialLinkContext(): SpatialLinkContextValue | null {
  return useContext(SpatialLinkContext);
}

/** Default region (target units) for a single click while picking a link target. */
export function regionAroundPoint(x: number, y: number, width: number, height: number) {
  return { minX: x - width / 2, minY: y - height / 2, maxX: x + width / 2, maxY: y + height / 2 };
}
