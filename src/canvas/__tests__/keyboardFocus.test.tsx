// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveZoomShortcutAction } from '../../App';
import { createDockGroup, type DockTab } from '../../store/dockLayout';
import { createWorkspaceGroup, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import type { CanvasTargetId, InkDocument } from '../../types/ink';
import {
  allowsSingleKeyShortcuts, CanvasInteractionProvider, isShortcutBlocked,
  useCanvasSurfaceCommands, useCanvasTargetInteraction, type CanvasCommands,
} from '../canvasInteraction';

const initialState = useInkStore.getState();
const noop = () => undefined;

afterEach(() => {
  cleanup();
  useInkStore.setState(initialState, true);
});

function makeCommands(readOnly = false) {
  return {
    center: () => ({ x: 0, y: 0 }), camera: () => ({ x: 0, y: 0, zoom: 1 }), fit: noop,
    readOnly, copy: vi.fn(() => true), cut: vi.fn(() => true), paste: vi.fn(), duplicate: vi.fn(), remove: vi.fn(),
    clear: vi.fn(() => true), note: vi.fn(), mathNote: vi.fn(),
    selection: () => ({ strokes: [], images: [], notes: [], clips: [], pageFrames: [] }),
  } satisfies CanvasCommands;
}

function RegisteredTarget({ targetId, commands, active = false, lazy = false }: {
  targetId: CanvasTargetId; commands: CanvasCommands; active?: boolean; lazy?: boolean;
}) {
  const { register, setActiveTarget } = useCanvasTargetInteraction(targetId);
  const { registerLazyTarget } = useCanvasSurfaceCommands();
  useEffect(() => {
    if (active) setActiveTarget(targetId);
    if (lazy) {
      let unregisterCommands: (() => void) | undefined;
      const unregisterLazy = registerLazyTarget(targetId, () => {
        unregisterCommands = register(targetId, commands);
      });
      return () => {
        unregisterLazy();
        unregisterCommands?.();
      };
    }
    const unregister = register(targetId, commands);
    return unregister;
  }, [active, commands, lazy, register, registerLazyTarget, setActiveTarget, targetId]);
  return null;
}

function setDockFocus(tabs: DockTab[], children: InkDocument[] = []) {
  const root = newDocument('board', 'Workspace', 'workspace');
  const config = resolveStudyWorkspace(root, [root, ...children]);
  const dockRoot = createDockGroup('focused', tabs);
  const workspace = { ...config, dockRoot, activeGroupId: dockRoot.id };
  useInkStore.setState({ documents: [{ ...root, workspace }, ...children], activeTabId: root.id, libraryReady: true });
}

it.each([
  { kind: 'pdf', targetId: 'pdf-page:source:9', logicalPage: 2 },
  { kind: 'docx', targetId: 'docx-page:source:3', logicalPage: 3 },
] as const)('routes note shortcuts to the focused child $kind page using its live position', ({ kind, targetId, logicalPage }) => {
  const child: InkDocument = {
    ...newDocument(kind, 'Source', 'source'), parentWorkspaceId: 'workspace', pageCount: 4,
    virtualPages: kind === 'pdf' ? [{ id: 9, afterPage: 1, paper: 'blank' }] : undefined,
  };
  setDockFocus([{ id: child.id, kind, docId: child.id, title: child.title }], [child]);
  useInkStore.setState({ workspaceMode: 'board', activePdfDocId: child.id, pdfCurrentPage: logicalPage });
  const focused = makeCommands();
  const board = makeCommands();
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId={targetId} commands={focused} />
    <RegisteredTarget targetId="board:workspace" commands={board} />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 't' })).toBe(false);
  expect(focused.note).toHaveBeenCalledOnce();
  expect(board.note).toHaveBeenCalledTimes(0);
});

it('uses the focused companion reader page when the global reader position belongs to another document', () => {
  const source = newDocument('pdf', 'Source', 'source');
  const child: InkDocument = {
    ...source, parentWorkspaceId: 'workspace', pageCount: 4, readingState: { ...source.readingState, page: 2 },
  };
  setDockFocus([{ id: 'companion', kind: 'companion-notes', docId: child.id, scope: 'page', followMode: 'follow' }], [child]);
  useInkStore.setState({ workspaceMode: 'pdf', activePdfDocId: 'other-reader', pdfCurrentPage: 4 });
  const companion = makeCommands();
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="pdf-scratch-page:source:2" commands={companion} />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 't' })).toBe(false);
  expect(companion.note).toHaveBeenCalledOnce();
});

it('keeps a standalone PDF shortcut on the stable ID of its current logical page', () => {
  const standalone: InkDocument = {
    ...newDocument('pdf', 'Standalone PDF', 'standalone'), pageCount: 3, hiddenPages: [1],
    virtualPages: [{ id: 8, afterPage: 2, paper: 'blank' }],
  };
  useInkStore.setState({ documents: [standalone], activeTabId: standalone.id, libraryReady: true,
    workspaceMode: 'pdf', activePdfDocId: standalone.id, pdfCurrentPage: 2 });
  const page = makeCommands();
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="pdf-page:standalone:8" commands={page} />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 't' })).toBe(false);
  expect(page.note).toHaveBeenCalledOnce();
});

it('activates a lazy PDF page before dispatching a note shortcut to the current target', () => {
  setDockFocus([]);
  const page = makeCommands();
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="pdf-page:source:1" commands={page} active lazy />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 'Delete' })).toBe(true);
  expect(fireEvent.keyDown(window, { key: 't' })).toBe(false);
  expect(page.note).toHaveBeenCalledOnce();
});

it('gives the current registered target keyboard commands while Dock focus points to another pane', () => {
  const child = { ...newDocument('docx', 'Source', 'source'), parentWorkspaceId: 'workspace', pageCount: 3 };
  setDockFocus([{ id: child.id, kind: 'docx', docId: child.id, title: child.title }], [child]);
  const focused = makeCommands();
  const current = makeCommands();
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="docx-page:source:1" commands={focused} />
    <RegisteredTarget targetId="pdf-scratch-page:source:2" commands={current} active />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 'Delete' })).toBe(false);
  expect(current.remove).toHaveBeenCalledOnce();
  expect(focused.remove).toHaveBeenCalledTimes(0);
});

it('routes a popout shortcut to its registered target with no active library tab', () => {
  useInkStore.setState({ documents: [newDocument('board', 'Workspace', 'workspace')], activeTabId: null, libraryReady: true });
  const popout = makeCommands();
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="workspace-canvas:workspace:popout" commands={popout} active />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 'd', ctrlKey: true })).toBe(false);
  expect(popout.duplicate).toHaveBeenCalledOnce();
});

it('undoes an edit in the popout workspace while an unrelated library tab is active', async () => {
  const popout = newDocument('board', 'Popout workspace', 'popout');
  const libraryTab = newDocument('board', 'Other workspace', 'other');
  useInkStore.setState({ documents: [popout, libraryTab], activeTabId: libraryTab.id, libraryReady: true });
  await createWorkspaceGroup(popout.id, 'Popout group');
  await createWorkspaceGroup(libraryTab.id, 'Other group');
  const getGroups = (id: string) => useInkStore.getState().documents.find((doc) => doc.id === id)?.workspace?.groups;
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="workspace-canvas:popout:notes" commands={makeCommands()} active />
  </CanvasInteractionProvider>);

  try {
    expect(getGroups(popout.id)).toHaveLength(1);
    expect(fireEvent.keyDown(window, { key: 'z', ctrlKey: true })).toBe(false);
    expect(getGroups(popout.id)).toEqual([]);
    expect(getGroups(libraryTab.id)).toHaveLength(1);
  } finally {
    await useInkStore.getState().flushPersistence();
  }
});

it('keeps destructive shortcuts disabled for a read-only registered target', () => {
  useInkStore.setState({ activeTabId: null, libraryReady: true });
  const readOnly = makeCommands(true);
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="workspace-canvas:workspace:preview" commands={readOnly} active />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 'Delete' })).toBe(true);
  expect(readOnly.remove).toHaveBeenCalledTimes(0);
  expect(fireEvent.keyDown(window, { key: 'c', ctrlKey: true })).toBe(false);
  expect(readOnly.copy).toHaveBeenCalledOnce();
});

it('routes canvas cut to the active target but leaves native editor cut untouched', () => {
  useInkStore.setState({ activeTabId: null, libraryReady: true });
  const commands = makeCommands();
  const input = document.createElement('input');
  document.body.append(input);
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="workspace-canvas:workspace:cut" commands={commands} active />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 'x', ctrlKey: true })).toBe(false);
  expect(commands.cut).toHaveBeenCalledOnce();
  commands.cut.mockClear();
  input.focus();
  expect(fireEvent.keyDown(input, { key: 'x', ctrlKey: true })).toBe(true);
  expect(commands.cut).not.toHaveBeenCalled();
  input.remove();
});

it('leaves shortcuts unhandled for an empty Dock without a current target', () => {
  setDockFocus([]);
  const board = makeCommands();
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="board:workspace" commands={board} />
  </CanvasInteractionProvider>);

  expect(fireEvent.keyDown(window, { key: 't' })).toBe(true);
  expect(board.note).toHaveBeenCalledTimes(0);
});

it('enables single-key shortcuts by default and for legacy preferences', () => {
  expect(initialState.workspaceSettings.singleKeyShortcutsEnabled).toBe(true);
  expect(allowsSingleKeyShortcuts({})).toBe(true);
});

it('gates bare t and = shortcuts behind singleKeyShortcutsEnabled and ignores Alt combinations', () => {
  setDockFocus([]);
  const board = makeCommands();
  render(<CanvasInteractionProvider onOpenPdf={noop}>
    <RegisteredTarget targetId="board:workspace" commands={board} active />
  </CanvasInteractionProvider>);

  useInkStore.setState((state) => ({
    workspaceSettings: { ...state.workspaceSettings, singleKeyShortcutsEnabled: false, mathAutoEval: true },
  }));
  expect(allowsSingleKeyShortcuts(useInkStore.getState().workspaceSettings)).toBe(false);
  expect(fireEvent.keyDown(window, { key: 't' })).toBe(true);
  expect(fireEvent.keyDown(window, { key: '=' })).toBe(true);
  expect(board.note).not.toHaveBeenCalled();
  expect(board.mathNote).not.toHaveBeenCalled();

  // Modified shortcuts stay active when single-key shortcuts are disabled.
  expect(fireEvent.keyDown(window, { key: 'd', ctrlKey: true })).toBe(false);
  expect(board.duplicate).toHaveBeenCalledOnce();

  useInkStore.setState((state) => ({
    workspaceSettings: { ...state.workspaceSettings, singleKeyShortcutsEnabled: true, mathAutoEval: true },
  }));
  expect(allowsSingleKeyShortcuts(useInkStore.getState().workspaceSettings)).toBe(true);
  expect(fireEvent.keyDown(window, { key: 't', altKey: true })).toBe(true);
  expect(fireEvent.keyDown(window, { key: '=', altKey: true })).toBe(true);
  expect(board.note).not.toHaveBeenCalled();
  expect(board.mathNote).not.toHaveBeenCalled();

  expect(fireEvent.keyDown(window, { key: 't' })).toBe(false);
  expect(fireEvent.keyDown(window, { key: '=' })).toBe(false);
  expect(board.note).toHaveBeenCalledOnce();
  expect(board.mathNote).toHaveBeenCalledOnce();
});

it('gates unmodified +, -, and 0 zoom shortcuts while preserving Ctrl/Meta zoom shortcuts', () => {
  const disabled = { singleKeyShortcutsEnabled: false };
  const enabled = { singleKeyShortcutsEnabled: true };

  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '+' }), disabled)).toBeNull();
  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '-' }), disabled)).toBeNull();
  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '0' }), disabled)).toBeNull();

  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '+', ctrlKey: true }), disabled)).toBe('in');
  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '=', ctrlKey: true }), disabled)).toBe('in');
  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '-', metaKey: true }), disabled)).toBe('out');
  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '0', ctrlKey: true }), disabled)).toBe('fit');

  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '+' }), enabled)).toBe('in');
  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '-' }), enabled)).toBe('out');
  expect(resolveZoomShortcutAction(new KeyboardEvent('keydown', { key: '0' }), enabled)).toBe('fit');
});

it('blocks shortcuts when defaultPrevented, composing, editing, or inside a modal dialog', () => {
  const prevented = new KeyboardEvent('keydown', { key: 't', cancelable: true });
  prevented.preventDefault();
  expect(isShortcutBlocked(prevented)).toBe(true);

  const composing = new KeyboardEvent('keydown', { key: 't', isComposing: true });
  expect(isShortcutBlocked(composing)).toBe(true);

  const textbox = document.createElement('div');
  textbox.setAttribute('role', 'textbox');
  document.body.append(textbox);
  const textboxEvent = new KeyboardEvent('keydown', { key: 't', bubbles: true });
  textbox.dispatchEvent(textboxEvent);
  expect(isShortcutBlocked(textboxEvent)).toBe(true);
  textbox.remove();

  const modal = document.createElement('div');
  modal.setAttribute('aria-modal', 'true');
  document.body.append(modal);
  expect(isShortcutBlocked(new KeyboardEvent('keydown', { key: 't' }))).toBe(true);
  modal.remove();
});
