import { describe, expect, it } from 'vitest';
import type { CanvasTargetId, InkDocument, MultiPaneRatios, StudyWorkspaceConfig, WorkspaceResourceGroup } from '../../types/ink';
import { listAllTabs } from '../dockLayout';
import { defaultReadingState } from '../libraryState';
import {
  addResourceToConfig, assignPaneResource, collectWorkspaceDocIds, collectWorkspaceTargetIds,
  createNamedCanvasResource, DEFAULT_MULTI_PANE_RATIOS, extractShortLabel, getVisiblePanes,
  getWorkspaceCounts, isTopLevelWorkspace, removeResourceFromConfig, renameResourceInConfig,
  promoteLegacyDocumentScratchpads, reorderResourcesInConfig, resolveCanvasTargetId, resolveClipDestination, resolvePaneTargetId, resolveStudyWorkspace,
  switchLayoutPreset, visiblePaneCount, workspaceHasPdf,
} from '../workspaceModel';

function doc(id: string, kind: InkDocument['kind'], patch: Partial<InkDocument> = {}): InkDocument {
  return {
    id, kind, title: id, folderId: null, tags: [], starred: false, pinned: false, trashedAt: null,
    coverDataUrl: null, sourceSha256: null, pageCount: 4, syncState: 'unsynced',
    readingState: { ...defaultReadingState }, lastOpenedAt: 0, createdAt: 1, updatedAt: 1, ...patch,
  };
}

describe('Study Workspace model', () => {
  it('preserves valid cloud mount and file-origin metadata and drops malformed optional values', () => {
    const root = doc('cloud', 'board');
    const base = resolveStudyWorkspace(root, [root]);
    const externalOrigin = { provider: 'webdav', connectionId: 'nas', remotePath: '/Courses/Notes.pdf',
      fileName: 'Notes.pdf', size: 17 } as const;
    const groups: WorkspaceResourceGroup[] = [{ id: 'mount', name: 'Courses', order: 0, externalMount: {
      provider: 'webdav', connectionId: 'nas', remotePath: '/Courses', label: 'NAS', mountedAt: 22,
    } }, { id: 'legacy', name: 'Old folder', order: 1 }];
    const stored: InkDocument = { ...root, workspace: { ...base,
      groups,
      resources: [...base.resources, { id: 'notes', kind: 'pdf' as const, label: 'Notes', createdAt: 1, externalOrigin }],
    } };
    const normalized = resolveStudyWorkspace(stored, [stored]);
    expect(normalized.groups).toEqual([
      { id: 'mount', name: 'Courses', order: 0, externalMount: {
        provider: 'webdav', connectionId: 'nas', remotePath: '/Courses', label: 'NAS', mountedAt: 22,
      } },
      { id: 'legacy', name: 'Old folder', order: 1 },
    ]);
    expect(normalized.resources.find(({ id }) => id === 'notes')?.externalOrigin).toEqual(externalOrigin);
    expect(JSON.parse(JSON.stringify(normalized.groups))).toEqual(normalized.groups);

    const malformed = { ...stored, workspace: { ...stored.workspace,
      groups: [{ id: 'bad-mount', name: 'Bad', order: 0, externalMount: { provider: 'drive', remotePath: 12 } }],
    } as unknown as StudyWorkspaceConfig };
    expect(resolveStudyWorkspace(malformed, [malformed]).groups?.[0]).not.toHaveProperty('externalMount');
  });

  it('resolves a legacy whiteboard as one canvas and keeps children off the shelf', () => {
    const board = doc('board', 'board', { title: '  Notes.INKOS ' });
    const deck = doc('deck', 'pdf', { parentWorkspaceId: board.id, title: ' Lesson.pptx ' });

    expect(isTopLevelWorkspace(board)).toBe(true);
    expect(isTopLevelWorkspace(deck)).toBe(false);
    expect(extractShortLabel('  Handout .PDF ')).toBe('Handout');
    expect(extractShortLabel('notes.ppt')).toBe('notes');
    expect(extractShortLabel('notes.docx')).toBe('notes');
    expect(resolveStudyWorkspace(board, [board])).toMatchObject({
      layout: 'single', focusedPaneId: 'p0', focusedDocId: null, ratios: DEFAULT_MULTI_PANE_RATIOS,
      panes: [{ paneId: 'p0', resourceId: 'board' }],
      resources: [{ id: 'board', kind: 'canvas', label: '全局画布', targetId: 'board:board' }],
    });
    expect(getWorkspaceCounts(board, [board])).toEqual({ docCount: 0, canvasCount: 1, badgeText: '1 画布' });
    expect(getWorkspaceCounts(board, [board, deck])).toEqual({ docCount: 1, canvasCount: 1, badgeText: '1 资料 · 1 画布' });
    expect(workspaceHasPdf(resolveStudyWorkspace(board, [board, deck]), [board, deck])).toBe(true);
  });

  it.each(['pdf', 'docx'] as const)('resolves a legacy %s and its companion in either mode', (kind) => {
    const source = doc('source', kind, { readingState: { ...defaultReadingState, scratchpadOpen: true } });
    const config = resolveStudyWorkspace(source, [source]);
    const [primary, companion] = getVisiblePanes(config);
    expect(config.layout).toBe('split-2');
    expect(config.focusedDocId).toBe(source.id);
    expect(config.resources.map(({ id, targetId, label }) => [id, targetId, label])).toEqual([
      ['source', undefined, 'source'], ['canvas:source', 'workspace-canvas:source:canvas:source', '全局画布'],
      ['companion:source', undefined, '随页笔记'],
    ]);
    expect(resolvePaneTargetId(primary, config, [source], new Map([['source', 2]]))).toBe(`${kind}-page:source:2`);
    expect(resolvePaneTargetId(companion, config, [source], { source: 3 })).toBe('pdf-scratch-page:source:3');
    expect(resolvePaneTargetId({ ...companion, companionMode: 'canvas' }, config, [source])).toBe('workspace-canvas:source:canvas:source');
    expect(listAllTabs(config.dockRoot)).toContainEqual(expect.objectContaining({ kind: 'canvas', title: '全局画布' }));
    expect(workspaceHasPdf(config, [source])).toBe(kind === 'pdf');
    expect(getVisiblePanes(switchLayoutPreset(config, 'single'))).toEqual([primary]);
  });

  it('normalizes ratios, panes and missing child resources on a persisted workspace', () => {
    const root = doc('root', 'board');
    const normal = resolveStudyWorkspace(root, [root]);
    const child = doc('child', 'docx', { parentWorkspaceId: root.id });
    const unrelated = doc('outside', 'pdf');
    const ratios: MultiPaneRatios = {
      'split-2': [2, 6], 'split-3-t': { leftWidth: 0, leftTopHeight: 0.7 }, 'split-3-col': [1, 0, 1],
    };
    const stored = {
      ...normal, dockRoot: undefined, activeGroupId: undefined, ratios, layout: 'split-2' as const,
      panes: [{ paneId: 'p0', resourceId: 'root' }, { paneId: 'p1', resourceId: 'deleted' }, { paneId: 'p0', resourceId: 'root' }],
      focusedPaneId: 'p1', focusedDocId: unrelated.id,
    };

    const resolved = resolveStudyWorkspace({ ...root, workspace: stored }, [root, child, unrelated]);
    expect(resolved.resources.map(({ id }) => id)).toEqual(['root', 'child', 'companion:root']);
    expect(resolved.panes).toEqual([{ paneId: 'p0', resourceId: 'root' }, { paneId: 'p1', resourceId: 'child' }]);
    expect(resolved.focusedDocId).toBe(child.id);
    expect(resolved.ratios).toEqual({
      'split-2': [0.25, 0.75], 'split-3-t': { leftWidth: 0.48, leftTopHeight: 0.7 }, 'split-3-col': [0.34, 0.33, 0.33],
    });
    expect(stored.panes[1].resourceId).toBe('deleted');
  });

  it('resolves virtual page positions and gives pinned companions priority over visible canvases', () => {
    const source = doc('source', 'pdf', { virtualPages: [{ id: 10, afterPage: 1, paper: 'blank' }] });
    const other = doc('other', 'pdf', { parentWorkspaceId: source.id });
    const docs = [source, other];
    const single = resolveStudyWorkspace(source, docs);
    const split = switchLayoutPreset(single, 'split-2');
    const [primary, companion] = split.panes;
    expect(resolvePaneTargetId(primary, split, docs, { source: 2 })).toBe('pdf-page:source:10');
    expect(resolvePaneTargetId(companion, split, docs, { source: { pageId: 10 } })).toBe('pdf-scratch-page:source:10');
    expect(resolveClipDestination(single, 'source', 10, docs)).toEqual({ targetId: 'pdf-scratch-page:source:10' });
    expect(resolveClipDestination(split, 'source', 10, docs)).toEqual({ targetId: 'pdf-scratch-page:source:10', paneId: 'p1' });

    const canvasSplit = { ...split, panes: [primary, { ...companion, companionMode: 'canvas' as const }] };
    expect(resolveClipDestination(canvasSplit, 'source', 10, docs)).toEqual({ targetId: 'workspace-canvas:source:canvas:source', paneId: 'p1' });
    const pinnedPage = { docId: 'other', pageId: 2, pageNumber: 2 };
    const three = switchLayoutPreset(split, 'split-3-t');
    const pinned = { ...three, dockRoot: undefined, panes: [primary, { ...companion, pinnedPage }, three.panes[2]] };
    expect(three.panes[2].resourceId).toBe('canvas:source');
    expect(resolvePaneTargetId(pinned.panes[1], pinned, docs)).toBe('pdf-scratch-page:other:2');
    expect(resolveClipDestination(pinned, 'source', 10, docs)).toEqual({ targetId: 'pdf-scratch-page:other:2', paneId: 'p1' });
    const trashed = { ...other, trashedAt: 12 };
    const normalized = resolveStudyWorkspace({ ...source, workspace: pinned }, [source, trashed]);
    expect(normalized.panes[1].pinnedPage).toBeNull();
    expect(normalized.resources.some(({ docId }) => docId === trashed.id)).toBe(false);
    expect(collectWorkspaceDocIds(source.id, [source, trashed])).toContain(trashed.id);
  });

  it('retains pane assignments and ratios across layouts and repairs panes when resources change', () => {
    const root = doc('root', 'board');
    const single = resolveStudyWorkspace(root, [root]);
    const canvas = createNamedCanvasResource(root.id, '  Formulas ', 13, 'formulas');
    const split = switchLayoutPreset(addResourceToConfig(single, canvas), 'split-2');
    expect(getVisiblePanes(split)).toEqual([{ paneId: 'p0', resourceId: 'root' }, { paneId: 'p1', resourceId: 'formulas' }]);
    expect(visiblePaneCount('split-3-col')).toBe(3);
    const three = switchLayoutPreset(split, 'split-3-col');
    const autoCanvas = three.resources[2];
    expect(autoCanvas.targetId).toBe(`workspace-canvas:root:${autoCanvas.id}`);
    expect(three.ratios).toBe(single.ratios);
    expect(switchLayoutPreset(switchLayoutPreset(three, 'single'), 'split-3-t').panes).toEqual(three.panes);
    expect(assignPaneResource(three, 'p0', 'formulas').panes[0].resourceId).toBe('formulas');
    expect(assignPaneResource(three, 'p0', 'missing')).toBe(three);

    const renamed = renameResourceInConfig(three, 'formulas', ' Calculations ');
    const ordered = reorderResourcesInConfig(renamed, ['formulas', 'missing', 'formulas']);
    expect(ordered.resources.map(({ label }) => label)).toEqual(['Calculations', '全局画布', '全局画布']);
    const removed = removeResourceFromConfig(ordered, 'formulas');
    expect(removed.layout).toBe('split-2');
    expect(getVisiblePanes(removed).map(({ resourceId }) => resourceId)).toEqual(['root', autoCanvas.id]);
    expect(removed.ratios['split-2'][0]).toBeCloseTo(34 / 67);
    expect(removed.ratios['split-2'][1]).toBeCloseTo(33 / 67);
    const recreated = switchLayoutPreset(removeResourceFromConfig(three, autoCanvas.id), 'split-3-t');
    expect(recreated.resources[2].targetId).not.toBe(autoCanvas.targetId);
  });

  it('binds an empty global canvas in place and retains custom names', () => {
    const root = doc('root', 'board');
    const child = doc('source', 'pdf', { title: 'Handout.pdf', parentWorkspaceId: root.id });
    const base = resolveStudyWorkspace(root, [root, child]);
    const custom = createNamedCanvasResource(root.id, 'Sketches', 1, 'sketches');
    const config = addResourceToConfig(base, custom);
    const targetId = 'pdf-scratch-doc:source';
    const content = new Set<CanvasTargetId>([targetId]);
    const promoted = promoteLegacyDocumentScratchpads(config, root, [child], content);
    expect(promoted.resources.filter(({ kind }) => kind === 'canvas')).toEqual([
      { ...base.resources[0], legacyTargetId: targetId }, custom,
    ]);
    expect(resolveCanvasTargetId(promoted.resources[0])).toBe(targetId);
    expect(resolvePaneTargetId(promoted.panes[0], promoted, [root, child])).toBe(targetId);
    expect(resolveClipDestination(promoted, child.id, 1, [root, child])).toEqual({ targetId, paneId: 'p0' });
    expect(promoteLegacyDocumentScratchpads(promoted, root, [child], content)).toEqual(promoted);
  });

  it('opens separate global canvas tabs when the default and multiple legacy targets contain data', () => {
    const root = doc('source', 'pdf', { title: 'Handout.pdf' });
    const child = doc('appendix', 'pdf', { title: 'Appendix.pdf', parentWorkspaceId: root.id });
    const base = resolveStudyWorkspace(root, [root, child]);
    const primary = base.resources.find(({ kind }) => kind === 'canvas')!;
    const targets = new Set<CanvasTargetId>([primary.targetId!, 'pdf-scratch-doc:source', 'pdf-scratch-doc:appendix']);
    const promoted = promoteLegacyDocumentScratchpads(base, root, [child], targets);
    const canvases = promoted.resources.filter(({ kind }) => kind === 'canvas');
    expect(canvases.map(resolveCanvasTargetId)).toEqual([...targets]);
    expect(canvases.map(({ label }) => label)).toEqual(['全局画布', '全局画布 · Handout', '全局画布 · Appendix']);
    expect(listAllTabs(promoted.dockRoot).filter(({ kind }) => kind === 'canvas').map(({ canvasId }) => canvasId))
      .toEqual(canvases.map(({ id }) => id));
  });

  it('exposes the old default canvas directly and preserves its backing target', () => {
    const root = doc('source', 'pdf');
    const base = resolveStudyWorkspace(root, [root]);
    const primary = base.resources.find(({ kind }) => kind === 'canvas')!;
    const targetId = 'pdf-scratch-doc:source' as const;
    const legacy = {
      ...base, dockRoot: undefined,
      resources: base.resources.map((resource) => resource === primary ? { ...primary, targetId, label: '专题画布' } : resource),
    };
    const normalized = promoteLegacyDocumentScratchpads(legacy, root, [], new Set([targetId]));
    expect(normalized.resources.filter(({ kind }) => kind === 'canvas'))
      .toEqual([{ ...primary, targetId, label: '全局画布' }]);
    expect(listAllTabs(normalized.dockRoot).filter(({ kind }) => kind === 'canvas'))
      .toEqual([{ id: primary.id, kind: 'canvas', canvasId: primary.id, title: '全局画布' }]);
  });

  it('collects unique targets belonging to the root or its children', () => {
    const root = doc('ws', 'board');
    const child = doc('doc:child', 'pdf', { parentWorkspaceId: root.id });
    const another = doc('ws-other', 'board');
    const docs = [root, child, another];
    expect(collectWorkspaceDocIds(root.id, docs)).toEqual(['ws', 'doc:child']);
    expect(collectWorkspaceTargetIds(root.id, docs, {
      strokesByTarget: { 'board:ws': [], 'pdf-page:doc:child:3': [], 'board:ws-other': [] },
      notesByTarget: { 'board:ws': [], 'workspace-canvas:ws:one': [], 'workspace-canvas:ws-other:one': [] },
      clipsByTarget: { 'pdf-scratch-page:doc:child:3': [], 'pdf-scratch-doc:ws-other': [] },
      imagesByTarget: { 'workspace-canvas:ws:one': [] },
    })).toEqual(['board:ws', 'pdf-page:doc:child:3', 'workspace-canvas:ws:one', 'pdf-scratch-page:doc:child:3']);
  });
});
