import type { AttachmentKind } from '../types/ink';

export type DockDirection = 'horizontal' | 'vertical';
export type DockDropZone = 'center' | 'top' | 'bottom' | 'left' | 'right';
export type DockLayoutPreset = 'single' | 'split-2' | 't-3' | 'cols-3' | 'grid-2x2';

export interface DockTab {
  id: string;
  kind: 'pdf' | 'docx' | 'companion-notes' | 'canvas' | 'blockdoc' | AttachmentKind;
  resourceId?: string;
  docId?: string;
  canvasId?: string;
  title?: string;
  followMode?: 'follow' | 'pinned';
  /** Stable page ID, including inserted PDF pages. */
  pinnedPage?: number;
  pinnedPageNumber?: number;
  scope?: 'page' | 'doc';
}

export interface DockSplitNode {
  type: 'split';
  id: string;
  direction: DockDirection;
  children: DockNode[];
  sizes: number[];
}

export interface DockTabGroupNode {
  type: 'group';
  id: string;
  tabs: DockTab[];
  activeTabId: string | null;
}

export type DockNode = DockSplitNode | DockTabGroupNode;

export interface DockTabLocation {
  group: DockTabGroupNode;
  tab: DockTab;
  index: number;
}

const MIN_PANE_SIZE = 12;
const PERCENT_TOLERANCE = 1e-9;

export function createDockGroup(id: string, tabs: DockTab[] = [], activeTabId = tabs[0]?.id ?? null): DockTabGroupNode {
  return { type: 'group', id, tabs, activeTabId };
}

export function normalizeDockSizes(sizes: readonly number[], count: number): number[] {
  if (!count) return [];
  const minimum = Math.min(MIN_PANE_SIZE, 100 / count);
  const weights = sizes.length === count && sizes.every((size) => Number.isFinite(size) && size > 0)
    && Number.isFinite(sizes.reduce((sum, size) => sum + size, 0)) ? sizes : Array<number>(count).fill(1);
  const result = Array<number>(count).fill(minimum);
  let remaining = 100;
  let unassigned = Array.from({ length: count }, (_, index) => index);

  while (unassigned.length > 0) {
    const totalWeight = unassigned.reduce((sum, index) => sum + weights[index], 0);
    const undersized = unassigned.filter((index) => remaining * (weights[index] / totalWeight) < minimum - PERCENT_TOLERANCE);
    if (!undersized.length) {
      for (const index of unassigned) result[index] = remaining * (weights[index] / totalWeight);
      break;
    }
    remaining -= minimum * undersized.length;
    unassigned = unassigned.filter((index) => !undersized.includes(index));
  }
  result[count - 1] += 100 - result.reduce((sum, size) => sum + size, 0);
  return result;
}

export function findGroup(root: DockNode, groupId: string): DockTabGroupNode | undefined {
  if (root.type === 'group') return root.id === groupId ? root : undefined;
  for (const child of root.children) {
    const group = findGroup(child, groupId);
    if (group) return group;
  }
}

export function listAllGroups(root: DockNode): DockTabGroupNode[] {
  return root.type === 'group' ? [root] : root.children.flatMap(listAllGroups);
}

export function listAllTabs(root: DockNode): DockTab[] {
  return listAllGroups(root).flatMap(({ tabs }) => tabs);
}

export function findTabLocation(root: DockNode, tabId: string): DockTabLocation | undefined {
  for (const group of listAllGroups(root)) {
    const index = group.tabs.findIndex(({ id }) => id === tabId);
    if (index >= 0) return { group, tab: group.tabs[index], index };
  }
}

function mapNode(root: DockNode, update: (node: DockNode) => DockNode): DockNode {
  const replacement = update(root);
  if (replacement !== root || root.type === 'group') return replacement;
  const children = root.children.map((child) => mapNode(child, update));
  return root.children.every((child, index) => child === children[index]) ? root : { ...root, children };
}

function updateGroup(root: DockNode, groupId: string, update: (group: DockTabGroupNode) => DockNode): DockNode {
  return mapNode(root, (node) => node.type === 'group' && node.id === groupId ? update(node) : node);
}

function collectNodeIds(root: DockNode, ids: Set<string>): void {
  ids.add(root.id);
  if (root.type === 'split') for (const child of root.children) collectNodeIds(child, ids);
}

function allocateId(ids: Set<string>, base: string): string {
  let candidate = base;
  for (let suffix = 2; ids.has(candidate); suffix++) candidate = `${base}-${suffix}`;
  ids.add(candidate);
  return candidate;
}

function nodeIds(root: DockNode): Set<string> {
  const ids = new Set<string>();
  collectNodeIds(root, ids);
  return ids;
}

export function sameDockTab(a: DockTab, b: DockTab): boolean {
  if (a.kind === 'video' && b.kind === 'video' && a.resourceId && b.resourceId) return a.resourceId === b.resourceId;
  if (a.kind === 'companion-notes' && b.kind === 'companion-notes' && a.docId !== b.docId) return false;
  if (a.id === b.id) return true;
  if (a.kind !== b.kind) return false;
  if (a.resourceId) return a.resourceId === b.resourceId;
  if (a.kind === 'canvas') return a.canvasId !== undefined && a.canvasId === b.canvasId;
  return a.docId !== undefined && a.docId === b.docId;
}

function uniqueTab(root: DockNode, tab: DockTab): DockTab {
  const ids = new Set(listAllTabs(root).map(({ id }) => id));
  return ids.has(tab.id) ? { ...tab, id: allocateId(ids, tab.id) } : tab;
}

export function openTabInGroup(root: DockNode, groupId: string, tab: DockTab): DockNode {
  return updateGroup(root, groupId, (group) => {
    const existing = group.tabs.find((candidate) => sameDockTab(candidate, tab));
    if (existing) return group.activeTabId === existing.id ? group : { ...group, activeTabId: existing.id };
    const opened = uniqueTab(root, tab);
    return { ...group, tabs: [...group.tabs, opened], activeTabId: opened.id };
  });
}

export function activateTab(root: DockNode, groupId: string, tabId: string): DockNode {
  return updateGroup(root, groupId, (group) =>
    group.activeTabId === tabId || !group.tabs.some(({ id }) => id === tabId) ? group : { ...group, activeTabId: tabId });
}

/** Keep the tab slot and its ID, or focus the destination's existing tab in this group. */
export function replaceActiveVideoTab(root: DockNode, groupId: string, source: Pick<DockTab, 'id' | 'resourceId'>, target: DockTab): DockNode {
  return updateGroup(root, groupId, (group) => {
    const active = group.tabs.find(({ id }) => id === group.activeTabId);
    if (active?.id !== source.id || active.kind !== 'video' || active.resourceId !== source.resourceId || target.kind !== 'video'
      || !target.resourceId || target.resourceId === active.resourceId) return group;
    const existing = group.tabs.find(({ kind, resourceId }) => kind === 'video' && resourceId === target.resourceId);
    if (existing) return { ...group, activeTabId: existing.id };
    return { ...group, tabs: group.tabs.map((tab) => tab === active ? { ...target, id: active.id } : tab) };
  });
}

export function updateTabInGroup(root: DockNode, groupId: string, tabId: string, update: (tab: DockTab) => DockTab): DockNode {
  return updateGroup(root, groupId, (group) => {
    const tabs = group.tabs.map((tab) => tab.id === tabId ? update(tab) : tab);
    return group.tabs.every((tab, index) => tab === tabs[index]) ? group : { ...group, tabs };
  });
}

export function followDockReader(root: DockNode, docId: string): DockNode {
  return mapNode(root, (node) => {
    if (node.type !== 'group') return node;
    const tabs = node.tabs.map((tab) => tab.kind === 'companion-notes' && tab.followMode !== 'pinned'
      && tab.scope !== 'doc' && tab.docId !== docId ? { ...tab, docId } : tab);
    return tabs.every((tab, index) => tab === node.tabs[index]) ? node : { ...node, tabs };
  });
}

export function reorderTabInGroup(root: DockNode, groupId: string, fromIndex: number, toIndex: number): DockNode {
  return updateGroup(root, groupId, (group) => {
    if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex) || fromIndex < 0 || toIndex < 0
      || fromIndex >= group.tabs.length || toIndex >= group.tabs.length || fromIndex === toIndex) return group;
    const tabs = [...group.tabs];
    const [tab] = tabs.splice(fromIndex, 1);
    tabs.splice(toIndex, 0, tab);
    return { ...group, tabs };
  });
}

function collapseGroup(root: DockNode, id: string): DockNode | undefined {
  if (root.type === 'group') return root.id === id ? undefined : root;
  const children: DockNode[] = [];
  const sizes: number[] = [];
  let changed = false;
  root.children.forEach((child, index) => {
    const remaining = collapseGroup(child, id);
    changed ||= remaining !== child;
    if (remaining) {
      children.push(remaining);
      sizes.push(root.sizes[index]);
    }
  });
  if (!changed) return root;
  if (children.length <= 1) return children[0];
  return { ...root, children, sizes: children.length === root.children.length ? root.sizes : normalizeDockSizes(sizes, children.length) };
}

function removeTab(root: DockNode, groupId: string, tabId: string): DockNode {
  const group = findGroup(root, groupId);
  const index = group?.tabs.findIndex(({ id }) => id === tabId) ?? -1;
  if (!group || index < 0) return root;
  if (group.tabs.length === 1) return collapseGroup(root, groupId) ?? createDockGroup(groupId);
  return updateGroup(root, groupId, (current) => {
    const tabs = current.tabs.filter(({ id }) => id !== tabId);
    const activeTabId = current.activeTabId === tabId ? tabs[Math.min(index, tabs.length - 1)].id : current.activeTabId;
    return { ...current, tabs, activeTabId };
  });
}

export function closeTab(root: DockNode, groupId: string, tabId: string): DockNode {
  const remaining = removeTab(root, groupId, tabId);
  return remaining !== root && remaining.type === 'split' && !listAllTabs(remaining).length
    ? createDockGroup(groupId) : remaining;
}

export function splitGroupWithTab(
  root: DockNode, targetGroupId: string, dropZone: DockDropZone, tab: DockTab, sourceGroupId?: string,
): DockNode {
  const target = findGroup(root, targetGroupId);
  const source = sourceGroupId ? findGroup(root, sourceGroupId) : undefined;
  const moving = source?.tabs.find(({ id }) => id === tab.id);
  if (!target || (sourceGroupId && !moving)) return root;
  if (dropZone === 'center') {
    if (source === target) return activateTab(root, targetGroupId, tab.id);
    if (!source || !moving) return openTabInGroup(root, targetGroupId, tab);
    const withoutSource = removeTab(root, source.id, moving.id);
    return updateGroup(withoutSource, targetGroupId, (group) => {
      const existing = group.tabs.findIndex((candidate) => sameDockTab(candidate, moving));
      const tabs = existing < 0 ? [...group.tabs, moving]
        : group.tabs.map((candidate, index) => index === existing ? moving : candidate);
      return { ...group, tabs, activeTabId: moving.id };
    });
  }
  if (source === target && target.tabs.length === 1) return root;
  const withoutSource = source && moving ? removeTab(root, source.id, moving.id) : root;
  const ids = nodeIds(root);
  const inserted = createDockGroup(allocateId(ids, 'dock-group'), [moving ?? uniqueTab(withoutSource, tab)]);
  const direction = dropZone === 'left' || dropZone === 'right' ? 'horizontal' : 'vertical';
  const before = dropZone === 'top' || dropZone === 'left';
  return updateGroup(withoutSource, targetGroupId, (group) => ({
    id: allocateId(ids, 'dock-split'), type: 'split', direction,
    children: before ? [inserted, group] : [group, inserted], sizes: [50, 50],
  }));
}

export function splitGroupDirection(root: DockNode, groupId: string, direction: DockDirection): DockNode {
  const group = findGroup(root, groupId);
  if (!group) return root;
  const active = group.tabs.find(({ id }) => id === group.activeTabId);
  if (active) return splitGroupWithTab(root, groupId, direction === 'horizontal' ? 'right' : 'bottom', active);
  const ids = nodeIds(root);
  return updateGroup(root, groupId, (current) => ({
    id: allocateId(ids, 'dock-split'), type: 'split', direction,
    children: [current, createDockGroup(allocateId(ids, 'dock-group'))], sizes: [50, 50],
  }));
}

export function resizeSplit(root: DockNode, splitId: string, dividerIndex: number, nextSizes: readonly number[]): DockNode {
  return mapNode(root, (node) => {
    if (node.type !== 'split' || node.id !== splitId || !Number.isInteger(dividerIndex)
      || dividerIndex < 0 || dividerIndex >= node.children.length - 1) return node;
    const [requestedLeft, requestedRight] = nextSizes.length === node.children.length
      ? [nextSizes[dividerIndex], nextSizes[dividerIndex + 1]] : nextSizes;
    if (!Number.isFinite(requestedLeft) || !Number.isFinite(requestedRight)) return node;
    const pairSize = node.sizes[dividerIndex] + node.sizes[dividerIndex + 1];
    const minimum = Math.min(MIN_PANE_SIZE, 100 / node.children.length, pairSize / 2);
    const left = Math.max(minimum, Math.min(pairSize - minimum, requestedLeft));
    if (Math.abs(node.sizes[dividerIndex] - left) < PERCENT_TOLERANCE) return node;
    const sizes = [...node.sizes];
    sizes[dividerIndex] = left;
    sizes[dividerIndex + 1] = pairSize - left;
    return { ...node, sizes };
  });
}

export const DOCK_PRESET_GROUP_COUNTS: Record<DockLayoutPreset, number> = {
  single: 1, 'split-2': 2, 't-3': 3, 'cols-3': 3, 'grid-2x2': 4,
};

export function applyLayoutPreset(root: DockNode, preset: DockLayoutPreset, fallbackTabs: readonly DockTab[] = []): DockNode {
  const count = DOCK_PRESET_GROUP_COUNTS[preset];
  const priorGroups = listAllGroups(root);
  const tabs = priorGroups.flatMap((group) => group.tabs);
  const usedTabs = new Set(tabs.map(({ id }) => id));
  for (const tab of fallbackTabs) {
    if (tabs.length >= count) break;
    if (tabs.some((candidate) => sameDockTab(candidate, tab))) continue;
    tabs.push(usedTabs.has(tab.id) ? { ...tab, id: allocateId(usedTabs, tab.id) } : tab);
    usedTabs.add(tab.id);
  }
  const ids = nodeIds(root);
  const groups = Array.from({ length: count }, (_, index) => {
    const previous = priorGroups[index];
    const groupTabs = index === count - 1 ? tabs.slice(index) : tabs.slice(index, index + 1);
    const active = groupTabs.find(({ id }) => id === previous?.activeTabId) ?? groupTabs[0];
    if (previous?.activeTabId === (active?.id ?? null)
      && previous.tabs.length === groupTabs.length && previous.tabs.every((tab, position) => tab === groupTabs[position])) return previous;
    return createDockGroup(previous?.id ?? allocateId(ids, 'dock-group'), groupTabs, active?.id ?? null);
  });
  return layoutDockGroups(groups, preset, () => allocateId(ids, 'dock-split'));
}

/** Uses the supplied groups as-is so migration can preserve pane identity and selection. */
export function layoutDockGroups(
  groups: DockTabGroupNode[], preset: DockLayoutPreset, createSplitId: () => string, twoPaneDirection: DockDirection = 'horizontal',
): DockNode {
  const split = (direction: DockDirection, children: DockNode[]): DockSplitNode => ({
    type: 'split', id: createSplitId(), direction, children, sizes: normalizeDockSizes([], children.length),
  });
  switch (preset) {
    case 'single': return groups[0];
    case 'split-2': return split(twoPaneDirection, groups);
    case 't-3': return split('horizontal', [split('vertical', groups.slice(0, 2)), groups[2]]);
    case 'cols-3': return split('horizontal', groups);
    case 'grid-2x2': return split('horizontal', [split('vertical', groups.slice(0, 2)), split('vertical', groups.slice(2))]);
  }
}

export function getDockLayoutPreset(root: DockNode): DockLayoutPreset | undefined {
  if (root.type === 'group') return 'single';
  if (root.children.every(({ type }) => type === 'group')) {
    if (root.children.length === 2) return 'split-2';
    if (root.direction === 'horizontal' && root.children.length === 3) return 'cols-3';
  }
  if (root.direction !== 'horizontal' || root.children.length !== 2) return undefined;
  const [left, right] = root.children;
  const isColumn = (node: DockNode): boolean => node.type === 'split' && node.direction === 'vertical'
    && node.children.length === 2 && node.children.every(({ type }) => type === 'group');
  if (isColumn(left) && isColumn(right)) return 'grid-2x2';
  if (isColumn(left) && right.type === 'group') return 't-3';
}

export function isDockNode(value: unknown): value is DockNode {
  const nodeIds = new Set<string>();
  const tabIds = new Set<string>();
  function validNode(input: unknown): boolean {
    if (!input || typeof input !== 'object') return false;
    const node = input as Record<string, unknown>;
    if (typeof node.id !== 'string' || !node.id || nodeIds.has(node.id)) return false;
    nodeIds.add(node.id);
    if (node.type === 'split') {
      return (node.direction === 'horizontal' || node.direction === 'vertical')
        && Array.isArray(node.children) && node.children.length >= 2
        && Array.isArray(node.sizes) && node.sizes.length === node.children.length
        && node.sizes.every((size) => Number.isFinite(size)) && node.children.every(validNode);
    }
    if (node.type !== 'group' || !Array.isArray(node.tabs)
      || (node.activeTabId !== null && typeof node.activeTabId !== 'string')) return false;
    return node.tabs.every((inputTab: unknown) => {
      if (!inputTab || typeof inputTab !== 'object') return false;
      const tab = inputTab as Record<string, unknown>;
      if (typeof tab.id !== 'string' || !tab.id || tabIds.has(tab.id)) return false;
      tabIds.add(tab.id);
      const resourceTab = ['video', 'image', 'web', 'blockdoc'].includes(String(tab.kind));
      return typeof tab.kind === 'string' && (resourceTab ? typeof tab.resourceId === 'string' && !!tab.resourceId
        : ['pdf', 'docx', 'companion-notes', 'canvas'].includes(tab.kind))
        && [tab.docId, tab.canvasId, tab.title].every((part) => part === undefined || typeof part === 'string')
        && [undefined, 'follow', 'pinned'].includes(tab.followMode as string | undefined)
        && [undefined, 'page', 'doc'].includes(tab.scope as string | undefined)
        && [tab.pinnedPage, tab.pinnedPageNumber].every((page) => page === undefined || Number.isSafeInteger(page) && Number(page) > 0);
    });
  }
  return validNode(value);
}
