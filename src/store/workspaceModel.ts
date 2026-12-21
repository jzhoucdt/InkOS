import { listPdfPages } from '../pdf/pdfPageOrder';
import { documentIdForTarget } from '../sync/syncClient';
import type {
  CanvasTargetId, ExternalFileOrigin, ExternalFolderMount, InkDocument, MultiPaneLayoutPreset, MultiPaneRatios, StudyWorkspaceConfig,
  WorkspacePaneSlot, WorkspaceResource, WorkspaceResourceGroup,
} from '../types/ink';
import {
  activateTab, closeTab, createDockGroup, DOCK_PRESET_GROUP_COUNTS, findGroup, getDockLayoutPreset, isDockNode, layoutDockGroups,
  followDockReader, listAllGroups, listAllTabs, normalizeDockSizes, openTabInGroup, sameDockTab,
  type DockDirection, type DockLayoutPreset, type DockNode, type DockTab,
} from './dockLayout';

export { mediaFileKind } from '../utils/mediaFiles';

export type ResolvedStudyWorkspaceConfig = StudyWorkspaceConfig & { dockRoot: DockNode; activeGroupId: string };

export const DEFAULT_GLOBAL_CANVAS_TITLE = '全局画布';

export function resolveCanvasTargetId(resource: WorkspaceResource | undefined): CanvasTargetId | null {
  return resource?.kind === 'canvas' ? resource.legacyTargetId ?? resource.targetId ?? null : null;
}

export function resolveBoardCanvasTarget(document: InkDocument): CanvasTargetId {
  const resource = document.workspace?.resources.find(({ id }) => id === document.id);
  return resolveCanvasTargetId(resource) ?? `board:${document.id}`;
}

export const DEFAULT_MULTI_PANE_RATIOS: MultiPaneRatios = {
  'split-2': [0.54, 0.46],
  'split-3-t': { leftWidth: 0.48, leftTopHeight: 0.5 },
  'split-3-col': [0.34, 0.33, 0.33],
};

export function isTopLevelWorkspace(doc: InkDocument): boolean {
  return !doc.parentWorkspaceId;
}

export function extractShortLabel(filename: string): string {
  return filename.trim().replace(/\.(pdf|pptx?|docx|inkos)$/i, '').trim();
}

export function visiblePaneCount(layout: MultiPaneLayoutPreset): 1 | 2 | 3 {
  if (layout === 'single') return 1;
  return layout === 'split-2' ? 2 : 3;
}

export function getVisiblePanes(config: StudyWorkspaceConfig): WorkspacePaneSlot[] {
  if (config.dockRoot) {
    const ids = new Set(listAllGroups(config.dockRoot).map(({ id }) => id));
    return config.panes.filter(({ paneId }) => ids.has(paneId));
  }
  return config.panes.slice(0, visiblePaneCount(config.layout));
}

export function isDocumentResource(resource: WorkspaceResource | undefined): resource is WorkspaceResource & { kind: 'pdf' | 'docx' } {
  return resource?.kind === 'pdf' || resource?.kind === 'docx';
}

function resourceForDocument(doc: InkDocument): WorkspaceResource {
  const label = extractShortLabel(doc.title) || doc.title;
  if (doc.kind === 'board') {
    return { id: doc.id, kind: 'canvas', targetId: `board:${doc.id}`, label, sourceType: 'canvas', createdAt: doc.createdAt };
  }
  return { id: doc.id, kind: doc.kind, docId: doc.id, label, sourceType: doc.kind, createdAt: doc.createdAt };
}

export function createNamedCanvasResource(workspaceId: string, label: string, createdAt = Date.now(), id: string = crypto.randomUUID()): WorkspaceResource {
  return { id, kind: 'canvas', targetId: `workspace-canvas:${workspaceId}:${id}`, label: label.trim() || DEFAULT_GLOBAL_CANVAS_TITLE, sourceType: 'canvas', createdAt };
}

function normalizeRatios(ratios?: MultiPaneRatios): MultiPaneRatios {
  function normalizeTuple<T extends number[]>(values: T | undefined, defaults: T): T {
    if (!Array.isArray(values) || values.length !== defaults.length || values.some((value) => !Number.isFinite(value) || value <= 0)) {
      return [...defaults] as T;
    }
    const sum = values.reduce((total, value) => total + value, 0);
    if (!Number.isFinite(sum)) return [...defaults] as T;
    return values.map((value) => Math.abs(sum - 1) < 1e-9 ? value : value / sum) as T;
  }

  function fraction(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && value > 0 && value < 1 ? value : fallback;
  }

  const t = ratios?.['split-3-t'];
  const defaults = DEFAULT_MULTI_PANE_RATIOS;
  return {
    'split-2': normalizeTuple(ratios?.['split-2'], defaults['split-2']),
    'split-3-t': {
      leftWidth: fraction(t?.leftWidth, defaults['split-3-t'].leftWidth),
      leftTopHeight: fraction(t?.leftTopHeight, defaults['split-3-t'].leftTopHeight),
    },
    'split-3-col': normalizeTuple(ratios?.['split-3-col'], defaults['split-3-col']),
  };
}

function inferWorkspaceId(resources: readonly WorkspaceResource[]): string {
  const canvas = resources.find(({ targetId }) => targetId?.startsWith('workspace-canvas:'))?.targetId;
  if (canvas) return canvas.split(':')[1];
  const companion = resources.find(({ kind, id }) => kind === 'companion' && id.startsWith('companion:'));
  if (companion) return companion.id.slice('companion:'.length);
  const root = resources[0];
  const target = resolveCanvasTargetId(root);
  return root?.docId ?? (target ? documentIdForTarget(target) : root?.id) ?? 'workspace';
}

function documentResourceId(resource: WorkspaceResource): string {
  return resource.docId ?? resource.id;
}

function repairFocus(config: StudyWorkspaceConfig, count: number = visiblePaneCount(config.layout)): StudyWorkspaceConfig {
  const visible = config.panes.slice(0, count);
  const focusedPane = visible.find(({ paneId }) => paneId === config.focusedPaneId) ?? visible[0];
  const resource = config.resources.find(({ id }) => id === focusedPane?.resourceId);
  const docs = config.resources.filter(isDocumentResource);
  const lastDoc = docs.find((item) => documentResourceId(item) === config.focusedDocId);
  const firstVisibleDoc = visible.map(({ resourceId }) => docs.find(({ id }) => id === resourceId)).find(isDocumentResource);
  const focusedDoc = isDocumentResource(resource) ? resource : lastDoc ?? firstVisibleDoc ?? docs[0];
  return { ...config, focusedPaneId: focusedPane?.paneId ?? 'p0', focusedDocId: focusedDoc ? documentResourceId(focusedDoc) : null };
}

function repairPaneResources(
  config: StudyWorkspaceConfig, workspaceId?: string, createId?: () => string, count: number = visiblePaneCount(config.layout),
): StudyWorkspaceConfig {
  const resources = [...config.resources];
  const paneIds = new Set<string>();
  const panes = config.panes.filter(({ paneId }) => {
    if (!paneId || paneIds.has(paneId)) return false;
    paneIds.add(paneId);
    return true;
  });
  const resourceIds = new Set(resources.map(({ id }) => id));
  const visibleResourceIds = new Set(panes.slice(0, count).map(({ resourceId }) => resourceId).filter((id) => resourceIds.has(id)));

  for (let index = 0; index < count; index++) {
    if (resourceIds.has(panes[index]?.resourceId)) continue;
    let resource = resources.find(({ id }) => !visibleResourceIds.has(id));
    if (!resource && !createId) continue;
    if (!resource) {
      let sequence = 1;
      while (resourceIds.has(`auto-canvas-${sequence}`)) sequence++;
      resource = createNamedCanvasResource(workspaceId ?? inferWorkspaceId(resources), DEFAULT_GLOBAL_CANVAS_TITLE,
        resources[0]?.createdAt ?? 0, createId?.() ?? `auto-canvas-${sequence}`);
      resources.push(resource);
      resourceIds.add(resource.id);
    }
    let paneSequence = index;
    while (paneIds.has(`p${paneSequence}`)) paneSequence++;
    const paneId = panes[index]?.paneId ?? `p${paneSequence}`;
    paneIds.add(paneId);
    panes[index] = { paneId, resourceId: resource.id };
    visibleResourceIds.add(resource.id);
  }

  const canvasIds = new Set(resources.filter(({ kind }) => kind === 'canvas').map(({ id }) => id));
  const repaired = panes.filter(({ resourceId }) => resourceIds.has(resourceId)).map((pane) =>
    pane.activeCanvasResourceId && !canvasIds.has(pane.activeCanvasResourceId)
      ? { ...pane, activeCanvasResourceId: undefined }
      : pane);
  return repairFocus({ ...config, resources, panes: repaired }, count);
}

// Accept documentId from ACL nodes as well as the workspace model's docId.
export function filterAuthorizedResources<T extends { id: string; docId?: string; documentId?: string }>(
  resources: readonly T[], allowedIds?: ReadonlySet<string> | null,
): T[] {
  if (allowedIds == null) return resources.slice();
  return resources.filter(({ id, documentId, docId }) => allowedIds.has(id)
    || (documentId != null && allowedIds.has(documentId)) || (docId != null && allowedIds.has(docId)));
}

export function getDockResources(config: StudyWorkspaceConfig): WorkspaceResource[] {
  const seen = new Set<string>();
  return config.resources.filter((resource) => {
    const key = resource.kind === 'companion' ? 'companion'
      : isDocumentResource(resource) ? `${resource.kind}:${documentResourceId(resource)}`
      : resolveCanvasTargetId(resource) ?? `${resource.kind}:${resource.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function dockTabForResource(resource: WorkspaceResource, config: StudyWorkspaceConfig, docId?: string): DockTab {
  if (resource.kind === 'video' || resource.kind === 'image' || resource.kind === 'web' || resource.kind === 'blockdoc') {
    return { id: resource.id, kind: resource.kind, resourceId: resource.id, title: resource.label };
  }
  if (isDocumentResource(resource)) {
    return { id: resource.id, kind: resource.kind, docId: documentResourceId(resource), title: resource.label };
  }
  if (resource.kind === 'companion') {
    const documents = config.resources.filter(isDocumentResource);
    const document = documents.find((item) => documentResourceId(item) === config.focusedDocId) ?? documents[0];
    const owner = docId ?? resource.docId ?? (document && documentResourceId(document));
    return { id: owner ? `companion:${owner}` : resource.id, kind: 'companion-notes', docId: owner ?? undefined, followMode: 'follow', scope: 'page' };
  }
  return { id: resource.id, kind: 'canvas', canvasId: resource.id, title: resource.label };
}

export function resourceForDockTab(tab: DockTab, config: StudyWorkspaceConfig): WorkspaceResource | undefined {
  if (tab.resourceId) return config.resources.find(({ id, kind }) => id === tab.resourceId && kind === tab.kind);
  if (tab.kind === 'canvas') return config.resources.find(({ id, kind }) => kind === 'canvas' && id === tab.canvasId);
  if (tab.kind === 'companion-notes') return config.resources.find(({ kind }) => kind === 'companion');
  return config.resources.find((resource) => resource.kind === tab.kind && documentResourceId(resource) === tab.docId);
}

/** Restrict the view only. Never save this reduced layout over the owner's workspace. */
export function authorizedWorkspaceView(config: ResolvedStudyWorkspaceConfig, allowedIds?: ReadonlySet<string> | null) {
  if (allowedIds == null) return config;
  const resources = filterAuthorizedResources(config.resources, allowedIds);
  const visible = { ...config, resources };
  const documentIds = new Set(resources.filter(isDocumentResource).map(documentResourceId));
  let root = config.dockRoot;
  for (const group of listAllGroups(root)) {
    for (const tab of group.tabs) {
      if (!resourceForDockTab(tab, visible) || (tab.kind === 'companion-notes' && tab.docId && !documentIds.has(tab.docId))) {
        root = closeTab(root, group.id, tab.id);
      }
    }
  }
  return withDockLayout(visible, root);
}

function legacyLayout(preset: DockLayoutPreset): MultiPaneLayoutPreset {
  if (preset === 't-3') return 'split-3-t';
  if (preset === 'cols-3' || preset === 'grid-2x2') return 'split-3-col';
  return preset;
}

function legacyDockPreset(layout: string): DockLayoutPreset {
  switch (layout) {
    case 'split-2':
    case 'split-horizontal':
    case 'split-vertical': return 'split-2';
    case 'split-3-t':
    case 't-3':
    case 'triple': return 't-3';
    case 'split-3-col':
    case 'cols-3': return 'cols-3';
    case 'grid-2x2':
    case 'quad': return 'grid-2x2';
    default: return 'single';
  }
}

function legacyPaneTabs(pane: WorkspacePaneSlot, config: StudyWorkspaceConfig): DockTab[] {
  const resource = config.resources.find(({ id }) => id === pane.resourceId);
  if (!resource) return [];
  const pin = pane.pinnedPage;
  const tab = dockTabForResource(resource, config, pin?.docId ?? pane.companionDocId);
  if (tab.kind !== 'companion-notes' || resource.kind !== 'companion') return [tab];
  if (pin) {
    tab.followMode = 'pinned';
    tab.pinnedPage = pin.pageId;
    tab.pinnedPageNumber = pin.pageNumber;
  }
  const linkedCanvas = pane.activeCanvasResourceId
    ? config.resources.find(({ id, kind }) => id === pane.activeCanvasResourceId && kind === 'canvas')
    : pane.companionMode === 'canvas' ? config.resources.find(({ kind }) => kind === 'canvas') : undefined;
  if (!linkedCanvas) return [tab];
  const linked = dockTabForResource(linkedCanvas, config);
  return pane.companionMode === 'canvas' ? [linked, tab] : [tab, linked];
}

function withLegacyDock(
  config: StudyWorkspaceConfig, preset = legacyDockPreset(config.layout), direction: DockDirection = 'horizontal', preserveHidden = true,
): ResolvedStudyWorkspaceConfig {
  const count = DOCK_PRESET_GROUP_COUNTS[preset];
  const usedTabIds = new Set<string>();
  const usedNodeIds = new Set(config.panes.map(({ paneId }) => paneId));
  function uniqueId(base: string, ids: Set<string>): string {
    let id = base;
    for (let index = 2; ids.has(id); index++) id = `${base}-${index}`;
    ids.add(id);
    return id;
  }
  const tabsForPane = (pane: WorkspacePaneSlot) => legacyPaneTabs(pane, config).map((tab) => {
    const id = uniqueId(tab.id, usedTabIds);
    return id === tab.id ? tab : { ...tab, id };
  });
  const groups = Array.from({ length: count }, (_, index) => {
    const pane = config.panes[index];
    return createDockGroup(pane?.paneId ?? uniqueId(`p${index}`, usedNodeIds), pane ? tabsForPane(pane) : []);
  });
  if (preserveHidden) {
    const last = groups[count - 1];
    const tabs = [...last.tabs];
    for (const tab of config.panes.slice(count).flatMap(tabsForPane)) {
      const existing = tabs.findIndex((candidate) => sameDockTab(candidate, tab));
      if (existing < 0) tabs.push(tab);
      else if (tab.kind === 'companion-notes' && tab.followMode === 'pinned' && tabs[existing].followMode !== 'pinned') {
        tabs[existing] = { ...tabs[existing], followMode: 'pinned', pinnedPage: tab.pinnedPage, pinnedPageNumber: tab.pinnedPageNumber };
      }
    }
    groups[count - 1] = { ...last, tabs };
  }
  const dockRoot = layoutDockGroups(groups, preset, () => uniqueId('dock-split', usedNodeIds), direction);
  if (dockRoot.type === 'split') {
    if (preset === 'split-2') dockRoot.sizes = normalizeDockSizes(config.ratios['split-2'], 2);
    if (preset === 'cols-3') dockRoot.sizes = normalizeDockSizes(config.ratios['split-3-col'], 3);
    if (preset === 't-3') {
      const { leftWidth, leftTopHeight } = config.ratios['split-3-t'];
      dockRoot.sizes = normalizeDockSizes([leftWidth, 1 - leftWidth], 2);
      const left = dockRoot.children[0];
      if (left.type === 'split') left.sizes = normalizeDockSizes([leftTopHeight, 1 - leftTopHeight], 2);
    }
  }
  return { ...config, dockRoot, activeGroupId: findGroup(dockRoot, config.focusedPaneId)?.id ?? groups[0].id, dockPreset: preset };
}

export function withDockLayout(
  config: StudyWorkspaceConfig, dockRoot: DockNode, requestedGroupId?: string, preset?: DockLayoutPreset,
): ResolvedStudyWorkspaceConfig {
  const groups = listAllGroups(dockRoot);
  const group = groups.find(({ id }) => id === (requestedGroupId ?? config.activeGroupId)) ?? groups[0];
  const dockPreset = preset ?? getDockLayoutPreset(dockRoot);
  const layout = dockPreset ? legacyLayout(dockPreset)
    : groups.length === 1 ? 'single' : groups.length === 2 ? 'split-2' : 'split-3-col';
  const active = group.tabs.find(({ id }) => id === group.activeTabId);
  const docs = config.resources.filter(isDocumentResource);
  const visibleReaders = groups.flatMap((entry) => {
    const tab = entry.tabs.find(({ id }) => id === entry.activeTabId);
    return (tab?.kind === 'pdf' || tab?.kind === 'docx') && tab.docId ? [tab.docId] : [];
  });
  const readerId = active?.kind === 'pdf' || active?.kind === 'docx' ? active.docId
    : visibleReaders.find((id) => id === config.focusedDocId) ?? visibleReaders[0];
  const focusedDocId = readerId ?? active?.docId ?? config.focusedDocId;
  const boundRoot = readerId ? followDockReader(dockRoot, readerId) : dockRoot;
  const panes = (boundRoot === dockRoot ? groups : listAllGroups(boundRoot)).flatMap((entry): WorkspacePaneSlot[] => {
    const tab = entry.tabs.find(({ id }) => id === entry.activeTabId);
    const resource = tab && resourceForDockTab(tab, config);
    if (!tab || !resource) return [];
    const pane = { paneId: entry.id, resourceId: resource.id };
    if (tab.kind !== 'companion-notes') return [pane];
    const pinnedPage = tab.followMode === 'pinned' && tab.docId && tab.pinnedPage
      ? { docId: tab.docId, pageId: tab.pinnedPage, pageNumber: tab.pinnedPageNumber ?? tab.pinnedPage } : null;
    return [{ ...pane, companionDocId: tab.docId, companionScope: 'page', pinnedPage, companionMode: 'page' }];
  });
  const ratios = { ...config.ratios };
  if (dockRoot.type === 'split') {
    if (dockPreset === 'split-2' && dockRoot.sizes.length === 2) ratios['split-2'] = [dockRoot.sizes[0] / 100, dockRoot.sizes[1] / 100];
    if (dockPreset === 'cols-3' && dockRoot.sizes.length === 3) ratios['split-3-col'] = [
      dockRoot.sizes[0] / 100, dockRoot.sizes[1] / 100, dockRoot.sizes[2] / 100,
    ];
    const first = dockRoot.children[0];
    if (dockPreset === 't-3' && first?.type === 'split') ratios['split-3-t'] = {
      leftWidth: dockRoot.sizes[0] / 100, leftTopHeight: first.sizes[0] / 100,
    };
  }
  return { ...config, dockRoot: boundRoot, activeGroupId: group.id, dockPreset, layout, ratios, panes,
    focusedPaneId: group.id, focusedDocId: docs.some((resource) => documentResourceId(resource) === focusedDocId)
      ? focusedDocId : docs[0] ? documentResourceId(docs[0]) : null };
}

function repairDockNode(node: DockNode): DockNode {
  if (node.type === 'group') {
    const activeTabId = node.tabs.some(({ id }) => id === node.activeTabId) ? node.activeTabId : node.tabs[0]?.id ?? null;
    return activeTabId === node.activeTabId ? node : { ...node, activeTabId };
  }
  const children = node.children.map(repairDockNode);
  const normalized = normalizeDockSizes(node.sizes, children.length);
  const sizes = normalized.every((value, index) => Math.abs(node.sizes[index] - value) < 1e-9) ? node.sizes : normalized;
  return sizes === node.sizes && children.every((child, index) => child === node.children[index]) ? node : { ...node, children, sizes };
}

function ensureCompanionResource(config: StudyWorkspaceConfig, workspaceId: string, createdAt: number): StudyWorkspaceConfig {
  if (config.mode === 'quick-pdf') {
    const singlePdf = config.resources.length === 1 && config.resources[0].kind === 'pdf';
    if (singlePdf && !config.groups?.length && config.layout === 'single') return config;
    config = { ...config, mode: 'workspace' };
  }
  if (!config.resources.some(isDocumentResource) && config.resources.some(({ kind }) => kind === 'companion')) {
    return { ...config, resources: config.resources.filter(({ kind }) => kind !== 'companion') };
  }
  if (!config.resources.some(isDocumentResource) || config.resources.some(({ kind }) => kind === 'companion')) return config;
  return { ...config, resources: [...config.resources,
    { id: `companion:${workspaceId}`, kind: 'companion', label: '随页笔记', sourceType: 'companion', createdAt }] };
}

export function resolveDefaultWorkspaceCanvas(resources: readonly WorkspaceResource[], workspaceId: string): WorkspaceResource | undefined {
  return resources.find(({ kind, id }) => kind === 'canvas' && (id === `canvas:${workspaceId}` || id === workspaceId))
    ?? resources.find(({ kind, label }) => kind === 'canvas' && label === DEFAULT_GLOBAL_CANVAS_TITLE);
}

function legacyCanvas(resources: readonly WorkspaceResource[], docId: string): WorkspaceResource | undefined {
  return resources.find((resource) => resolveCanvasTargetId(resource) === `pdf-scratch-doc:${docId}`);
}

/** Resolve saved layouts and expose legacy scratchpads using their existing storage keys. */
export function promoteLegacyDocumentScratchpads(
  config: StudyWorkspaceConfig, rootDoc: InkDocument, childDocs: readonly InkDocument[], contentTargets: ReadonlySet<CanvasTargetId>,
): ResolvedStudyWorkspaceConfig {
  return resolveStudyWorkspace({ ...rootDoc, workspace: config }, childDocs, contentTargets);
}

function prepareWorkspaceCanvases(config: StudyWorkspaceConfig, rootDoc: InkDocument, childDocs: readonly InkDocument[]) {
  const canvasesToOpen: WorkspaceResource[] = [];
  const resources = config.resources.map((resource) => {
    if (resource.kind !== 'canvas') return resource;
    const isOldDefault = resource.id === `canvas:${rootDoc.id}`
      && resource.targetId === `pdf-scratch-doc:${rootDoc.id}` && resource.label === '专题画布';
    const canvas = isOldDefault || !resource.label?.trim() ? { ...resource, label: DEFAULT_GLOBAL_CANVAS_TITLE } : resource;
    if (isOldDefault) canvasesToOpen.push(canvas);
    return canvas;
  });
  const primary = resolveDefaultWorkspaceCanvas(resources, rootDoc.id);

  const panes = config.panes ?? [];
  const dockRoot = isDockNode(config.dockRoot) ? config.dockRoot : undefined;
  function docForPane(pane: WorkspacePaneSlot): string {
    const target = resolveCanvasTargetId(resources.find(({ id }) => id === pane.activeCanvasResourceId));
    const owner = target?.startsWith('pdf-scratch-doc:') ? documentIdForTarget(target) : undefined;
    return pane.companionDocId ?? owner ?? pane.pinnedPage?.docId ?? config.focusedDocId ?? rootDoc.id;
  }
  const docForTab = (tab: DockTab) => tab.docId ?? config.focusedDocId ?? rootDoc.id;
  const requested = new Set([
    ...panes.filter(({ companionScope }) => companionScope === 'doc').map(docForPane),
    ...(dockRoot ? listAllTabs(dockRoot).filter((tab) => tab.kind === 'companion-notes' && tab.scope === 'doc').map(docForTab) : []),
  ]);
  const docs = new Map([rootDoc, ...childDocs].map((doc) => [doc.id, doc]));
  const legacyDocIds = new Set([...docs.values()].filter((doc) => doc.trashedAt === null).map((doc) => doc.id));
  for (const id of requested) legacyDocIds.add(id);
  for (const target of config.removedLegacyTargets ?? []) legacyDocIds.delete(documentIdForTarget(target));
  return { resources, primary, canvasesToOpen, panes, dockRoot, docForPane, docForTab, requested, docs, legacyDocIds };
}

function canBindPrimaryCanvas(primary: WorkspaceResource, target: CanvasTargetId | null, requested: ReadonlySet<string>): boolean {
  return !primary.legacyTargetId
    && !(target?.startsWith('pdf-scratch-doc:') && requested.has(documentIdForTarget(target)));
}

export function legacyCanvasContentCandidates(
  config: StudyWorkspaceConfig, rootDoc: InkDocument, children: readonly InkDocument[],
): { legacyTargets: CanvasTargetId[]; primaryTarget: CanvasTargetId | null } {
  const { config: stored } = prepareStoredWorkspace(config, rootDoc, children);
  const { resources, primary, requested, legacyDocIds } = prepareWorkspaceCanvases(stored, rootDoc, children);
  const legacyTargets: CanvasTargetId[] = [];
  for (const docId of legacyDocIds) {
    if (!legacyCanvas(resources, docId)) legacyTargets.push(`pdf-scratch-doc:${docId}`);
  }
  const primaryTarget = resolveCanvasTargetId(primary);
  return { legacyTargets, primaryTarget: primary && canBindPrimaryCanvas(primary, primaryTarget, requested) ? primaryTarget : null };
}

function normalizeWorkspaceCanvases(
  config: StudyWorkspaceConfig, rootDoc: InkDocument, childDocs: readonly InkDocument[], contentTargets?: ReadonlySet<CanvasTargetId>,
): { config: StudyWorkspaceConfig; canvasesToOpen: WorkspaceResource[] } {
  const { resources, primary: initialPrimary, canvasesToOpen, panes, dockRoot, docForPane, docForTab, requested, docs, legacyDocIds }
    = prepareWorkspaceCanvases(config, rootDoc, childDocs);
  let primary = initialPrimary;
  for (const docId of legacyDocIds) {
    const target: CanvasTargetId = `pdf-scratch-doc:${docId}`;
    const hasContent = contentTargets?.has(target);
    if (legacyCanvas(resources, docId) || !(hasContent || (hasContent === undefined && requested.has(docId)))) continue;
    const primaryTarget = resolveCanvasTargetId(primary);
    if (primary && hasContent && canBindPrimaryCanvas(primary, primaryTarget, requested) && (!primaryTarget || !contentTargets?.has(primaryTarget))) {
      const bound: WorkspaceResource = { ...primary, legacyTargetId: target };
      resources[resources.indexOf(primary)] = bound;
      primary = bound;
      canvasesToOpen.push(bound);
      continue;
    }
    const baseId = `legacy-canvas:${docId}`;
    let id = baseId;
    for (let suffix = 2; resources.some((resource) => resource.id === id); suffix++) id = `${baseId}-${suffix}`;
    const doc = docs.get(docId);
    const title = doc ? extractShortLabel(doc.title) || doc.title : docId;
    const label = resources.some((resource) => resource.kind === 'canvas' && resource.label === DEFAULT_GLOBAL_CANVAS_TITLE)
      ? `${DEFAULT_GLOBAL_CANVAS_TITLE} · ${title}` : DEFAULT_GLOBAL_CANVAS_TITLE;
    const canvas = { ...createNamedCanvasResource(rootDoc.id, label, doc?.createdAt ?? rootDoc.createdAt, id), legacyTargetId: target };
    resources.push(canvas);
    canvasesToOpen.push(canvas);
  }

  const canvasForDoc = (docId: string) => legacyCanvas(resources, docId) ?? primary;
  const normalizedPanes = panes.map((pane) => {
    const canvas = pane.companionScope === 'doc' && canvasForDoc(docForPane(pane));
    return canvas ? { paneId: pane.paneId, resourceId: canvas.id } : pane;
  });
  const normalized = { ...config, resources, panes: normalizedPanes };

  function migrateTabs(node: DockNode): DockNode {
    if (node.type === 'split') {
      const children = node.children.map(migrateTabs);
      return children.every((child, index) => child === node.children[index]) ? node : { ...node, children };
    }
    const existingCanvases = new Map(node.tabs.filter((tab) => tab.kind === 'canvas').map((tab) => [tab.canvasId, tab]));
    let activeTabId = node.activeTabId;
    const tabs = node.tabs.flatMap((tab) => {
      if (tab.kind !== 'companion-notes') return [tab];
      if (tab.scope !== 'doc') return [tab.scope === 'page' ? tab : { ...tab, scope: 'page' as const }];
      const resource = canvasForDoc(docForTab(tab));
      if (!resource) return [];
      const existing = existingCanvases.get(resource.id);
      if (existing) {
        if (activeTabId === tab.id) activeTabId = existing.id;
        return [];
      }
      const canvas = { ...dockTabForResource(resource, normalized), id: tab.id };
      existingCanvases.set(resource.id, canvas);
      return [canvas];
    });
    return tabs.every((tab, index) => tab === node.tabs[index]) && tabs.length === node.tabs.length
      ? node : { ...node, tabs, activeTabId };
  }

  return { config: { ...normalized, dockRoot: dockRoot && migrateTabs(dockRoot) }, canvasesToOpen };
}

function appendCanvasTab(root: DockNode, resource: WorkspaceResource, config: StudyWorkspaceConfig): DockNode {
  const groups = listAllGroups(root);
  const tabs = groups.flatMap((group) => group.tabs);
  if (tabs.some((tab) => tab.kind === 'canvas' && tab.canvasId === resource.id)) return root;
  const group = groups.find(({ id }) => id === (config.activeGroupId ?? config.focusedPaneId)) ?? groups[0];
  const previous = group.activeTabId;
  const opened = openTabInGroup(root, group.id, dockTabForResource(resource, config));
  return previous ? activateTab(opened, group.id, previous) : opened;
}

export function quickPdfWorkspace(source: WorkspaceResource, config: ResolvedStudyWorkspaceConfig): ResolvedStudyWorkspaceConfig {
  const tab = dockTabForResource(source, config);
  return withDockLayout({ ...config, mode: 'quick-pdf', resources: [source] }, createDockGroup(config.activeGroupId, [tab]));
}

export function promoteQuickPdf(config: ResolvedStudyWorkspaceConfig, workspaceId: string): ResolvedStudyWorkspaceConfig {
  if (config.mode !== 'quick-pdf') return config;
  const canvas = createNamedCanvasResource(workspaceId, DEFAULT_GLOBAL_CANVAS_TITLE, Date.now(), `canvas:${workspaceId}`);
  const next = ensureCompanionResource({ ...config, mode: 'workspace', resources: [...config.resources, canvas] },
    workspaceId, canvas.createdAt);
  return withDockLayout(next, appendCanvasTab(config.dockRoot, canvas, next), config.activeGroupId);
}

function prepareStoredWorkspace(stored: StudyWorkspaceConfig, rootDoc: InkDocument, children: readonly InkDocument[]) {
  const childDocs = children.filter(({ trashedAt }) => trashedAt === null);
  const trashedChildIds = new Set(children.filter(({ trashedAt }) => trashedAt !== null).map(({ id }) => id));
  const resources = new Map<string, WorkspaceResource>();
  for (const resource of stored.resources ?? []) {
    const targetId = resolveCanvasTargetId(resource);
    if ((isDocumentResource(resource) && trashedChildIds.has(documentResourceId(resource)))
      || (targetId?.startsWith('board:') && trashedChildIds.has(documentIdForTarget(targetId)))) continue;
    if (!resources.has(resource.id)) {
      const externalOrigin = normalizeExternalFileOrigin(resource.externalOrigin);
      if (resource.externalOrigin && externalOrigin) resources.set(resource.id, { ...resource, externalOrigin });
      else if (resource.externalOrigin) {
        const { externalOrigin: _invalidOrigin, ...legacyResource } = resource;
        resources.set(resource.id, legacyResource);
      } else resources.set(resource.id, resource);
    }
  }
  const represented = new Set(Array.from(resources.values(), (resource) =>
    isDocumentResource(resource) ? documentResourceId(resource) : resolveCanvasTargetId(resource)));
  for (const doc of childDocs) {
    if (!represented.has(doc.kind === 'board' ? `board:${doc.id}` : doc.id)) resources.set(doc.id, resourceForDocument(doc));
  }
  const preset = legacyDockPreset(stored.layout);
  const docIds = new Set([rootDoc, ...childDocs].filter(({ kind }) => kind !== 'board').map(({ id }) => id));
  const panes = (stored.panes ?? []).map((pane) => {
    const pin = pane.pinnedPage;
    if (pin && (!docIds.has(pin.docId) || !isPageNumber(pin.pageId) || !isPageNumber(pin.pageNumber))) return { ...pane, pinnedPage: null };
    return pane;
  });
  const config = ensureCompanionResource({
    ...stored, version: 1, isStudyWorkspace: true, layout: legacyLayout(preset), ratios: normalizeRatios(stored.ratios),
    panes, resources: Array.from(resources.values()), groups: normalizeWorkspaceGroups(stored.groups),
  }, rootDoc.id, rootDoc.createdAt);
  return { config, preset, trashedChildIds };
}

export function resolveStudyWorkspace(
  rootDoc: InkDocument, allDocs: readonly InkDocument[], contentTargets?: ReadonlySet<CanvasTargetId>,
): ResolvedStudyWorkspaceConfig {
  const children = allDocs.filter((doc) => doc.id !== rootDoc.id && doc.parentWorkspaceId === rootDoc.id);
  if (rootDoc.workspace) {
    const stored = rootDoc.workspace;
    const { config: prepared, preset, trashedChildIds } = prepareStoredWorkspace(stored, rootDoc, children);
    const { config, canvasesToOpen } = normalizeWorkspaceCanvases(prepared, rootDoc, children, contentTargets);
    if (isDockNode(config.dockRoot)) {
      let dockRoot = repairDockNode(config.dockRoot);
      for (const group of listAllGroups(dockRoot)) {
        for (const tab of group.tabs) {
          const target = resolveCanvasTargetId(resourceForDockTab(tab, stored));
          const owner = tab.docId ?? (target?.startsWith('board:') ? documentIdForTarget(target) : undefined);
          if ((owner && trashedChildIds.has(owner)) || !resourceForDockTab(tab, config)) dockRoot = closeTab(dockRoot, group.id, tab.id);
        }
      }
      for (const resource of canvasesToOpen) dockRoot = appendCanvasTab(dockRoot, resource, config);
      return withDockLayout(config, dockRoot, stored.activeGroupId ?? stored.focusedPaneId);
    }
    const repaired = repairPaneResources(config, rootDoc.id, undefined, DOCK_PRESET_GROUP_COUNTS[preset]);
    const resolved = withLegacyDock(repaired, preset, String(stored.layout) === 'split-vertical' ? 'vertical' : 'horizontal');
    const dockRoot = canvasesToOpen.reduce((root, resource) => appendCanvasTab(root, resource, resolved), resolved.dockRoot);
    return withDockLayout(resolved, dockRoot);
  }

  const childDocs = children.filter(({ trashedAt }) => trashedAt === null);
  const root = resourceForDocument(rootDoc);
  const base: StudyWorkspaceConfig = {
    version: 1, isStudyWorkspace: true, layout: 'single', ratios: normalizeRatios(),
    panes: [{ paneId: 'p0', resourceId: rootDoc.id }], focusedPaneId: 'p0', focusedDocId: null,
    resources: [root.kind === 'canvas' ? { ...root, label: DEFAULT_GLOBAL_CANVAS_TITLE } : root],
  };
  if (rootDoc.kind !== 'board') {
    const canvasId = `canvas:${rootDoc.id}`;
    const companionId = `companion:${rootDoc.id}`;
    base.resources.push(
      createNamedCanvasResource(rootDoc.id, DEFAULT_GLOBAL_CANVAS_TITLE, rootDoc.createdAt, canvasId),
      { id: companionId, kind: 'companion', label: '随页笔记', sourceType: 'companion', createdAt: rootDoc.createdAt },
    );
    base.layout = rootDoc.readingState.scratchpadOpen ? 'split-2' : 'single';
    base.panes.push({ paneId: 'p1', resourceId: companionId, companionMode: 'page', pinnedPage: null });
    base.focusedDocId = rootDoc.id;
  }
  base.resources.push(...childDocs.map(resourceForDocument));
  const config = withLegacyDock(ensureCompanionResource(base, rootDoc.id, rootDoc.createdAt), undefined, 'horizontal', false);
  const primary = resolveDefaultWorkspaceCanvas(config.resources, rootDoc.id);
  const initialized = primary ? { ...config, dockRoot: appendCanvasTab(config.dockRoot, primary, config) } : config;
  return contentTargets ? promoteLegacyDocumentScratchpads(initialized, rootDoc, children, contentTargets) : initialized;
}

export function getWorkspaceCounts(rootDoc: InkDocument, allDocs: readonly InkDocument[]): { docCount: number; canvasCount: number; badgeText: string } {
  const { resources } = resolveStudyWorkspace(rootDoc, allDocs);
  const docCount = resources.filter(({ kind }) => kind !== 'canvas' && kind !== 'companion').length;
  const canvasCount = resources.filter(({ kind }) => kind === 'canvas').length;
  const badgeText = [docCount ? `${docCount} 资料` : '', canvasCount ? `${canvasCount} 画布` : ''].filter(Boolean).join(' · ');
  return { docCount, canvasCount, badgeText };
}

export function collectWorkspaceDocIds(workspaceId: string, allDocs: readonly InkDocument[]): string[] {
  return Array.from(new Set([workspaceId, ...allDocs.filter(({ parentWorkspaceId }) => parentWorkspaceId === workspaceId).map(({ id }) => id)]));
}

/** Deleted targets stay on disk for undo, but must not appear in live queries or copies. */
export function workspaceTargetFilter(config: Pick<StudyWorkspaceConfig, 'resources'>) {
  const docs = new Set(config.resources.filter(isDocumentResource).map(documentResourceId));
  const canvases = new Set(config.resources.filter(({ kind }) => kind === 'canvas').map(resolveCanvasTargetId));
  const resources = new Set(config.resources.map(({ id }) => id));
  return ({ targetId, resourceId }: { targetId: CanvasTargetId; resourceId?: string }) => {
    if (resourceId) return resources.has(resourceId);
    if (targetId.startsWith('doc:')) return true;
    if (targetId.startsWith('board:') || targetId.startsWith('workspace-canvas:') || targetId.startsWith('pdf-scratch-doc:')) {
      return canvases.has(targetId);
    }
    return docs.has(documentIdForTarget(targetId));
  };
}

export function targetBelongsToWorkspace(targetId: CanvasTargetId, workspaceId: string, docIds: ReadonlySet<string> | readonly string[]): boolean {
  if (targetId.startsWith('workspace-canvas:')) return targetId.startsWith(`workspace-canvas:${workspaceId}:`);
  const docId = documentIdForTarget(targetId);
  return Array.isArray(docIds) ? docIds.includes(docId) : (docIds as ReadonlySet<string>).has(docId);
}

interface TargetCollections {
  strokesByTarget?: object;
  notesByTarget?: object;
  clipsByTarget?: object;
  imagesByTarget?: object;
  docRefsByTarget?: object;
  pageFramesByTarget?: object;
}

export function collectWorkspaceTargetIds(workspaceId: string, allDocs: readonly InkDocument[], collections: TargetCollections): CanvasTargetId[] {
  const docIds = new Set(collectWorkspaceDocIds(workspaceId, allDocs));
  const targets = new Set<CanvasTargetId>();
  for (const collection of [collections.strokesByTarget, collections.notesByTarget, collections.clipsByTarget,
    collections.imagesByTarget, collections.docRefsByTarget, collections.pageFramesByTarget]) {
    for (const target of Object.keys(collection ?? {}) as CanvasTargetId[]) {
      if (targetBelongsToWorkspace(target, workspaceId, docIds)) targets.add(target);
    }
  }
  return Array.from(targets);
}

type PagePosition = number | { pageId?: number; pageNumber?: number };
export type CurrentPageByDoc = Readonly<Record<string, PagePosition | undefined>> | ReadonlyMap<string, PagePosition>;

function isPageNumber(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function currentPageId(doc: InkDocument, pages: CurrentPageByDoc): number {
  const position = pages instanceof Map ? pages.get(doc.id) : (pages as Readonly<Record<string, PagePosition | undefined>>)[doc.id];
  if (typeof position === 'object' && isPageNumber(position.pageId)) return position.pageId;
  const number = typeof position === 'number' ? position : position?.pageNumber;
  const page = isPageNumber(number) ? number : isPageNumber(doc.readingState?.page) ? doc.readingState.page : 1;
  return doc.kind === 'pdf' ? listPdfPages(doc.pageCount, doc.virtualPages, doc.hiddenPages)[page - 1]?.id ?? page : page;
}

export function resolveDockTabTargetId(
  tab: DockTab, config: StudyWorkspaceConfig, allDocs: readonly InkDocument[], currentPageByDoc: CurrentPageByDoc = {},
): CanvasTargetId | null {
  if (tab.kind === 'canvas') return resolveCanvasTargetId(resourceForDockTab(tab, config));
  if (!tab.docId || (tab.kind !== 'pdf' && tab.kind !== 'docx' && tab.kind !== 'companion-notes')) return null;
  if (tab.kind === 'companion-notes') {
    if (tab.followMode === 'pinned' && tab.pinnedPage) return `pdf-scratch-page:${tab.docId}:${tab.pinnedPage}`;
  }
  const doc = allDocs.find(({ id, kind }) => id === tab.docId && kind !== 'board');
  if (!doc) return null;
  const pageId = currentPageId(doc, currentPageByDoc);
  return tab.kind === 'companion-notes' ? `pdf-scratch-page:${doc.id}:${pageId}` : `${tab.kind}-page:${doc.id}:${pageId}`;
}

export function resolvePaneTargetId(
  pane: WorkspacePaneSlot,
  config: StudyWorkspaceConfig,
  allDocs: readonly InkDocument[],
  currentPageByDoc: CurrentPageByDoc = {},
): CanvasTargetId | null {
  const resource = config.resources.find(({ id }) => id === pane.resourceId);
  if (!resource) return null;
  if (resource.kind === 'canvas') return resolveCanvasTargetId(resource);
  if (resource.kind === 'companion') {
    if (pane.companionMode === 'canvas') {
      const canvas = config.resources.find(({ id, kind }) => id === pane.activeCanvasResourceId && kind === 'canvas')
        ?? config.resources.find(({ kind }) => kind === 'canvas');
      return resolveCanvasTargetId(canvas);
    }
    const pinned = pane.pinnedPage;
    if (pinned) return `pdf-scratch-page:${pinned.docId}:${pinned.pageId}`;
    const doc = allDocs.find(({ id, kind }) => id === (pane.companionDocId ?? config.focusedDocId) && kind !== 'board');
    return doc ? `pdf-scratch-page:${doc.id}:${currentPageId(doc, currentPageByDoc)}` : null;
  }
  if (!isDocumentResource(resource)) return null;
  const doc = allDocs.find(({ id, kind }) => id === documentResourceId(resource) && kind === resource.kind);
  return doc ? `${resource.kind}-page:${doc.id}:${currentPageId(doc, currentPageByDoc)}` : resource.targetId ?? null;
}

export function resolveClipDestination(config: StudyWorkspaceConfig, sourceDocId: string, sourcePageId: number, allDocs: readonly InkDocument[]): { targetId: CanvasTargetId; paneId?: string } {
  const panes = getVisiblePanes(config).map((pane) => ({ pane, resource: config.resources.find(({ id }) => id === pane.resourceId) }));
  for (const { pane, resource } of panes) {
    if (resource?.kind === 'companion' && pane.pinnedPage && pane.companionMode !== 'canvas') {
      return { targetId: `pdf-scratch-page:${pane.pinnedPage.docId}:${pane.pinnedPage.pageId}`, paneId: pane.paneId };
    }
  }
  for (const { pane, resource } of panes) {
    if (resource?.kind === 'canvas' || (resource?.kind === 'companion' && pane.companionMode === 'canvas')) {
      const targetId = resolvePaneTargetId(pane, config, allDocs);
      if (targetId) return { targetId, paneId: pane.paneId };
    }
  }
  const targetId: CanvasTargetId = `pdf-scratch-page:${sourceDocId}:${sourcePageId}`;
  const pageCompanion = panes.find(({ pane, resource }) => resource?.kind === 'companion'
    && pane.companionMode !== 'canvas' && (!pane.companionDocId || pane.companionDocId === sourceDocId));
  return pageCompanion ? { targetId, paneId: pageCompanion.pane.paneId } : { targetId };
}

export function switchLayoutPreset(config: StudyWorkspaceConfig, nextLayout: MultiPaneLayoutPreset, workspaceId?: string): StudyWorkspaceConfig {
  return withLegacyDock(repairPaneResources({ ...config, layout: nextLayout }, workspaceId, () => crypto.randomUUID()));
}

export function assignPaneResource(config: StudyWorkspaceConfig, paneId: string, resourceId: string): StudyWorkspaceConfig {
  if (!config.resources.some(({ id }) => id === resourceId)) return config;
  if (!config.panes.some((pane) => pane.paneId === paneId && pane.resourceId !== resourceId)) return config;
  const panes = config.panes.map((pane) => pane.paneId === paneId ? { paneId, resourceId } : pane);
  return withLegacyDock(repairFocus({ ...config, panes }));
}

export type WorkspaceDropZone = 'center' | 'left' | 'right' | 'top' | 'bottom';

function normalizeWorkspaceGroups(groups: WorkspaceResourceGroup[] | undefined): WorkspaceResourceGroup[] | undefined {
  if (!groups?.length) return groups;
  const parents = new Map(groups.map(({ id, parentId }) => [id, parentId ?? null]));
  const settled = new Set<string>();
  for (const { id } of groups) {
    const path = new Set<string>();
    let current: string | null = id;
    while (current !== null && !settled.has(current)) {
      const parent: string | null = parents.get(current) ?? null;
      if (path.has(current) || (parent !== null && !parents.has(parent))) {
        parents.set(current, null);
        break;
      }
      path.add(current);
      current = parent;
    }
    for (const entry of path) settled.add(entry);
  }
  return groups.map((group) => {
    const { externalMount: rawMount, ...legacyGroup } = group;
    const parentId = parents.get(group.id) ?? null;
    const externalMount = normalizeExternalFolderMount(rawMount);
    return { ...legacyGroup, ...(parentId === null ? {} : { parentId }), ...(externalMount ? { externalMount } : {}) };
  });
}

function normalizeExternalFolderMount(value: unknown): ExternalFolderMount | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const mount = value as Partial<ExternalFolderMount>;
  if ((mount.provider !== 'baidu' && mount.provider !== 'webdav') || typeof mount.remotePath !== 'string' || !mount.remotePath.trim()) return undefined;
  return {
    provider: mount.provider,
    remotePath: mount.remotePath,
    ...(typeof mount.connectionId === 'string' && mount.connectionId ? { connectionId: mount.connectionId } : {}),
    ...(typeof mount.label === 'string' && mount.label ? { label: mount.label } : {}),
    ...(typeof mount.mountedAt === 'number' && Number.isFinite(mount.mountedAt) ? { mountedAt: mount.mountedAt } : {}),
  };
}

function normalizeExternalFileOrigin(value: unknown): ExternalFileOrigin | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const origin = value as Partial<ExternalFileOrigin>;
  if ((origin.provider !== 'baidu' && origin.provider !== 'webdav') || typeof origin.remotePath !== 'string' || !origin.remotePath.trim()) return undefined;
  return {
    provider: origin.provider,
    remotePath: origin.remotePath,
    ...(typeof origin.connectionId === 'string' && origin.connectionId ? { connectionId: origin.connectionId } : {}),
    ...(typeof origin.fsId === 'string' || typeof origin.fsId === 'number' ? { fsId: origin.fsId } : {}),
    ...(typeof origin.fileName === 'string' ? { fileName: origin.fileName } : {}),
    ...(typeof origin.size === 'number' && Number.isFinite(origin.size) && origin.size >= 0 ? { size: origin.size } : {}),
  };
}

export function getWorkspaceGroupResources(config: StudyWorkspaceConfig, groupId: string | null): WorkspaceResource[] {
  return config.resources
    .map((resource, index) => ({ resource, index }))
    .filter(({ resource }) => (resource.groupId ?? null) === groupId)
    .sort((a, b) => (a.resource.order ?? a.index) - (b.resource.order ?? b.index))
    .map(({ resource }) => resource);
}

export function addWorkspaceGroupToConfig(config: StudyWorkspaceConfig, group: WorkspaceResourceGroup): StudyWorkspaceConfig {
  if (!group.name.trim() || config.groups?.some(({ id }) => id === group.id)
    || (group.parentId != null && !config.groups?.some(({ id }) => id === group.parentId))) return config;
  return { ...config, groups: [...(config.groups ?? []), { ...group, name: group.name.trim() }] };
}

export function canMoveWorkspaceGroupToParent(groups: readonly WorkspaceResourceGroup[], groupId: string, parentId: string | null): boolean {
  const groupsById = new Map(groups.map((group) => [group.id, group]));
  if (!groupsById.has(groupId)) return false;
  const visited = new Set([groupId]);
  while (parentId !== null) {
    if (visited.has(parentId)) return false;
    const parent = groupsById.get(parentId);
    if (!parent) return false;
    visited.add(parentId);
    parentId = parent.parentId ?? null;
  }
  return true;
}

export function moveWorkspaceGroupInConfig(config: StudyWorkspaceConfig, groupId: string, parentId: string | null): StudyWorkspaceConfig {
  const group = config.groups?.find(({ id }) => id === groupId);
  if (!group || (group.parentId ?? null) === parentId
    || !canMoveWorkspaceGroupToParent(config.groups ?? [], groupId, parentId)) return config;
  return { ...config, groups: config.groups?.map((item) => item.id === groupId ? { ...item, parentId } : item) };
}

export function renameWorkspaceGroupInConfig(config: StudyWorkspaceConfig, groupId: string, name: string): StudyWorkspaceConfig {
  const trimmed = name.trim();
  if (!trimmed || !config.groups?.some((group) => group.id === groupId && group.name !== trimmed)) return config;
  return { ...config, groups: config.groups.map((group) => group.id === groupId ? { ...group, name: trimmed } : group) };
}

export function toggleWorkspaceGroupInConfig(config: StudyWorkspaceConfig, groupId: string): StudyWorkspaceConfig {
  if (!config.groups?.some(({ id }) => id === groupId)) return config;
  return { ...config, groups: config.groups.map((group) => group.id === groupId ? { ...group, collapsed: !group.collapsed } : group) };
}

function assignWorkspaceResourceOrder(config: StudyWorkspaceConfig, groupId: string | null, ordered: readonly WorkspaceResource[]): StudyWorkspaceConfig {
  const orders = new Map(ordered.map(({ id }, index) => [id, index]));
  return {
    ...config, resources: config.resources.map((resource) => {
      const order = orders.get(resource.id);
      if (order === undefined) return resource;
      const nextGroupId = groupId ?? (resource.groupId === undefined ? undefined : null);
      return resource.order === order && resource.groupId === nextGroupId ? resource : { ...resource, groupId: nextGroupId, order };
    }),
  };
}

export function deleteWorkspaceGroupFromConfig(config: StudyWorkspaceConfig, groupId: string): StudyWorkspaceConfig {
  const deleted = config.groups?.find(({ id }) => id === groupId);
  if (!deleted) return config;
  const parentId = deleted.parentId ?? null;
  const groups = config.groups?.filter(({ id }) => id !== groupId)
    .map((group) => group.parentId === groupId ? { ...group, parentId } : group);
  const members = [...getWorkspaceGroupResources(config, parentId), ...getWorkspaceGroupResources(config, groupId)];
  return assignWorkspaceResourceOrder({ ...config, groups }, parentId, members);
}

export function retainMissingWorkspaceGroups(document: InkDocument, current?: Partial<InkDocument>): InkDocument {
  let incoming = document.workspace;
  const existing = current?.workspace;
  if (existing?.legacyRootSourceDetached && incoming && incoming.legacyRootSourceDetached === undefined && document.kind === 'board') {
    incoming = { ...incoming, legacyRootSourceDetached: true, detachedSourceSha256: existing.detachedSourceSha256 };
    document = { ...document, workspace: incoming };
  }
  // Removing the last group writes an explicit empty array. Older documents omit groups.
  if (!incoming || incoming.groups !== undefined || !existing?.groups?.length) return document;
  const resourceIds = new Set(existing.resources.map(({ id }) => id));
  return { ...document, workspace: { ...incoming, groups: existing.groups,
    resources: [...existing.resources, ...incoming.resources.filter(({ id }) => !resourceIds.has(id))],
  } };
}

export function moveWorkspaceResourceInConfig(
  config: StudyWorkspaceConfig, resourceId: string, groupId: string | null, beforeResourceId?: string,
): StudyWorkspaceConfig {
  const resource = config.resources.find(({ id }) => id === resourceId);
  if (!resource || resourceId === beforeResourceId || (groupId !== null && !config.groups?.some(({ id }) => id === groupId))) return config;
  const ordered = getWorkspaceGroupResources(config, groupId).filter(({ id }) => id !== resourceId);
  const beforeIndex = ordered.findIndex(({ id }) => id === beforeResourceId);
  ordered.splice(beforeIndex === -1 ? ordered.length : beforeIndex, 0, resource);
  return assignWorkspaceResourceOrder(config, groupId, ordered);
}

export function addResourceToConfig(config: StudyWorkspaceConfig, resource: WorkspaceResource): StudyWorkspaceConfig {
  if (config.resources.some(({ id }) => id === resource.id)) return config;
  return { ...config, resources: [...config.resources, resource] };
}

export function renameResourceInConfig(config: StudyWorkspaceConfig, resourceId: string, label: string): StudyWorkspaceConfig {
  const trimmed = label.trim();
  if (!trimmed || !config.resources.some(({ id, label }) => id === resourceId && label !== trimmed)) return config;
  const resources = config.resources.map((resource) => resource.id === resourceId ? { ...resource, label: trimmed } : resource);
  return { ...config, resources };
}

export function reorderResourcesInConfig(config: StudyWorkspaceConfig, orderedResourceIds: readonly string[]): StudyWorkspaceConfig {
  const remaining = new Map(config.resources.map((resource) => [resource.id, resource]));
  const resources: WorkspaceResource[] = [];
  for (const id of orderedResourceIds) {
    const resource = remaining.get(id);
    if (!resource) continue;
    resources.push(resource);
    remaining.delete(id);
  }
  return {
    ...config,
    resources: [...resources, ...remaining.values()].map((resource, order) =>
      resource.order === undefined || resource.order === order ? resource : { ...resource, order }),
  };
}

export function removeResourceFromConfig(config: StudyWorkspaceConfig, resourceId: string): StudyWorkspaceConfig {
  let resources = config.resources.filter(({ id }) => id !== resourceId);
  if (resources.length === config.resources.length) return config;
  if (!resources.some(isDocumentResource)) resources = resources.filter(({ kind }) => kind !== 'companion');
  const removed = config.resources.find(({ id }) => id === resourceId);
  const target = resolveCanvasTargetId(removed);
  if (target?.startsWith('pdf-scratch-doc:')) {
    config = { ...config, removedLegacyTargets: [...new Set([...(config.removedLegacyTargets ?? []), target])] };
  }
  if (config.dockRoot) {
    const removedDoc = isDocumentResource(removed) ? documentResourceId(removed) : undefined;
    let dockRoot = config.dockRoot;
    for (const group of listAllGroups(dockRoot)) {
      for (const tab of group.tabs) {
        if ((removedDoc && tab.docId === removedDoc) || tab.canvasId === resourceId || tab.resourceId === resourceId
          || (tab.kind === 'companion-notes' && !resources.some(({ kind }) => kind === 'companion'))) {
          dockRoot = closeTab(dockRoot, group.id, tab.id);
        }
      }
    }
    return withDockLayout({ ...config, resources }, dockRoot);
  }
  const panes = config.panes.map((pane) => {
    if (isDocumentResource(removed) && pane.pinnedPage?.docId === documentResourceId(removed)) return { ...pane, pinnedPage: null };
    return pane;
  });
  const layout = resources.length >= visiblePaneCount(config.layout) ? config.layout : resources.length === 2 ? 'split-2' : 'single';
  return withLegacyDock(repairPaneResources({ ...config, layout, resources, panes }));
}

export function workspaceHasPdf(config: StudyWorkspaceConfig, allDocs: readonly InkDocument[]): boolean {
  return config.resources.some((resource) => resource.kind === 'pdf'
    || (resource.docId !== undefined && allDocs.some(({ id, kind }) => id === resource.docId && kind === 'pdf')));
}
