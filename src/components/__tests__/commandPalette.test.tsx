// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { indexFtsEntries, type FtsEntry } from '../../db/ftsIndex';
import { inkDb } from '../../db/inkDb';
import { findGroup } from '../../store/dockLayout';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { addResourceToConfig, resolveStudyWorkspace } from '../../store/workspaceModel';
import { CommandPalette } from '../CommandPalette';

const noop = () => undefined;

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.open();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
});

afterEach(async () => {
  cleanup();
  await flushLibrary();
  await inkDb.delete();
  vi.unstubAllGlobals();
});

it('opens the child PDF from a title search using its dock resource ID', async () => {
  const root = newDocument('board', 'Research workspace', 'research');
  const child = { ...newDocument('pdf', 'Spectral analysis.pdf', 'spectral'), parentWorkspaceId: root.id };
  const workspace = {
    ...root,
    workspace: addResourceToConfig(resolveStudyWorkspace(root, []), {
      id: 'spectral-resource', docId: child.id, kind: 'pdf', sourceType: 'pdf', label: 'Spectral analysis', createdAt: child.createdAt,
    }),
  };
  await inkDb.documents.bulkPut([workspace, child]);
  useInkStore.setState({ documents: [workspace, child] });

  const onClose = vi.fn();
  render(<CommandPalette actions={[]} onFilter={noop} onJump={noop} onClose={onClose} />);
  const search = screen.getByRole('textbox', { name: '搜索文档和内容' });
  fireEvent.change(search, { target: { value: child.title } });
  fireEvent.keyDown(search, { key: 'Enter' });

  const state = useInkStore.getState();
  expect(state.activeTabId).toBe(root.id);
  expect(state.openTabIds).toEqual([root.id]);
  const saved = state.documents.find(({ id }) => id === root.id)!;
  const config = resolveStudyWorkspace(saved, state.documents);
  const group = findGroup(config.dockRoot, config.activeGroupId);
  expect(group?.tabs.find(({ id }) => id === group.activeTabId)).toMatchObject({ kind: 'pdf', docId: child.id });
  expect(onClose).toHaveBeenCalledOnce();
});

it('keeps indexed hits for a live child and omits title and content hits for unavailable parents', async () => {
  const root = newDocument('board', 'Research workspace', 'research');
  const trashed = { ...newDocument('board', 'Archive workspace', 'archive'), trashedAt: 1 };
  const live = { ...newDocument('pdf', 'Spectral live.pdf', 'live'), parentWorkspaceId: root.id };
  const archived = { ...newDocument('pdf', 'Spectral archived.pdf', 'archived'), parentWorkspaceId: trashed.id };
  const orphaned = { ...newDocument('pdf', 'Spectral orphaned.pdf', 'orphaned'), parentWorkspaceId: 'missing' };
  useInkStore.setState({ documents: [root, trashed, live, archived, orphaned] });
  const makeEntry = (docId: string): FtsEntry => ({
    id: `entry:${docId}`, docId, targetId: `pdf-page:${docId}:2`, source: 'pdf-text', text: 'spectral domain', updatedAt: 1,
  });
  const entry = makeEntry(live.id);
  await indexFtsEntries([entry, makeEntry(archived.id), makeEntry(orphaned.id)]);

  const onJump = vi.fn();
  render(<CommandPalette actions={[]} onFilter={noop} onJump={onJump} onClose={noop} />);
  const search = screen.getByRole('textbox', { name: '搜索文档和内容' });
  fireEvent.change(search, { target: { value: 'spectral' } });
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2));
  expect(screen.getAllByText(live.title)).toHaveLength(3);
  expect(screen.queryByText(archived.title)).toBeNull();
  expect(screen.queryByText(orphaned.title)).toBeNull();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(onJump).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(entry));
});
