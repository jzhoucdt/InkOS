import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { CURRENT_SETTINGS_VERSION, useInkStore } from '../useInkStore';

const state = useInkStore.getState;
const defaults = ['#202124', '#A34239', '#3758CA'];

describe('selection colors', () => {
  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    await state().flushPersistence();
    await inkDb.delete();
  });

  it('uses defaults for missing settings without queuing a preference on first load', async () => {
    expect(state().selectionColors).toEqual(defaults);
    await inkDb.kv.put({ key: 'settings', value: { settingsVersion: CURRENT_SETTINGS_VERSION, zenMode: true } });
    await state().hydrateFromDb();
    await state().flushPersistence();
    expect(state().selectionColors).toEqual(defaults);
    expect(await inkDb.syncOps.count()).toBe(0);
  });

  it('persists an ordered copy, coalesces edits and keeps an explicit empty list after reload', async () => {
    await state().hydrateFromDb();
    const colors = ['#123456', '#ABCDEF'];
    state().setZenMode(true);
    state().setSelectionColors(['#000000']);
    state().setSelectionColors(colors);
    colors.reverse();
    await state().flushPersistence();
    const expected = ['#123456', '#ABCDEF'];
    expect(state().selectionColors).toEqual(expected);
    const operations = await inkDb.syncOps.toArray();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ collection: 'preferences', entityId: 'selectionColors', action: 'put' });
    expect(operations[0].value).toEqual({ id: 'selectionColors', selectionColors: expected });
    useInkStore.setState(useInkStore.getInitialState(), true);
    await state().hydrateFromDb();
    expect(state().selectionColors).toEqual(expected);
    state().setSelectionColors([]);
    await state().flushPersistence();
    expect(await inkDb.kv.get('settings')).toMatchObject({ value: { selectionColors: [], zenMode: true } });
    useInkStore.setState(useInkStore.getInitialState(), true);
    await state().hydrateFromDb();
    expect(state().selectionColors).toEqual([]);
  });
});
