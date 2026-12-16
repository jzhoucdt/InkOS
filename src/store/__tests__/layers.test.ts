import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { BrushKind, CanvasImage, MarkdownNote, PdfClipCard, Stroke } from '../../types/ink';
import { createDefaultLayers, normalizeLayers, resolveStrokeLayerId } from '../layers';
import { newDocument } from '../library';
import { CURRENT_SETTINGS_VERSION, migrateStoredPreferences, selectActiveLayers, useInkStore } from '../useInkStore';

const get = useInkStore.getState;
const docId = 'layer-test';
const targetId = `board:${docId}` as const;
const otherTarget = 'board:other';
const bbox = { minX: -1, minY: -1, maxX: 101, maxY: 1 };
const points = [0, 100].map((x) => ({ x, y: 0, pressure: .5, timestamp: x, tiltX: 0, tiltY: 0 }));
const stroke = (id: string, kind: BrushKind = 'gel', layerId = 'main'): Stroke => ({
  id, targetId, layerId, brush: get().brushSlots.find((brush) => brush.kind === kind)!, points,
  bbox, cluster_id: null, dirty: true, createdAt: 1, updatedAt: 1,
});

describe('Wave 2 preferences', () => {
  it('migrates legacy default smoothing while preserving custom values and existing settings', () => {
    const legacy = { gel: .35, fountain: .45, ballpoint: .1, pencil: .25, highlighter: .5, engineering: .4, eraser: 0, neon: .1 };
    const { activeBrushPreset, brushSlots, stylusSettings } = useInkStore.getInitialState();
    const customBrush = { ...activeBrushPreset, id: 'custom', smoothing: .73 };
    const migrated = migrateStoredPreferences({ settingsVersion: 6,
      brushSlots: [...brushSlots.map((brush) => ({ ...brush, smoothing: legacy[brush.kind] })), customBrush],
      activeBrushPreset: { ...activeBrushPreset, smoothing: .4 }, stylusSettings: { ...stylusSettings, smoothing: .4 },
    });
    expect(migrated?.brushSlots?.map(({ smoothing }) => smoothing)).toEqual([.10, .10, .10, .20, .15, 0, .10, .73]);
    expect(migrated?.activeBrushPreset?.smoothing).toBe(.10);
    expect(migrated?.stylusSettings).toEqual(stylusSettings);
    expect(migrateStoredPreferences({ settingsVersion: 6, stylusSettings: { ...stylusSettings, smoothing: .35 } })
      ?.stylusSettings?.smoothing).toBe(.35);
  });
});
const image: CanvasImage = { id: 'image', targetId, x: 0, y: 0, width: 30, height: 30,
  imageDataUrl: 'data:image/png;base64,AA==', createdAt: 1 };
const clip: PdfClipCard = { ...image, id: 'clip', sourceDocId: 'source', sourcePage: 1, sourceRect: bbox };
const note: MarkdownNote = { ...image, id: 'note', content: 'Note', collapsed: false, updatedAt: 1 };
const activeDoc = () => get().documents.find(({ id }) => id === docId)!;

describe('document layers', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    const document = newDocument('board', 'Layers', docId);
    await inkDb.documents.put(document);
    useInkStore.setState({ documents: [document], activeTabId: docId, hydrated: true });
  });

  afterEach(async () => {
    await get().flushPersistence();
    await inkDb.delete();
  });

  it('routes every brush and object to its automatic layer, with images underneath ink', () => {
    const tools = ['highlighter', 'pencil', 'gel', 'fountain', 'engineering', 'neon'] as const;
    for (const kind of tools) expect(get().addStroke(stroke(kind, kind))).toBe(true);
    expect(get().strokesByTarget[targetId].map(({ layerId }) => layerId)).toEqual(tools.map((kind) => `tool:${kind}`));
    expect(get().addImage(image)).toBe(true);
    expect(get().addClipCard(clip)).toBe(true);
    expect(get().addNote(note)).toBe(true);
    expect(get().addNote({ ...note, id: 'math', layerId: 'ai-notes' })).toBe(true);
    expect(get().imagesByTarget[targetId][0].layerId).toBe('tool:images');
    expect(get().clipsByTarget[targetId][0].layerId).toBe('tool:images');
    expect(get().notesByTarget[targetId].map(({ layerId }) => layerId)).toEqual(['tool:text', 'ai-notes']);
    const order = selectActiveLayers(get()).map(({ id }) => id);
    for (const kind of tools) expect(order.indexOf('tool:images')).toBeLessThan(order.indexOf(`tool:${kind}`));
  });

  it('keeps automatic mode for presentation edits and resumes tool routing after manual takeover', async () => {
    get().setLayerMode('auto');
    get().toggleLayerVisibility('tool:highlighter');
    get().setLayerLocked('tool:gel', true);
    get().setLayerOpacity('tool:pencil', .35);
    expect(activeDoc().layerMode).toBe('auto');
    expect(get().addStroke(stroke('hidden', 'highlighter'))).toBe(false);
    expect(get().addStroke(stroke('locked'))).toBe(false);
    expect(get().layerNotice?.text).toBe('当前图层已锁定');

    const custom = get().createLayer();
    expect(custom).toMatch(/^custom:/);
    expect(activeDoc()).toMatchObject({ layerMode: 'manual', activeLayerId: custom });
    expect(get().addStroke(stroke('manual'))).toBe(true);
    expect(get().addImage(image)).toBe(true);
    expect(get().imagesByTarget[targetId][0].layerId).toBe(custom);
    get().setLayerMode('auto');
    get().selectLayer('tool:fountain');
    expect(activeDoc()).toMatchObject({ layerMode: 'manual', activeLayerId: 'tool:fountain' });
    get().setLayerMode('auto');
    get().renameLayer('tool:pencil', 'Graphite');
    expect(activeDoc()).toMatchObject({ layerMode: 'manual', activeLayerId: 'tool:pencil' });
    get().setLayerMode('auto');
    get().reorderLayer('tool:images', 'tool:engineering');
    expect(activeDoc()).toMatchObject({ layerMode: 'manual', activeLayerId: 'tool:pencil' });
    expect(get().addStroke(stroke('manual-pencil'))).toBe(true);
    get().setLayerMode('auto');
    expect(get().addStroke(stroke('auto-fountain', 'fountain'))).toBe(true);
    expect(get().strokesByTarget[targetId].map(({ layerId }) => layerId)).toEqual([custom, 'tool:pencil', 'tool:fountain']);
    await get().flushPersistence();
    expect(await inkDb.documents.get(docId)).toMatchObject({ layerMode: 'auto', activeLayerId: 'tool:pencil',
      layers: expect.arrayContaining([expect.objectContaining({ id: 'tool:pencil', name: 'Graphite', opacity: .35 })]) });
  });

  it('protects locked legacy ink and positioned objects against edits, erasing and deletion', () => {
    const legacy = stroke('legacy');
    useInkStore.setState({ strokesByTarget: { [targetId]: [legacy] } });
    const custom = get().createLayer();
    get().addNote(note);
    get().addImage(image);
    get().addClipCard(clip);
    get().setLayerLocked(custom, true);
    get().setLayerLocked('tool:gel', true);
    expect(get().addStroke(stroke('blocked', 'pencil'))).toBe(false);
    expect(get().addImage({ ...image, id: 'blocked-image' })).toBe(false);
    for (const mode of ['partial', 'stroke'] as const) {
      get().beginEraseSession(targetId);
      get().applyLiveErase(targetId, [{ x: 50, y: 0 }], 8, mode);
      expect(get().erasePreviewByTarget[targetId]).toBeUndefined();
      get().commitEraseSession(targetId);
    }
    get().eraseStrokeIds(targetId, [legacy.id]);
    get().eraseStrokes(targetId, new Map([[legacy.id, []]]));
    get().replaceStrokeWithSlices(targetId, legacy.id, []);
    get().recolorStrokes(targetId, [legacy.id], '#ff0000');
    get().transformSelection(targetId, { strokes: [], notes: [{ ...note, x: 100 }], images: [], clips: [], pageFrames: [] });
    get().updateImage(targetId, image.id, { width: 100 });
    get().updateClipCard(targetId, clip.id, { x: 100 });
    get().updateNote(targetId, note.id, { content: 'Changed' });
    get().deleteSelection(targetId, [legacy.id, image.id, clip.id, note.id]);
    get().deleteNote(targetId, note.id);
    get().deleteClipCard(targetId, clip.id);
    expect(get().strokesByTarget[targetId]).toEqual([legacy]);
    expect(get().notesByTarget[targetId]).toEqual([{ ...note, layerId: custom }]);
    expect(get().imagesByTarget[targetId]).toEqual([{ ...image, layerId: custom }]);
    expect(get().clipsByTarget[targetId]).toEqual([{ ...clip, layerId: custom }]);
  });

  it('deletes a layer and its contents only on the active document and re-creates automatic layers on demand', () => {
    get().addImage(image);
    get().addImage({ ...image, id: 'other-image', targetId: otherTarget });
    get().deleteLayer('base');
    get().deleteLayer('ai-notes');
    get().deleteLayer('tool:images');
    expect(selectActiveLayers(get()).map(({ id }) => id)).toEqual(createDefaultLayers().filter(({ id }) => id !== 'tool:images').map(({ id }) => id));
    expect(get().imagesByTarget[targetId]).toEqual([]);
    expect(get().imagesByTarget[otherTarget]).toHaveLength(1);
    expect(get().addImage(image)).toBe(true);
    expect(selectActiveLayers(get())[1].id).toBe('tool:images');
  });

  it('migrates v3 settings and normalizes old document layer metadata without rewriting stroke records', () => {
    const legacy = ['base', 'main', 'annotation', 'ai-notes'].map((id) => ({
      id, name: id, visible: id !== 'base', locked: id === 'ai-notes', opacity: 1,
    }));
    const { layers, settingsVersion, layerMode } = migrateStoredPreferences({ settingsVersion: 3, layers: legacy })!;
    expect({ settingsVersion, layerMode }).toEqual({ settingsVersion: CURRENT_SETTINGS_VERSION, layerMode: 'auto' });
    expect(layers?.map(({ id }) => id)).toEqual(createDefaultLayers().map(({ id }) => id));
    expect(layers?.[0]).toMatchObject({ visible: false, locked: false, system: true, opacity: 1 });
    expect(layers?.at(-1)).toMatchObject({ visible: true, locked: true, system: true, opacity: 1 });
    const docLayers = normalizeLayers(legacy.map(({ opacity: _opacity, ...layer }) => layer));
    expect(resolveStrokeLayerId(stroke('main', 'pencil'), docLayers)).toBe('tool:pencil');
    expect(resolveStrokeLayerId(stroke('annotation', 'highlighter', 'annotation'), docLayers)).toBe('tool:highlighter');
    expect(docLayers.every(({ opacity }) => opacity === 1)).toBe(true);
  });
});
