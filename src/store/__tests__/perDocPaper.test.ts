import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { PaperConfig } from '../../types/ink';
import { flushLibrary, newDocument, promoteDocumentPaper, updateDocument, updateDocumentPaper } from '../library';
import {
  CURRENT_SETTINGS_VERSION, hasBoardPaperOverride, hasScratchpadPaperOverride, resolveBoardPaper, resolveScratchpadPaper,
  selectScratchpadPaper, useInkStore,
} from '../useInkStore';

const state = useInkStore.getState;
const doc = (id: string) => state().documents.find((item) => item.id === id);
const globalPaper: PaperConfig = { pattern: 'grid', tone: 'sepia', spacing: 31, opacity: 0.27 };

describe('per-document paper', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    const documents = [newDocument('board', 'Board A', 'board-a'), newDocument('board', 'Board B', 'board-b'),
      newDocument('pdf', 'PDF A', 'pdf-a'), newDocument('pdf', 'PDF B', 'pdf-b'), newDocument('docx', 'DOCX A', 'docx-a')];
    await inkDb.documents.bulkPut(documents);
    useInkStore.setState({ documents });
  });

  afterEach(async () => {
    await Promise.all([flushLibrary(), state().flushPersistence()]);
    await inkDb.delete();
  });

  it('gives untouched boards and PDF and DOCX scratchpads the full global template', () => {
    state().setBoardPaper(globalPaper);
    expect(state().scratchpadPaper).toEqual(globalPaper);
    expect(resolveBoardPaper(state(), doc('board-a'))).toEqual(globalPaper);
    expect(resolveScratchpadPaper(state(), doc('pdf-a'))).toEqual(globalPaper);
    expect(resolveScratchpadPaper(state(), doc('docx-a'))).toEqual(globalPaper);
    expect(hasBoardPaperOverride(doc('board-a'))).toBe(false);
    expect(hasScratchpadPaperOverride(doc('pdf-a'))).toBe(false);
  });

  it('migrates a customized v3 board template over the separate legacy scratchpad default', async () => {
    await inkDb.kv.put({ key: 'settings', value: { settingsVersion: 3, boardPaper: globalPaper,
      scratchpadPaper: { pattern: 'ruled', tone: 'white', spacing: 24, opacity: 0.35 }, syncScratchpadPaper: false } });

    await state().hydrateFromDb();
    await state().flushPersistence();

    expect(state()).toMatchObject({ settingsVersion: CURRENT_SETTINGS_VERSION, boardPaper: globalPaper, scratchpadPaper: globalPaper });
    expect(resolveScratchpadPaper(state(), doc('pdf-a'))).toEqual(globalPaper);
    expect((await inkDb.kv.get('settings'))?.value).toMatchObject({ scratchpadPaper: globalPaper });
  });

  it('edits only the supplied board and clears its legacy field on edit and reset', async () => {
    state().setBoardPaper(globalPaper);
    const legacy = { ...globalPaper, pattern: 'ruled' } as const;
    await updateDocument('board-a', { paper: legacy });
    expect(resolveBoardPaper(state(), doc('board-a'))).toEqual(legacy);
    expect(hasBoardPaperOverride(doc('board-a'))).toBe(true);

    await updateDocumentPaper('board-a', 'board', { tone: 'dark' });

    expect((await inkDb.documents.get('board-a'))?.paperOverride).toEqual({ ...legacy, tone: 'dark' });
    expect(doc('board-a')?.paper).toBeUndefined();
    expect(resolveBoardPaper(state(), doc('board-b'))).toEqual(globalPaper);
    expect(state().boardPaper).toEqual(globalPaper);

    await updateDocumentPaper('board-a', 'board');

    expect(hasBoardPaperOverride(await inkDb.documents.get('board-a'))).toBe(false);
    expect(resolveBoardPaper(state(), doc('board-a'))).toEqual(globalPaper);
  });

  it('keeps scratchpad overrides scoped to their document and resolves the active one', async () => {
    state().setBoardPaper(globalPaper);
    const changes = { spacing: 36, opacity: 0.5, pattern: 'isometric' } as const;
    await updateDocumentPaper('pdf-a', 'scratchpad', changes);
    useInkStore.setState({ activeTabId: 'pdf-a' });

    expect(hasScratchpadPaperOverride(doc('pdf-a'))).toBe(true);
    expect(selectScratchpadPaper(state())).toEqual({ ...globalPaper, ...changes });
    expect((await inkDb.documents.get('pdf-a'))?.scratchpadPaperOverride).toEqual({ ...globalPaper, ...changes });
    expect(resolveScratchpadPaper(state(), doc('pdf-b'))).toEqual(globalPaper);
    expect(state().boardPaper).toEqual(globalPaper);

    await updateDocumentPaper('pdf-a', 'scratchpad');

    expect(hasScratchpadPaperOverride(doc('pdf-a'))).toBe(false);
    expect(selectScratchpadPaper(state())).toEqual(globalPaper);
  });

  it.each([['board-a', 'board'], ['pdf-a', 'scratchpad']] as const)('promotes %s paper into an inherited global default', async (id, target) => {
    await updateDocumentPaper(id, target, globalPaper);
    await promoteDocumentPaper(id, target);

    expect(state().boardPaper).toEqual(globalPaper);
    expect(state().scratchpadPaper).toEqual(globalPaper);
    const saved = await inkDb.documents.get(id);
    expect(hasBoardPaperOverride(saved)).toBe(false);
    expect(hasScratchpadPaperOverride(saved)).toBe(false);

    state().setBoardPaper({ tone: 'soft-gray' });
    expect(resolveBoardPaper(state(), doc('board-a')).tone).toBe('soft-gray');
    expect(resolveScratchpadPaper(state(), doc('pdf-a')).tone).toBe('soft-gray');
  });
});
