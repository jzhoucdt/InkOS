import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { InkDocument, StudyWorkspaceConfig } from '../../types/ink';
import {
  activateTab, applyLayoutPreset, closeTab, createDockGroup, findGroup, findTabLocation, getDockLayoutPreset,
  isDockNode, listAllGroups, listAllTabs, normalizeDockSizes, openTabInGroup, reorderTabInGroup, resizeSplit,
  splitGroupDirection, splitGroupWithTab, type DockNode, type DockSplitNode, type DockTab,
} from '../dockLayout';
import { defaultReadingState } from '../libraryState';
import { resolveFocusedContext } from '../focusedContext';
import {
  createNamedCanvasResource, DEFAULT_MULTI_PANE_RATIOS, dockTabForResource, getDockResources,
  removeResourceFromConfig, resolveDockTabTargetId, resolvePaneTargetId, resolveStudyWorkspace, withDockLayout,
} from '../workspaceModel';

const pdf: DockTab = { id: 'pdf', kind: 'pdf', docId: 'book' };
const docx: DockTab = { id: 'docx', kind: 'docx', docId: 'handout' };
const notes: DockTab = {
  id: 'notes', kind: 'companion-notes', docId: 'book', followMode: 'pinned', pinnedPage: 20, pinnedPageNumber: 2,
};
const canvas: DockTab = { id: 'canvas', kind: 'canvas', canvasId: 'topic' };
const extra: DockTab = { id: 'extra', kind: 'canvas', canvasId: 'extra-topic' };
const initial = createDockGroup('left', [pdf]);

function split(node: DockNode): DockSplitNode {
  expect(node.type).toBe('split');
  if (node.type !== 'split') throw new Error('Expected a split');
  return node;
}

function fixtureDocument(id: string, kind: InkDocument['kind'], patch: Partial<InkDocument> = {}): InkDocument {
  return {
    id, kind, title: id, folderId: null, tags: [], starred: false, pinned: false, trashedAt: null,
    coverDataUrl: null, sourceSha256: null, pageCount: 3, syncState: 'unsynced',
    readingState: { ...defaultReadingState }, lastOpenedAt: 0, createdAt: 1, updatedAt: 1, ...patch,
  };
}

describe('recursive docking operations', () => {
  it.each([
    ['left', 'horizontal', [docx, pdf]],
    ['right', 'horizontal', [pdf, docx]],
    ['top', 'vertical', [docx, pdf]],
    ['bottom', 'vertical', [pdf, docx]],
  ] as const)('makes a %s sibling on the correct axis and preserves the original group', (zone, direction, tabs) => {
    const root = split(splitGroupWithTab(initial, initial.id, zone, docx));
    expect(root.direction).toBe(direction);
    expect(root.sizes).toEqual([50, 50]);
    expect(listAllTabs(root)).toEqual(tabs);
    expect(findGroup(root, initial.id)).toBe(initial);
    expect(findTabLocation(root, docx.id)).toMatchObject({ index: 0, tab: docx });
  });

  it('merges and reorders tabs, reactivates an existing peer and preserves other branches', () => {
    const root = splitGroupWithTab(initial, initial.id, 'right', canvas);
    const right = findTabLocation(root, canvas.id)!.group;
    const merged = splitGroupWithTab(root, initial.id, 'center', docx);
    expect(findGroup(merged, right.id)).toBe(right);
    expect(findGroup(merged, initial.id)).toMatchObject({ tabs: [pdf, docx], activeTabId: docx.id });
    const reordered = reorderTabInGroup(merged, initial.id, 1, 0);
    expect(findGroup(reordered, initial.id)).toMatchObject({ tabs: [docx, pdf], activeTabId: docx.id });
    const activated = openTabInGroup(reordered, initial.id, { ...pdf, id: 'same-doc-new-id' });
    expect(findGroup(activated, initial.id)).toMatchObject({ tabs: [docx, pdf], activeTabId: pdf.id });
    expect(activateTab(activated, initial.id, docx.id)).toEqual(reordered);
    expect(activateTab(activated, initial.id, 'missing')).toBe(activated);
    expect(reorderTabInGroup(activated, initial.id, 3, 0)).toBe(activated);
  });

  it('moves tabs across groups and collapses emptied branches without changing moved tab IDs', () => {
    const root = splitGroupWithTab(initial, initial.id, 'right', notes);
    const source = findTabLocation(root, notes.id)!.group;
    const merged = splitGroupWithTab(root, initial.id, 'center', notes, source.id);
    expect(merged).toMatchObject({ id: initial.id, tabs: [pdf, notes], activeTabId: notes.id });
    const nested = splitGroupWithTab(root, initial.id, 'top', notes, source.id);
    expect(split(nested).direction).toBe('vertical');
    expect(listAllTabs(nested)).toEqual([notes, pdf]);
    expect(findTabLocation(nested, notes.id)?.tab).toBe(notes);
    expect(findGroup(nested, source.id)).toBeUndefined();
    expect(splitGroupWithTab(root, source.id, 'left', notes, source.id)).toBe(root);
    expect(splitGroupWithTab(root, initial.id, 'center', notes, 'missing')).toBe(root);
  });

  it('keeps the moving companion binding when the drop group already contains that peer', () => {
    const existing: DockTab = { ...notes, id: 'older-notes', followMode: 'follow', scope: 'doc' };
    const left = createDockGroup(initial.id, [pdf, existing]);
    const root = splitGroupWithTab(left, left.id, 'right', notes);
    const source = findTabLocation(root, notes.id)!.group;
    const merged = splitGroupWithTab(root, left.id, 'center', notes, source.id);
    expect(merged).toEqual(createDockGroup(left.id, [pdf, notes], notes.id));
  });

  it('opens a pin for the original document even when its tab ID now follows another reader', () => {
    const following: DockTab = { id: 'companion:book', kind: 'companion-notes', docId: 'other', followMode: 'follow' };
    const group = createDockGroup('notes', [following]);
    const opened = openTabInGroup(group, group.id, { ...notes, id: following.id });
    expect(listAllTabs(opened).map(({ docId }) => docId)).toEqual(['other', 'book']);
    expect(findGroup(opened, group.id)?.activeTabId).not.toBe(following.id);
    expect(isDockNode(opened)).toBe(true);
  });

  it('splits a tab out of its own group and quick splits duplicate the active view with a distinct ID', () => {
    const group = createDockGroup(initial.id, [pdf, docx], docx.id);
    const root = splitGroupWithTab(group, group.id, 'right', docx, group.id);
    expect(findGroup(root, group.id)).toEqual(initial);
    expect(listAllTabs(root)).toEqual([pdf, docx]);
    const quickSplit = splitGroupDirection(root, group.id, 'vertical');
    const doubled = listAllTabs(quickSplit).filter(({ docId }) => docId === pdf.docId);
    expect(doubled.map(({ id }) => id)).toEqual(['pdf', 'pdf-2']);
    expect(split(split(quickSplit).children[0]).direction).toBe('vertical');
    expect(listAllTabs(splitGroupDirection(createDockGroup('empty'), 'empty', 'horizontal'))).toEqual([]);
  });

  it('collapses multiple split levels and selects a neighbor when closing the active tab', () => {
    const root = splitGroupWithTab(initial, initial.id, 'right', docx);
    const right = findTabLocation(root, docx.id)!.group;
    const twoRight = splitGroupWithTab(root, right.id, 'bottom', notes);
    const notesGroup = findTabLocation(twoRight, notes.id)!.group;
    const threeRight = splitGroupWithTab(twoRight, notesGroup.id, 'bottom', canvas);
    expect(split(threeRight).children[0]).toBe(initial);
    const rightTree = split(split(threeRight).children[1]);
    expect(rightTree.direction).toBe('vertical');
    expect(split(rightTree.children[1]).direction).toBe('vertical');
    const three = closeTab(threeRight, findTabLocation(threeRight, canvas.id)!.group.id, canvas.id);
    expect(three).toEqual(twoRight);
    const two = closeTab(three, notesGroup.id, notes.id);
    expect(two).toEqual(root);
    const one = closeTab(two, right.id, docx.id);
    expect(one).toBe(initial);
    const stacked = createDockGroup(initial.id, [pdf, docx, notes], docx.id);
    expect(closeTab(stacked, initial.id, docx.id)).toEqual(createDockGroup(initial.id, [pdf, notes], notes.id));
    expect(closeTab(one, initial.id, pdf.id)).toEqual(createDockGroup(initial.id));
  });

  it('resizes adjacent children only, normalizing and clamping both divider limits', () => {
    const group = createDockGroup('start', [pdf, docx, notes]);
    const root = split(applyLayoutPreset(group, 'cols-3'));
    const moved = split(resizeSplit(root, root.id, 1, [0, 200]));
    expect(moved.sizes[0]).toBe(root.sizes[0]);
    expect(moved.sizes[1]).toBe(12);
    expect(moved.sizes.reduce((sum, size) => sum + size, 0)).toBeCloseTo(100);
    const reverse = split(resizeSplit(moved, root.id, 1, [moved.sizes[0], 100, -20]));
    expect(reverse.sizes[2]).toBe(12);
    expect(reverse.children).toBe(root.children);
    expect(resizeSplit(reverse, root.id, 6, [50, 50])).toBe(reverse);
    expect(resizeSplit(reverse, root.id, 1, [NaN, 20])).toBe(reverse);
    expect(normalizeDockSizes([999, 1, 1], 3)).toEqual([76, 12, 12]);
    expect(normalizeDockSizes([], 10)).toEqual(Array<number>(10).fill(10));
  });

  it.each([
    ['single', 1], ['split-2', 2], ['t-3', 3], ['cols-3', 3], ['grid-2x2', 4],
  ] as const)('applies the %s tree and stacks overflow in the last group', (preset, count) => {
    const tabs = [pdf, docx, notes, canvas, extra];
    const root = applyLayoutPreset(createDockGroup('start', tabs, notes.id), preset);
    const groups = listAllGroups(root);
    expect(getDockLayoutPreset(root)).toBe(preset);
    expect(groups).toHaveLength(count);
    expect(groups.at(-1)?.tabs).toEqual(tabs.slice(count - 1));
    expect(listAllTabs(root)).toEqual(tabs);
    expect(isDockNode(root)).toBe(true);
    if (preset === 't-3') expect(split(split(root).children[0]).direction).toBe('vertical');
    if (preset === 'grid-2x2') expect(split(root).children.map((node) => split(node).direction)).toEqual(['vertical', 'vertical']);
    if (preset === 'single') expect(groups[0].activeTabId).toBe(notes.id);
  });

  it('uses unique fallback peers for unfilled preset groups and does not invent resources', () => {
    const root = applyLayoutPreset(initial, 'grid-2x2', [pdf, docx, canvas]);
    expect(listAllGroups(root).map(({ tabs }) => tabs)).toEqual([[pdf], [docx], [canvas], []]);
  });

  it('moves the sole tab into an empty preset group and returns to one group on final close', () => {
    const root = applyLayoutPreset(initial, 'grid-2x2');
    const target = listAllGroups(root)[3];
    const moved = splitGroupWithTab(root, target.id, 'center', pdf, initial.id);
    expect(findGroup(moved, target.id)).toEqual(createDockGroup(target.id, [pdf]));
    expect(closeTab(moved, target.id, pdf.id)).toEqual(createDockGroup(target.id));
  });
});

describe('dock migration and persistence', () => {
  const book = fixtureDocument('book', 'pdf', { virtualPages: [{ id: 20, afterPage: 1, paper: 'blank' }] });
  const handout = fixtureDocument('handout', 'docx', { parentWorkspaceId: book.id });
  const topic = createNamedCanvasResource(book.id, 'Topic', 1, 'topic');
  const base = resolveStudyWorkspace(book, [book, handout]);
  const resources = [...base.resources, topic];
  const original = (layout: string): StudyWorkspaceConfig => ({
    version: 1, isStudyWorkspace: true, layout: layout as StudyWorkspaceConfig['layout'],
    resources, ratios: DEFAULT_MULTI_PANE_RATIOS, focusedPaneId: 'notes', focusedDocId: book.id,
    panes: [
      { paneId: 'primary', resourceId: book.id },
      { paneId: 'notes', resourceId: 'companion:book', companionMode: 'page',
        pinnedPage: { docId: book.id, pageId: 20, pageNumber: 2 }, activeCanvasResourceId: topic.id },
      { paneId: 'typed', resourceId: handout.id },
      { paneId: 'topic', resourceId: topic.id },
    ],
  });

  it.each([
    ['single', 'single', 1], ['split-horizontal', 'split-2', 2], ['split-vertical', 'split-2', 2],
    ['split-2', 'split-2', 2], ['triple', 't-3', 3], ['split-3-t', 't-3', 3],
    ['split-3-col', 'cols-3', 3], ['quad', 'grid-2x2', 4],
  ] as const)('migrates %s while keeping every legacy assignment and pin', (layout, preset, count) => {
    const config = resolveStudyWorkspace({ ...book, workspace: original(layout) }, [book, handout]);
    expect(config.dockPreset).toBe(preset);
    expect(listAllGroups(config.dockRoot)).toHaveLength(count);
    if (layout === 'split-vertical') expect(split(config.dockRoot).direction).toBe('vertical');
    expect(config.activeGroupId).toBe(count === 1 ? 'primary' : 'notes');
    const open = listAllTabs(config.dockRoot);
    expect(open.map(({ kind }) => kind)).toEqual(count <= 2
      ? ['pdf', 'companion-notes', 'canvas', 'docx'] : ['pdf', 'companion-notes', 'canvas', 'docx', 'canvas']);
    expect(open[1]).toMatchObject({ docId: book.id, pinnedPage: 20, pinnedPageNumber: 2, followMode: 'pinned' });
    expect(resolveDockTabTargetId(open[1], config, [book, handout])).toBe('pdf-scratch-page:book:20');
    expect(resolveDockTabTargetId(open[2], config, [book, handout])).toBe('workspace-canvas:book:topic');
    expect(isDockNode(config.dockRoot)).toBe(true);
  });

  it('follows reader focus across panes without moving a pin or a legacy document canvas', () => {
    const other = fixtureDocument('other', 'pdf', { parentWorkspaceId: book.id });
    const docs = [book, other];
    const config = resolveStudyWorkspace(book, docs);
    const following: DockTab = { id: 'companion:book', kind: 'companion-notes', docId: book.id };
    const dockRoot: DockNode = {
      type: 'split', id: 'split', direction: 'horizontal', sizes: [30, 30, 40],
      children: [initial, createDockGroup('right', [{ id: other.id, kind: 'pdf', docId: other.id }]),
        createDockGroup('writing', [following, { ...notes, docId: other.id, pinnedPage: 1 },
          { id: 'legacy', kind: 'companion-notes', docId: book.id, scope: 'doc' }])],
    };
    const workspace = resolveStudyWorkspace({ ...book, workspace: { ...config, dockRoot, activeGroupId: 'right' } }, docs);
    const pages = { book: 2, other: 3 };
    const target = (layout: typeof workspace, id: string) =>
      resolveDockTabTargetId(findTabLocation(layout.dockRoot, id)!.tab, layout, docs, pages);
    expect(target(workspace, following.id)).toBe('pdf-scratch-page:other:3');
    const writing = withDockLayout(workspace, workspace.dockRoot, 'writing');
    expect(writing.focusedDocId).toBe(other.id);
    expect(resolvePaneTargetId(writing.panes[2], writing, docs, pages)).toBe('pdf-scratch-page:other:3');
    expect(resolveFocusedContext({ ...book, workspace: writing }, docs, pages))
      .toMatchObject({ targetId: 'pdf-scratch-page:other:3', ownerDoc: { id: other.id } });
    const back = withDockLayout(writing, writing.dockRoot, initial.id);
    expect(target(back, following.id)).toBe('pdf-scratch-page:book:20');
    expect(target(back, notes.id)).toBe('pdf-scratch-page:other:1');
    expect(target(back, 'legacy')).toBe('pdf-scratch-doc:book');
    expect(target(writing, 'legacy')).toBe('pdf-scratch-doc:book');
  });

  it('migrates a legacy document-scope pane to the canvas that owns its target', () => {
    const legacy = original('split-2');
    legacy.panes[1] = { ...legacy.panes[1], companionScope: 'doc', companionDocId: book.id };
    const config = resolveStudyWorkspace({ ...book, workspace: legacy }, [book, handout]);
    expect(getDockResources(config).map(({ id }) => id)).toEqual([book.id, 'canvas:book', 'companion:book', handout.id, topic.id, 'legacy-canvas:book']);
    const group = findGroup(config.dockRoot, 'notes')!;
    expect(group.tabs[0]).toMatchObject({ kind: 'canvas', canvasId: 'legacy-canvas:book' });
    expect(resolveDockTabTargetId(group.tabs[0], config, [book, handout])).toBe('pdf-scratch-doc:book');
    expect(dockTabForResource(config.resources[2], { ...config, focusedDocId: handout.id }).docId).toBe(handout.id);
    expect(dockTabForResource(config.resources[2], { ...config, focusedDocId: handout.id }, book.id).docId).toBe(book.id);
  });

  it('deduplicates a document-scope tab against its canvas and retains a pin on another PDF', () => {
    const other = fixtureDocument('other', 'pdf', { parentWorkspaceId: book.id });
    const legacy = original('split-2');
    legacy.resources = legacy.resources.map((resource) => resource.id === 'canvas:book'
      ? { ...resource, targetId: 'pdf-scratch-doc:book', label: '专题画布' } : resource);
    legacy.dockRoot = createDockGroup('notes', [
      { id: 'legacy', kind: 'companion-notes', docId: book.id, scope: 'doc' },
      { id: 'global', kind: 'canvas', canvasId: 'canvas:book' },
      { ...notes, docId: other.id, pinnedPage: 2 },
    ], 'legacy');
    const docs = [book, handout, other];
    const config = resolveStudyWorkspace({ ...book, workspace: legacy }, docs);
    const group = findGroup(config.dockRoot, 'notes')!;
    expect(group.activeTabId).toBe('global');
    expect(group.tabs[1].scope).toBe('page');
    expect(group.tabs.map((tab) => resolveDockTabTargetId(tab, config, docs)))
      .toEqual(['pdf-scratch-doc:book', 'pdf-scratch-page:other:2']);
  });

  it('round trips layout, active group, active tab, and stable pins through IndexedDB', async () => {
    try {
      const migrated = resolveStudyWorkspace({ ...book, workspace: original('quad') }, [book, handout]);
      const splitRoot = split(migrated.dockRoot);
      const tree = resizeSplit(splitRoot, splitRoot.id, 0, [69, 31]);
      const workspace = withDockLayout(migrated, tree, 'notes');
      await inkDb.documents.put({ ...book, workspace });
      const persisted = await inkDb.documents.get(book.id);
      const restored = resolveStudyWorkspace(persisted!, [book, handout]);
      expect(restored.dockRoot).toEqual(tree);
      expect(restored.activeGroupId).toBe('notes');
      expect(restored.focusedPaneId).toBe('notes');
      expect(findGroup(restored.dockRoot, 'notes')?.activeTabId).toBe('companion:book');
      expect(restored.panes.find(({ paneId }) => paneId === 'notes')?.pinnedPage)
        .toEqual({ docId: book.id, pageId: 20, pageNumber: 2 });
      const removed = removeResourceFromConfig(restored, topic.id);
      expect(listAllTabs(removed.dockRoot!).filter(({ canvasId }) => canvasId === topic.id)).toEqual([]);
      expect(listAllGroups(removed.dockRoot!)).toHaveLength(3);
    } finally {
      await inkDb.delete();
    }
  });
});
