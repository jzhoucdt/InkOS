import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { inkDb } from '../../db/inkDb';
import type { PaperConfig } from '../../types/ink';
import { CURRENT_SETTINGS_VERSION, normalizeUiScale, useInkStore } from '../useInkStore';

// Mock migration logic from settings v5 → v6
function migrateToV6(boardPaper?: PaperConfig): PaperConfig {
  if (!boardPaper) {
    // Fresh install: use Kokuyo defaults
    return { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 28, opacity: 0.85 };
  }

  // Check if it's the untouched legacy default
  const isLegacyDefault =
    boardPaper.pattern === 'dot' &&
    boardPaper.tone === 'white' &&
    boardPaper.spacing === 24 &&
    boardPaper.opacity === 0.35;

  if (isLegacyDefault) {
    // Gentle upgrade to Kokuyo
    return { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 28, opacity: 0.85 };
  }

  // User has customized: preserve 100%
  return boardPaper;
}

describe('Settings migration v5 → v6', () => {
  it('migrates untouched legacy default to Kokuyo', () => {
    const legacy: PaperConfig = {
      pattern: 'dot',
      tone: 'white',
      spacing: 24,
      opacity: 0.35
    };

    const migrated = migrateToV6(legacy);

    expect(migrated).toEqual({
      pattern: 'dot-ruled',
      tone: 'kokuyo',
      spacing: 28,
      opacity: 0.85,
    });
  });

  it('preserves customized sepia tone paper', () => {
    const customized: PaperConfig = {
      pattern: 'grid',
      tone: 'sepia',
      spacing: 32,
      opacity: 0.6,
    };

    const migrated = migrateToV6(customized);

    // Should remain 100% untouched
    expect(migrated).toEqual(customized);
  });

  it('preserves customized ruled pattern', () => {
    const customized: PaperConfig = {
      pattern: 'ruled',
      tone: 'cream',
      spacing: 28,
      opacity: 0.75,
    };

    const migrated = migrateToV6(customized);

    // Should remain 100% untouched
    expect(migrated).toEqual(customized);
  });

  it('preserves legacy default if spacing was changed', () => {
    const tweaked: PaperConfig = {
      pattern: 'dot',
      tone: 'white',
      spacing: 20, // changed from 24
      opacity: 0.35,
    };

    const migrated = migrateToV6(tweaked);

    // Should remain untouched because user changed spacing
    expect(migrated).toEqual(tweaked);
  });

  it('preserves legacy default if opacity was changed', () => {
    const tweaked: PaperConfig = {
      pattern: 'dot',
      tone: 'white',
      spacing: 24,
      opacity: 0.5, // changed from 0.35
    };

    const migrated = migrateToV6(tweaked);

    // Should remain untouched because user changed opacity
    expect(migrated).toEqual(tweaked);
  });

  it('uses Kokuyo defaults for fresh install (no prior settings)', () => {
    const migrated = migrateToV6(undefined);

    expect(migrated).toEqual({
      pattern: 'dot-ruled',
      tone: 'kokuyo',
      spacing: 28,
      opacity: 0.85,
    });
  });

  it('preserves custom background color', () => {
    const customized: PaperConfig = {
      pattern: 'blank',
      tone: 'white',
      spacing: 24,
      opacity: 0.8,
      customBgColor: '#FFF5E1',
    };

    const migrated = migrateToV6(customized);

    // Should remain 100% untouched
    expect(migrated).toEqual(customized);
  });

  it('preserves custom line color', () => {
    const customized: PaperConfig = {
      pattern: 'grid',
      tone: 'white',
      spacing: 24,
      opacity: 0.5,
      customLineColor: '#8899AA',
    };

    const migrated = migrateToV6(customized);

    // Should remain 100% untouched
    expect(migrated).toEqual(customized);
  });
});

describe('Settings migration v6 → v7', () => {
  afterEach(async () => {
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    useInkStore.setState(useInkStore.getInitialState(), true);
  });

  it('upgrades persisted default smoothing for each brush kind and leaves custom settings intact', async () => {
    const { brushSlots, activeBrushPreset, stylusSettings } = useInkStore.getInitialState();
    const legacySmoothing = { gel: .4, fountain: .45, ballpoint: .1, pencil: .25, highlighter: .5, engineering: .4, eraser: 0, neon: .1 };
    const custom = { ...activeBrushPreset, id: 'custom-gel', smoothing: .72 };
    await inkDb.kv.put({
      key: 'settings',
      value: {
        settingsVersion: 6,
        brushSlots: [...brushSlots.map((brush) => ({ ...brush, smoothing: legacySmoothing[brush.kind] })), custom],
        activeBrushPreset: custom,
        stylusSettings: { ...stylusSettings, smoothing: .72 },
      },
    });

    await useInkStore.getState().hydrateFromDb();
    const state = useInkStore.getState();
    const expected = { gel: .28, fountain: .28, ballpoint: .28, pencil: .28, highlighter: .20, engineering: .15, eraser: 0, neon: .1 };
    const migratedSlots = brushSlots.map((brush) => ({ ...brush, smoothing: expected[brush.kind] }));
    expect(state).toMatchObject({
      settingsVersion: CURRENT_SETTINGS_VERSION,
      brushSlots: [...migratedSlots, custom],
      activeBrushPreset: custom,
      stylusSettings: { smoothing: .72 },
    });
    await state.flushPersistence();
    expect(await inkDb.kv.get('settings')).toMatchObject({
      value: { settingsVersion: CURRENT_SETTINGS_VERSION, brushSlots: [...migratedSlots, custom], activeBrushPreset: custom },
    });
  });
});

describe('Settings migration v7 → v8 (uiScale)', () => {
  beforeEach(async () => {
    await inkDb.open();
  });

  afterEach(async () => {
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    useInkStore.setState(useInkStore.getInitialState(), true);
  });

  it('defaults a fresh store to 110% at the current settings version', async () => {
    await useInkStore.getState().hydrateFromDb();

    expect(useInkStore.getState()).toMatchObject({
      settingsVersion: CURRENT_SETTINGS_VERSION,
      themeSettings: { uiScale: 110 },
      workspaceSettings: { wheelZoomSensitivity: 'normal', copyWithPaperBackground: true },
    });
  });

  it.each([
    { uiScale: 1, expected: 110 },
    { uiScale: undefined, expected: 110 },
    { uiScale: 1.2, expected: 120 },
    { uiScale: 0.95, expected: 100 },
    { uiScale: 100, expected: 100 },
    { uiScale: 110, expected: 110 },
    { uiScale: 120, expected: 120 },
  ])('hydrates and persists v7 uiScale $uiScale as $expected%', async ({ uiScale, expected }) => {
    const theme = { mode: 'dark', accentColor: '#2266AA' };
    await inkDb.kv.put({
      key: 'settings',
      value: {
        settingsVersion: 7,
        themeSettings: uiScale === undefined ? theme : { ...theme, uiScale },
      },
    });

    await useInkStore.getState().hydrateFromDb();

    const state = useInkStore.getState();
    const migratedSettings = {
      settingsVersion: CURRENT_SETTINGS_VERSION,
      themeSettings: { ...theme, uiScale: expected },
    };
    expect(state).toMatchObject(migratedSettings);

    await state.flushPersistence();
    expect(await inkDb.kv.get('settings')).toMatchObject({ value: migratedSettings });
  });

  it.each([
    [100, 100],
    [110, 110],
    [120, 120],
    [0.95, 100],
    [1, 100],
    [1.04, 100],
    [1.05, 110],
    [1.14, 110],
    [1.15, 120],
    [1.2, 120],
    [undefined, 110],
    [NaN, 110],
    [Infinity, 110],
    [-Infinity, 110],
  ])('normalizes uiScale %s to %s', (input, expected) => {
    expect(normalizeUiScale(input)).toBe(expected);
  });
});

describe('Settings migration v9 to v10', () => {
  beforeEach(async () => {
    await inkDb.open();
  });

  afterEach(async () => {
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    useInkStore.setState(useInkStore.getInitialState(), true);
  });

  it('adds the wheel and clipboard defaults while preserving previous workspace preferences', async () => {
    await inkDb.kv.put({ key: 'settings', value: { settingsVersion: 9, workspaceSettings: { handedness: 'left' } } });
    await useInkStore.getState().hydrateFromDb();
    const workspaceSettings = { handedness: 'left', wheelZoomSensitivity: 'normal', copyWithPaperBackground: true };
    expect(useInkStore.getState().workspaceSettings).toMatchObject(workspaceSettings);
    await useInkStore.getState().flushPersistence();
    expect(await inkDb.kv.get('settings')).toMatchObject({ value: { settingsVersion: CURRENT_SETTINGS_VERSION, workspaceSettings } });
  });

  it('restores a changed sensitivity and an explicitly disabled paper background after reloading', async () => {
    await useInkStore.getState().hydrateFromDb();
    const workspaceSettings = { wheelZoomSensitivity: 'fast', copyWithPaperBackground: false } as const;
    useInkStore.getState().setWorkspaceSettings(workspaceSettings);
    await useInkStore.getState().flushPersistence();
    useInkStore.setState(useInkStore.getInitialState(), true);
    await useInkStore.getState().hydrateFromDb();
    expect(useInkStore.getState().workspaceSettings).toMatchObject(workspaceSettings);
  });
});

describe('Settings migration v10 to v11', () => {
  beforeEach(async () => {
    await inkDb.open();
  });

  afterEach(async () => {
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    useInkStore.setState(useInkStore.getInitialState(), true);
  });

  it('enables magnetic snapping for a fresh store before and after hydration', async () => {
    expect(useInkStore.getState().magneticSnapEnabled).toBe(true);
    await useInkStore.getState().hydrateFromDb();
    expect(useInkStore.getState().magneticSnapEnabled).toBe(true);
  });

  it('enables and persists magnetic snapping for settings saved before the toggle', async () => {
    await inkDb.kv.put({ key: 'settings', value: { settingsVersion: 10 } });
    await useInkStore.getState().hydrateFromDb();

    expect(useInkStore.getState().magneticSnapEnabled).toBe(true);
    await useInkStore.getState().flushPersistence();
    expect(await inkDb.kv.get('settings')).toMatchObject({
      value: { settingsVersion: CURRENT_SETTINGS_VERSION, magneticSnapEnabled: true },
    });
  });

  it('restores an explicitly disabled magnetic snap setting after reloading', async () => {
    await useInkStore.getState().hydrateFromDb();
    useInkStore.getState().setMagneticSnapEnabled(false);
    await useInkStore.getState().flushPersistence();

    useInkStore.setState(useInkStore.getInitialState(), true);
    await useInkStore.getState().hydrateFromDb();
    expect(useInkStore.getState().magneticSnapEnabled).toBe(false);
  });
});
