import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { createPreferencesSlice, CURRENT_SETTINGS_VERSION, migrateStoredPreferences } from '../preferencesSlice';
import type { InkStore } from '../types';
import { createTestRuntime } from './testHelpers';

function makePreferencesStore() {
  const runtime = createTestRuntime();
  const store = create<InkStore>()((set, get) => ({
    ...createPreferencesSlice(set, get, runtime),
  }) as unknown as InkStore);
  return { store, runtime };
}

describe('preferencesSlice', () => {
  it('migrates legacy stored preferences to CURRENT_SETTINGS_VERSION', () => {
    const migrated = migrateStoredPreferences({
      activeTool: 'lasso',
      settingsVersion: 0,
    } as never);
    expect(migrated).toBeDefined();
    expect(migrated?.settingsVersion).toBe(CURRENT_SETTINGS_VERSION);
  });

  it('returns undefined when migrating undefined stored preferences', () => {
    expect(migrateStoredPreferences(undefined)).toBeUndefined();
  });

  it('updates active tool, brush preset color, and records recent colors', () => {
    const { store } = makePreferencesStore();
    store.getState().setActiveTool('fountain');
    expect(store.getState().activeTool).toBe('fountain');

    store.getState().setActiveColor('#112233');
    store.getState().setActiveSize(4);
    expect(store.getState().activeBrushPreset.color).toBe('#112233');
    expect(store.getState().activeBrushPreset.size).toBe(4);
    expect(store.getState().recentColors[0]?.toLowerCase()).toBe('#112233');
  });

  it('toggles magnetic snap and selection lock stroke width', () => {
    const { store } = makePreferencesStore();
    const initialSnap = store.getState().magneticSnapEnabled;
    store.getState().setMagneticSnapEnabled(!initialSnap);
    expect(store.getState().magneticSnapEnabled).toBe(!initialSnap);

    store.getState().setSelectionLockStrokeWidth(true);
    expect(store.getState().selectionLockStrokeWidth).toBe(true);
  });
});
