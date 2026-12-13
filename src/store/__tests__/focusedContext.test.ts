import { describe, expect, it } from 'vitest';
import type { InkDocument } from '../../types/ink';
import { createDockGroup, listAllGroups, openTabInGroup } from '../dockLayout';
import { defaultReadingState } from '../libraryState';
import { createNamedCanvasResource, resolveStudyWorkspace } from '../workspaceModel';
import { resolveFocusedContext } from '../focusedContext';

function document(id: string, kind: InkDocument['kind'], patch: Partial<InkDocument> = {}): InkDocument {
  return {
    id, kind, title: id, folderId: null, tags: [], starred: false, pinned: false, trashedAt: null,
    coverDataUrl: null, sourceSha256: null, pageCount: 4, syncState: 'unsynced',
    readingState: { ...defaultReadingState }, lastOpenedAt: 0, createdAt: 1, updatedAt: 1, ...patch,
  };
}

describe('FocusedContext', () => {
  it('resolves the active child PDF and its live page', () => {
    const root = document('workspace', 'board');
    const pdf = document('source', 'pdf', { parentWorkspaceId: root.id });
    const initial = resolveStudyWorkspace(root, [root, pdf]);
    const group = listAllGroups(initial.dockRoot)[0];
    const dockRoot = openTabInGroup(initial.dockRoot, group.id, {
      id: pdf.id, kind: 'pdf', docId: pdf.id, title: pdf.title,
    });
    const context = resolveFocusedContext({ ...root, workspace: { ...initial, dockRoot } }, [root, pdf], { [pdf.id]: 3 });

    expect(context).toMatchObject({
      workspaceId: root.id, groupId: group.id, kind: 'pdf', targetId: 'pdf-page:source:3',
      ownerDoc: pdf, readerDoc: pdf, livePage: 3, pageCount: 4, resource: { id: pdf.id },
    });
  });

  it('resolves a named canvas to its storage target and workspace owner', () => {
    const root = document('workspace', 'board');
    const initial = resolveStudyWorkspace(root, [root]);
    const resource = createNamedCanvasResource(root.id, 'Notes', 2, 'notes');
    const group = listAllGroups(initial.dockRoot)[0];
    const dockRoot = openTabInGroup(initial.dockRoot, group.id, {
      id: resource.id, kind: 'canvas', canvasId: resource.id, title: resource.label,
    });
    const context = resolveFocusedContext({ ...root, workspace: {
      ...initial, resources: [...initial.resources, resource], dockRoot,
    } }, [root]);

    expect(context).toMatchObject({ kind: 'canvas', targetId: resource.targetId, ownerDoc: root, resource });
    expect(context?.readerDoc).toBeNull();
  });

  it('returns an empty context when the active dock group has no tabs', () => {
    const root = document('workspace', 'board');
    const initial = resolveStudyWorkspace(root, [root]);
    const emptyDock = createDockGroup('empty');
    const workspace = { ...initial, dockRoot: emptyDock, activeGroupId: emptyDock.id };

    expect(resolveFocusedContext({ ...root, workspace }, [root])).toMatchObject({
      kind: 'empty', groupId: 'empty', tab: null, targetId: null, ownerDoc: null,
    });
  });

  it('uses the focused dock group rather than a previously active group', () => {
    const root = document('workspace', 'board');
    const pdf = document('source', 'docx', { parentWorkspaceId: root.id });
    const initial = resolveStudyWorkspace(root, [root, pdf]);
    const [main] = listAllGroups(initial.dockRoot);
    const side = createDockGroup('side', [{ id: pdf.id, kind: 'docx', docId: pdf.id, title: pdf.title }]);
    const dockRoot = { type: 'split' as const, id: 'split', direction: 'horizontal' as const,
      children: [main, side], sizes: [50, 50] };

    const context = resolveFocusedContext({ ...root, workspace: { ...initial, dockRoot, activeGroupId: side.id } }, [root, pdf]);
    expect(context).toMatchObject({ groupId: 'side', kind: 'docx', targetId: 'docx-page:source:1', ownerDoc: pdf });
  });
});
