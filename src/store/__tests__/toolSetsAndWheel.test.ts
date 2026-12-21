import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { composeWheelItems } from '../../components/RadialPenWheel';
import { inkDb } from '../../db/inkDb';
import type { Stroke } from '../../types/ink';
import { addBoard, addSource, initializeLibrary, openTab } from '../library';
import { adaptToolWheelForCanvasOnly, applyToolSetToWheel, buildToolWheelFromStore, BUILT_IN_TOOL_SETS,
  cloneToolWheel, DEFAULT_SHAPE_CONFIG, LAST_ACTIVE_TOOL_WHEEL_KEY, normalizeWheelSlots } from '../toolSets';
import { useInkStore } from '../useInkStore';

const state = useInkStore.getState;

describe('workspace tool sets and wheels', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    await state().flushPersistence();
    await inkDb.delete();
  });

  it('provides the three eight-slot built-ins with resolvable brushes and erasers', () => {
    expect(BUILT_IN_TOOL_SETS.map(({ id }) => id)).toEqual(['math-derivation', 'paper-reading', 'dark-chalkboard']);
    for (const preset of BUILT_IN_TOOL_SETS) {
      const items = composeWheelItems(preset.wheelSlots, preset.brushSlots);
      expect(items).toHaveLength(8);
      expect(new Set(preset.wheelSlots.map(({ slotId }) => slotId)).size).toBe(8);
      for (const [index, slot] of preset.wheelSlots.entries()) {
        if (slot.kind === 'brush') {
          expect(items[index]).toMatchObject({ preset: { id: slot.brushId } });
          expect(slot.preset).not.toBe(preset.brushSlots.find(({ id }) => id === slot.brushId));
        }
      }
      expect(preset.brushSlots.find(({ kind }) => kind === 'eraser')).toMatchObject({ eraserMode: 'partial' });
    }
    expect(BUILT_IN_TOOL_SETS[0].brushSlots[0]).toMatchObject({ id: 'math-gel-black', size: 1.5, smoothing: 0.28 });
    expect(BUILT_IN_TOOL_SETS[2].suggestedPaper).toEqual({ tone: 'chalkboard', pattern: 'blank' });
  });

  it('clones wheels and replaces the clip slot for canvas workspaces', () => {
    const original = applyToolSetToWheel(BUILT_IN_TOOL_SETS[1]);
    const copy = cloneToolWheel(original);
    copy.brushSlots[0].size = 9;
    expect(original.brushSlots[0].size).toBe(1.5);
    const adapted = adaptToolWheelForCanvasOnly({ ...original, activeTool: 'clip' });
    expect(adapted.wheelSlots[6]).toMatchObject({ kind: 'brush', brushId: 'canvas-fine-pen' });
    expect(adapted.activeBrushId).toBe('canvas-fine-pen');
    expect(adapted.activeWheelSlotIndex).toBe(6);
    expect(original.wheelSlots[6]).toMatchObject({ kind: 'tool', tool: 'clip' });
  });

  it('starts with an empty shelf and persists independent wheel changes across tab switches', async () => {
    await initializeLibrary();
    expect(state()).toMatchObject({ openTabIds: [], activeTabId: null, recentIds: [], documents: [] });
    const pdf = await addSource('pdf', 'Lecture.pdf', new Blob(['pdf fixture']));
    state().applyToolSet('paper-reading');
    state().setActiveSize(7);
    const board = await addBoard();
    expect(board.toolWheel?.wheelSlots[6]).toMatchObject({ kind: 'brush', brushId: 'canvas-fine-pen' });
    expect(state().activeSize).toBe(7);
    state().setActiveSize(11);
    openTab(pdf.id);
    expect(state()).toMatchObject({ activeSize: 7, activeToolSetId: 'paper-reading' });
    expect(state().wheelSlots[6]).toMatchObject({ kind: 'tool', tool: 'clip' });
    openTab(board.id);
    expect(state().activeSize).toBe(11);
    await state().flushPersistence();
    const persisted = (await inkDb.documents.get(board.id))?.toolWheel;
    expect(persisted).toEqual(buildToolWheelFromStore(state()));
    expect((await inkDb.kv.get(LAST_ACTIVE_TOOL_WHEEL_KEY))?.value).toEqual(persisted);
  });

  it('assigns separate gel instances and restores the exact selected slot from preferences', async () => {
    state().setWheelSlot(0, { kind: 'brush', brushId: 'gel' });
    state().setWheelSlot(1, { kind: 'brush', brushId: 'gel' });
    const original = state().wheelSlots[1];
    expect(state().wheelSlots[0]).toMatchObject({ kind: 'brush', preset: { kind: 'gel' } });
    expect(original).toMatchObject({ kind: 'brush', preset: { kind: 'gel' } });
    expect(state().wheelSlots[0].slotId).not.toBe(original.slotId);
    if (original.kind !== 'brush') throw new Error('Expected a gel slot');
    expect(state().wheelSlots[0]).not.toMatchObject({ brushId: original.brushId });

    state().activateWheelSlot(0);
    state().setActiveColor('#A0003D');
    state().setActiveSize(7);
    state().setActiveOpacity(.43);
    state().setActiveSmoothing(.62);
    state().setActivePressureGamma(1.35);
    expect(state().wheelSlots[0]).toMatchObject({
      preset: { color: '#A0003D', size: 7, opacity: .43, smoothing: .62, pressureGamma: 1.35 },
    });
    expect(state().wheelSlots[1]).toEqual(original);

    state().activateWheelSlot(1);
    expect(state()).toMatchObject({ activeWheelSlotIndex: 1, activeTool: 'gel', activeBrushPreset: original.preset });
    await state().flushPersistence();
    expect(await inkDb.kv.get('settings')).toMatchObject({ value: { activeWheelSlotIndex: 1 } });
    useInkStore.setState(useInkStore.getInitialState(), true);
    await state().hydrateFromDb();
    expect(state()).toMatchObject({ activeWheelSlotIndex: 1, activeTool: 'gel', activeBrushPreset: original.preset });

    state().moveWheelSlot(1, 3);
    expect(state()).toMatchObject({ activeWheelSlotIndex: 3, activeBrushPreset: original.preset });
    expect(state().wheelSlots[3]).toEqual(original);
    state().setActiveTool('pan');
    expect(state().activeWheelSlotIndex).toBe(-1);
  });

  it('upgrades duplicate legacy brush references without losing settings or the selected instance', async () => {
    const preset = { ...state().activeBrushPreset, color: '#806B21', size: 5.7, opacity: .56, pressureGamma: .8 };
    const eraser = { ...state().brushSlots.find(({ kind }) => kind === 'eraser')!, size: 11, eraserMode: 'stroke' as const };
    const legacy = [
      { kind: 'brush', brushId: preset.id }, { kind: 'brush', brushId: preset.id }, { kind: 'tool', tool: 'eraser' },
    ] as const;
    const wheel = normalizeWheelSlots(legacy, [preset, eraser], 'gel', preset.id, 1);
    expect(wheel.wheelSlots).toHaveLength(8);
    expect(new Set(wheel.wheelSlots.map(({ slotId }) => slotId)).size).toBe(8);
    expect(wheel.wheelSlots[0]).toMatchObject({ brushId: preset.id, preset });
    expect(wheel.wheelSlots[1]).toMatchObject({
      brushId: wheel.activeBrushId, preset: { ...preset, id: wheel.activeBrushId },
    });
    expect(wheel.activeBrushId).not.toBe(preset.id);
    expect(wheel.wheelSlots[2]).toMatchObject({ eraserMode: 'stroke', eraserSize: 11 });

    const persisted = { settingsVersion: 8, activeTool: 'gel', activeBrushPreset: preset, brushSlots: [preset, eraser], wheelSlots: legacy };
    await inkDb.kv.put({ key: 'settings', value: persisted });
    await state().hydrateFromDb();
    expect(state().activeWheelSlotIndex).toBe(0);
    expect(state().wheelSlots).toEqual(wheel.wheelSlots);
    state().activateWheelSlot(1);
    state().setActiveColor('#A0003D');
    expect(state().wheelSlots[0]).toMatchObject({ preset });
  });

  it('keeps shape, laser, and eraser configurations isolated within a wheel', () => {
    const outline = { ...DEFAULT_SHAPE_CONFIG, color: '#A0003D' };
    state().setWheelSlot(0, { kind: 'shape', shapeConfig: DEFAULT_SHAPE_CONFIG });
    state().setWheelSlot(1, { kind: 'shape', shapeConfig: outline });
    state().activateWheelSlot(0);
    state().setShapeConfig({ color: '#D3C6AF', maskReveal: true });
    expect(state().shapeConfig).toMatchObject({ shapeKind: 'rect', fillMode: 'fill', color: '#D3C6AF', maskReveal: true });
    state().activateWheelSlot(1);
    expect(state()).toMatchObject({ activeWheelSlotIndex: 1, activeTool: 'shape', shapeConfig: outline });

    state().setWheelSlot(2, { kind: 'tool', tool: 'laser' });
    state().setWheelSlot(3, { kind: 'tool', tool: 'laser' });
    state().activateWheelSlot(2);
    state().setLaserConfig({ color: '#FFBA00', size: 11 });
    expect(state().laserConfig).toEqual({ color: '#FFBA00', size: 11 });
    state().activateWheelSlot(3);
    expect(state().laserConfig).toEqual({ color: '#FF2E4C', size: 6 });

    state().setWheelSlot(5, { kind: 'tool', tool: 'eraser' });
    state().activateWheelSlot(4);
    state().setEraserMode('stroke');
    state().setActiveSize(24);
    expect(state()).toMatchObject({ eraserMode: 'stroke', activeSize: 24 });
    state().activateWheelSlot(3);
    expect(state().brushSlots.find(({ kind }) => kind === 'eraser')).toMatchObject({ eraserMode: 'partial', size: 16 });
    state().activateWheelSlot(5);
    expect(state()).toMatchObject({ eraserMode: 'partial', activeSize: 16 });
  });

  it('persists the mask reveal as a shape stroke and preserves geometry through undo and redo', async () => {
    const board = await addBoard();
    const targetId = `board:${board.id}` as const;
    const shape: NonNullable<Stroke['shape']> = {
      kind: 'rect', x1: 10, y1: 20, x2: 80, y2: 55, fillMode: 'fill',
      strokeColor: '#202124', fillColor: '#DFD5BF', strokeWidth: 2, opacity: 1, maskReveal: true,
    };
    const stroke: Stroke = {
      id: 'mask', targetId, layerId: 'main', brush: state().activeBrushPreset,
      points: [], shape, bbox: { minX: 10, minY: 20, maxX: 80, maxY: 55 },
      cluster_id: null, dirty: false, createdAt: 1, updatedAt: 1,
    };
    expect(state().addStroke(stroke)).toBe(true);
    state().toggleShapeMaskReveal(targetId, stroke.id);
    expect(state().strokesByTarget[targetId][0]).toMatchObject({ layerId: 'tool:shape', shape: { ...shape, revealed: true } });
    state().undo(targetId);
    expect(state().strokesByTarget[targetId][0].shape).toEqual(shape);
    state().redo(targetId);
    await state().flushPersistence();
    expect(await inkDb.strokes.get(stroke.id)).toMatchObject({ shape: { ...shape, revealed: true }, bbox: stroke.bbox });
    useInkStore.setState(useInkStore.getInitialState(), true);
    await state().hydrateWorkspace(board.id);
    expect(state().strokesByTarget[targetId][0].shape?.revealed).toBe(true);
    state().toggleShapeMaskReveal(targetId, stroke.id);
    expect(state().strokesByTarget[targetId][0].shape?.revealed).toBe(false);
  });

  it('applies and undoes a preset and syncs custom preset CRUD', async () => {
    await addBoard();
    const original = buildToolWheelFromStore(state());
    state().applyToolSet('dark-chalkboard', { applySuggestedPaper: true });
    expect(state().activeBrushPreset.id).toBe('chalk-pencil-white');
    expect(state().documents[0].workspace?.resources[0].paperOverride).toMatchObject({ tone: 'chalkboard', pattern: 'blank' });
    state().undoLastToolSet();
    expect(buildToolWheelFromStore(state())).toEqual(original);
    const custom = state().saveCurrentAsToolSet('  Custom  ')!;
    state().renameToolSet(custom.id, 'Updated');
    await state().flushPersistence();
    expect((await inkDb.toolSets.get(custom.id))?.name).toBe('Updated');
    expect((await inkDb.syncOps.where('documentId').equals(custom.id).toArray()).at(-1)).toMatchObject({ collection: 'toolPresets', action: 'put' });
    state().deleteToolSet(custom.id);
    state().deleteToolSet('math-derivation');
    await state().flushPersistence();
    expect(await inkDb.toolSets.get(custom.id)).toBeUndefined();
    expect((await inkDb.syncOps.where('documentId').equals(custom.id).toArray()).at(-1)).toMatchObject({ collection: 'toolPresets', action: 'delete' });
    expect(state().toolSets).toHaveLength(3);
  });
});
