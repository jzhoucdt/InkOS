// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import type { InkDocument } from '../../types/ink';
import { defaultReadingState } from '../../store/libraryState';
import { resourceForDockTab, resolveStudyWorkspace } from '../../store/workspaceModel';
import { activateTab, listAllGroups } from '../../store/dockLayout';
import { composeWorkspaceCover, createWorkspaceCoverTriggers, workspaceCoverDimensions } from '../workspaceCover';
import { inkDb } from '../../db/inkDb';
import * as docxConverter from '../../engine/docxConverter';

vi.mock('../../engine/docxConverter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../engine/docxConverter')>();
  return { ...actual, convertDocx: vi.fn() };
});

const bareDocument: InkDocument = {
  id: 'bare', kind: 'board', title: 'Bare', folderId: null, tags: [], starred: false, pinned: false,
  trashedAt: null, coverDataUrl: null, sourceSha256: null, pageCount: 1, syncState: 'unsynced',
  readingState: { ...defaultReadingState }, lastOpenedAt: 0, createdAt: 1, updatedAt: 1,
};

function laidOutDocument(): InkDocument {
  const doc = { ...bareDocument, id: 'laid-out', title: 'Laid out' };
  return { ...doc, workspace: resolveStudyWorkspace(doc, [doc]) };
}

function mockCanvas() {
  const context = { fillStyle: '', fillRect: () => undefined, drawImage: () => undefined };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback, type) {
    expect(this.width).toBe(1600);
    expect(this.height).toBe(900);
    callback(new Blob([new Uint8Array([0])], { type }));
  });
}

describe('workspace cover output sizes', () => {
  afterEach(() => {
    resetWritingFreezeForTest();
    vi.useRealTimers();
  });

  it('defers independent idle captures through cooldown, preserving immediate capture and disposal', () => {
    vi.useFakeTimers();
    const capture = vi.fn();
    const first = createWorkspaceCoverTriggers(() => capture('first'));
    const second = createWorkspaceCoverTriggers(() => capture('second'));
    const closed = createWorkspaceCoverTriggers(() => capture('closed'));
    const urgent = createWorkspaceCoverTriggers(() => capture('urgent'));
    enterWritingFreeze();
    for (const trigger of [first, second, closed, urgent]) trigger.idle();
    vi.advanceTimersByTime(10_000);
    expect(capture).not.toHaveBeenCalled();
    closed.dispose();
    urgent.immediate();
    exitWritingFreeze();
    vi.advanceTimersByTime(499);
    expect(capture.mock.calls).toEqual([['urgent']]);
    vi.runAllTimers();
    expect(capture.mock.calls).toEqual([['urgent'], ['first'], ['second']]);
  });

  it('restarts the idle delay when an edit supersedes a frozen capture', () => {
    vi.useFakeTimers();
    const capture = vi.fn();
    const triggers = createWorkspaceCoverTriggers(capture);
    enterWritingFreeze();
    triggers.idle();
    vi.advanceTimersByTime(10_000);
    triggers.idle();
    exitWritingFreeze();
    vi.advanceTimersByTime(9_999);
    expect(capture).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(capture).toHaveBeenCalledOnce();
  });

  it('uses the standard 1600 by 900 cover size by default', () => {
    expect(workspaceCoverDimensions()).toEqual({ width: 1600, height: 900 });
  });

  it('supports the optional 2400 by 1350 cover size', () => {
    expect(workspaceCoverDimensions({ size: 'large' })).toEqual({ width: 2400, height: 1350 });
  });

  it('returns null when the document has no saved workspace layout', async () => {
    await expect(composeWorkspaceCover(bareDocument)).resolves.toBeNull();
  });

  it('schedules one composition after 10 seconds of idle time', () => {
    vi.useFakeTimers();
    const schedule = vi.fn();
    const triggers = createWorkspaceCoverTriggers(schedule);
    triggers.idle();
    vi.advanceTimersByTime(9_999);
    expect(schedule).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(schedule).toHaveBeenCalledTimes(1);
    triggers.dispose();
    vi.useRealTimers();
  });

  it.each(['document switch', 'pagehide'] as const)('schedules once for %s', (trigger) => {
    const schedule = vi.fn();
    const triggers = createWorkspaceCoverTriggers(schedule);
    triggers.immediate();
    expect(schedule).toHaveBeenCalledTimes(1);
    triggers.dispose();
  });

  it('creates a 1600 by 900 canvas and returns a WebP cover when supported', async () => {
    mockCanvas();
    const toDataUrl = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => {
      throw new Error('synchronous encoding is not allowed');
    });
    await expect(composeWorkspaceCover(laidOutDocument())).resolves.toBe('data:image/webp;base64,AA==');
    expect(toDataUrl).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('swallows canvas composition failures', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => { throw new Error('canvas failed'); });
    await expect(composeWorkspaceCover(laidOutDocument())).resolves.toBeNull();
    vi.restoreAllMocks();
  });

  it('rasterizes the active DOCX page into its pane', async () => {
    const doc = { ...bareDocument, id: 'docx', kind: 'docx' as const, title: 'Docx', sourceSha256: 'docx-hash', pageCount: 2 };
    const resolved = resolveStudyWorkspace(doc, [doc]);
    const group = listAllGroups(resolved.dockRoot)[0];
    const docxTab = group.tabs.find(({ kind }) => kind === 'docx')!;
    const docx = { ...doc, workspace: { ...resolved, dockRoot: activateTab(resolved.dockRoot, group.id, docxTab.id), activeGroupId: group.id } };
    expect(listAllGroups(docx.workspace.dockRoot)[0].activeTabId).toBe(docxTab.id);
    const resolvedAgain = resolveStudyWorkspace(docx, [docx]);
    const resolvedGroup = listAllGroups(resolvedAgain.dockRoot)[0];
    expect(resourceForDockTab(resolvedGroup.tabs.find(({ id }) => id === resolvedGroup.activeTabId)!, resolvedAgain)?.kind).toBe('docx');
    const drawImage = vi.fn();
    const context = { fillStyle: '', fillRect: vi.fn(), drawImage };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback, type) => {
      callback(new Blob([new Uint8Array([0])], { type }));
    });
    const docxBlob = { arrayBuffer: async () => new Uint8Array([1]).buffer } as Blob;
    vi.spyOn(inkDb.blobs, 'get').mockResolvedValue({ sha256: 'docx-hash', blob: docxBlob });
    vi.mocked(docxConverter.convertDocx).mockResolvedValue({ pages: ['<p>Current page text</p>', '<p>Next page</p>'], warnings: [] });
    const oldDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
    Object.defineProperty(HTMLImageElement.prototype, 'decode', { configurable: true, value: vi.fn(() => Promise.resolve()) });
    const oldCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const oldRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:docx-page') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    try {
      await expect(composeWorkspaceCover(docx)).resolves.toBe('data:image/webp;base64,AA==');
      expect(docxConverter.convertDocx).toHaveBeenCalledTimes(1);
      expect(drawImage).toHaveBeenCalledTimes(2);
    } finally {
      if (oldCreate) Object.defineProperty(URL, 'createObjectURL', oldCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      if (oldRevoke) Object.defineProperty(URL, 'revokeObjectURL', oldRevoke);
      else Reflect.deleteProperty(URL, 'revokeObjectURL');
      if (oldDecode) Object.defineProperty(HTMLImageElement.prototype, 'decode', oldDecode);
      else Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
      vi.restoreAllMocks();
    }
  });
});
