import { useSyncExternalStore } from 'react';
import type { DockTab } from './dockLayout';
import type { ResolvedStudyWorkspaceConfig } from './workspaceModel';
import { documentIdForTarget } from '../sync/syncClient';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { findGroup } from './dockLayout';
import { resolveDockTabTargetId, resolveStudyWorkspace, resourceForDockTab } from './workspaceModel';
import type { CanvasTargetId, InkDocument, WorkspaceResource } from '../types/ink';

export type FocusedResourceKind = WorkspaceResource['kind'] | 'empty';

export interface FocusedContext {
  workspaceId: string;
  rootDoc: InkDocument;
  groupId: string | null;
  tab: DockTab | null;
  resource: WorkspaceResource | null;
  ownerDoc: InkDocument | null;
  readerDoc: InkDocument | null;
  kind: FocusedResourceKind;
  targetId: CanvasTargetId | null;
  livePage: number | null;
  pageCount: number;
}

export type FocusedPages = Readonly<Record<string, number | undefined>>;

let currentPages: FocusedPages = {};
const pageListeners = new Set<() => void>();

export function setCurrentReaderPage(docId: string, page: number): void {
  if (!Number.isSafeInteger(page) || page < 1 || currentPages[docId] === page) return;
  currentPages = { ...currentPages, [docId]: page };
  for (const listener of pageListeners) listener();
}

export function useFocusedPages(): FocusedPages {
  return useSyncExternalStore((listener) => {
    pageListeners.add(listener);
    return () => pageListeners.delete(listener);
  }, () => currentPages, () => currentPages);
}

/** Resolve the active dock location and every document/canvas identity from the workspace model. */
export function resolveFocusedContext(
  rootDoc: InkDocument | null | undefined,
  documents: readonly InkDocument[],
  currentPageByDoc: FocusedPages = {},
): FocusedContext | null {
  if (!rootDoc || rootDoc.trashedAt !== null || rootDoc.parentWorkspaceId) return null;

  const workspace: ResolvedStudyWorkspaceConfig = resolveStudyWorkspace(rootDoc, documents);
  const group = findGroup(workspace.dockRoot, workspace.activeGroupId);
  const tab = group?.tabs.find(({ id }) => id === group.activeTabId) ?? null;
  if (!tab) {
    return {
      workspaceId: rootDoc.id, rootDoc, groupId: group?.id ?? null, tab: null,
      resource: null, ownerDoc: null, readerDoc: null, kind: 'empty', targetId: null,
      livePage: null, pageCount: 0,
    };
  }

  const resource = resourceForDockTab(tab, workspace) ?? null;
  const targetId = resolveDockTabTargetId(tab, workspace, documents, currentPageByDoc);
  const readerDoc = (tab.kind === 'pdf' || tab.kind === 'docx')
    ? documents.find(({ id, trashedAt }) => id === tab.docId && trashedAt === null) ?? null
    : null;
  const ownerId = readerDoc?.id ?? (targetId ? documentIdForTarget(targetId) : undefined);
  const ownerDoc = documents.find(({ id, trashedAt }) => id === ownerId && trashedAt === null) ??
    (tab.kind === 'canvas' && targetId?.startsWith('workspace-canvas:') ? rootDoc : null);
  const kind = tab.kind === 'companion-notes' ? 'companion' : tab.kind;
  const livePage = readerDoc ? currentPageByDoc[readerDoc.id] ?? readerDoc.readingState.page ?? 1 : null;
  const pageCount = readerDoc ? readerDoc.kind === 'pdf'
    ? resolveStudyWorkspacePageCount(readerDoc) : readerDoc.pageCount : 0;

  return {
    workspaceId: rootDoc.id, rootDoc, groupId: group?.id ?? null, tab,
    resource, ownerDoc, readerDoc, kind, targetId, livePage, pageCount,
  };
}

function resolveStudyWorkspacePageCount(document: InkDocument): number {
  if (document.kind !== 'pdf') return document.pageCount;
  return listPdfPages(document.pageCount, document.virtualPages, document.hiddenPages).length;
}
