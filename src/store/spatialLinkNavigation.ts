import { inkDb } from '../db/inkDb';
import { openDockTarget, openTab } from './library';
import {
  createDocRefSpatialLink, getDocRefBacklinks, isDocRefSpatialLink, resourceForDocumentReference,
} from './spatialLinks';
import { useInkStore } from './useInkStore';
import { resolveStudyWorkspace, workspaceTargetFilter } from './workspaceModel';
import { documentIdForTarget } from '../sync/syncClient';
import type { SpatialAnchor } from '../types/ink';
import { dispatchResourceJump } from './resourceAnchors';

export async function openResourceAnchor(workspaceId: string, anchor: SpatialAnchor, sourcePaneId?: string, popoutId?: string) {
  const { resourceId } = anchor;
  if (!resourceId) return false;
  const paneId = popoutId ?? await openDockTarget(workspaceId, anchor.targetId, sourcePaneId, { resourceId });
  if (!paneId) return false;
  dispatchResourceJump(workspaceId, paneId, anchor);
  return true;
}

export function documentReferenceWorkspace(docId: string, currentWorkspaceId?: string): string | undefined {
  const { documents } = useInkStore.getState();
  const target = documents.find((doc) => doc.id === docId && doc.trashedAt === null);
  if (!target) return;
  const current = documents.find((doc) => doc.id === currentWorkspaceId && doc.trashedAt === null);
  if (current && resourceForDocumentReference(docId, resolveStudyWorkspace(current, documents).resources)) return current.id;
  const ownerId = target.parentWorkspaceId ?? target.id;
  if (documents.some((doc) => doc.id === ownerId && doc.trashedAt === null)) return ownerId;
}

export async function openDocumentReference(docId: string, currentWorkspaceId?: string, sourcePaneId?: string): Promise<boolean> {
  const workspaceId = documentReferenceWorkspace(docId, currentWorkspaceId);
  if (!workspaceId) return false;
  const opened = await openDockTarget(workspaceId, `doc:${docId}`, workspaceId === currentWorkspaceId ? sourcePaneId : undefined);
  if (!opened) return false;
  if (useInkStore.getState().activeTabId !== workspaceId && workspaceId !== currentWorkspaceId) openTab(workspaceId);
  return true;
}

export async function readDocRefBacklinks(docId: string) {
  await useInkStore.getState().flushPersistence();
  const { documents, spatialLinks } = useInkStore.getState();
  const docsById = new Map(documents.filter((doc) => doc.trashedAt === null).map((doc) => [doc.id, doc]));
  const cards = await inkDb.docRefs.where('docId').equals(docId).toArray();
  const links = cards.flatMap((card) => {
    const owner = docsById.get(documentIdForTarget(card.targetId));
    const workspaceId = owner?.parentWorkspaceId ?? owner?.id;
    return workspaceId && docsById.has(workspaceId) ? [createDocRefSpatialLink(workspaceId, card)] : [];
  });
  const otherLinks = getDocRefBacklinks(spatialLinks, docId)
    .filter(({ link }) => !isDocRefSpatialLink(link) && docsById.has(link.workspaceId));
  return [...getDocRefBacklinks(links, docId), ...otherLinks]
    .filter(({ link }) => {
      const root = docsById.get(link.workspaceId);
      return !root?.workspace || workspaceTargetFilter(resolveStudyWorkspace(root, documents))(link.from);
    })
    .sort((a, b) => b.link.createdAt - a.link.createdAt);
}
