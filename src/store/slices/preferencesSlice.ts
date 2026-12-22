import { defaultStylusButtonActions } from '../../canvas/stylusButtons';
import { healTauriServerUrl } from '../../config/tauriOrigin';
import { inkDb, personalInkDb } from '../../db/inkDb';
import { createSyncOperation } from '../../sync/syncClient';
import { useCollabStore } from '../collabStore';
import { resolveFocusedContext } from '../focusedContext';
import { createDefaultLayers, normalizeLayers } from '../layers';
import { defaultReadingState, defaultWorkspaceSettings } from '../libraryState';
import {
  adaptToolWheelForCanvasOnly,
  applyToolSetToWheel,
  buildToolWheelFromStore,
  BUILT_IN_TOOL_SETS,
  cloneToolWheel,
  defaultBrushes,
  DEFAULT_ERASER,
  DEFAULT_LASER_CONFIG,
  DEFAULT_SHAPE_CONFIG,
  DEFAULT_WHEEL_SLOTS,
  wheelSlotTool,
} from '../toolSets';
import { isDocumentResource, resolveStudyWorkspace } from '../workspaceModel';
import { suiteConfig } from '../../config/suiteConfig';
import { accountCacheBlocked, invalidateAccountWork } from '../../db/accountSessionGuard';
import type {
  BrushPreset,
  InkDocument,
  InkPreferences,
  InkTool,
  PaperConfig,
  ToolSet,
  UiScalePercent,
  WheelPosition,
  WheelSlotConfig,
  WorkspaceToolWheel,
} from '../../types/ink';
import {
  mergePendingRows,
  sameValue,
  toolSnapshot,
  type InkGetState,
  type InkSetState,
  type InkStore,
  type InkStoreRuntime,
  type ToolSnapshot,
} from './types';

export const CURRENT_SETTINGS_VERSION = 12;

export const DEFAULT_WORKSPACE_SIDEBAR_WIDTH = 244;
export const MIN_WORKSPACE_SIDEBAR_WIDTH = 190;
export const MAX_WORKSPACE_SIDEBAR_WIDTH = 340;

export function clampWorkspaceSidebarWidth(width: number): number {
  return Number.isFinite(width)
    ? Math.min(MAX_WORKSPACE_SIDEBAR_WIDTH, Math.max(MIN_WORKSPACE_SIDEBAR_WIDTH, Math.round(width)))
    : DEFAULT_WORKSPACE_SIDEBAR_WIDTH;
}

function createDefaultPreferences(): InkPreferences {
  return {
    workspaceSidebarOpen: true,
    workspaceSidebarWidth: 244,
    settingsVersion: 12,
    workspaceMode: 'board',
    zenMode: false,
    activeTool: 'gel',
    activeBrushPreset: defaultBrushes[0],
    brushSlots: defaultBrushes.map((brush) => ({ ...brush })),
    wheelSlots: DEFAULT_WHEEL_SLOTS,
    activeWheelSlotIndex: 0,
    boardPaper: { pattern: 'dot-ruled', tone: 'auto', spacing: 28, opacity: 0.85 },
    scratchpadPaper: { pattern: 'dot-ruled', tone: 'auto', spacing: 28, opacity: 0.85 },
    syncScratchpadPaper: false,
    pdfMarginPx: 0,
    scratchpadOpen: defaultReadingState.scratchpadOpen,
    scratchpadScope: 'page',
    selectionLockStrokeWidth: true,
    selectionColors: ['#202124', '#A34239', '#3758CA'],
    magneticSnapEnabled: true,
    layers: createDefaultLayers(),
    layerMode: 'auto',
    stylusSettings: {
      pressureGamma: 1,
      smoothing: 0.28,
      palmRejection: true,
      allowMouseAndTouchDraw: true,
      ...defaultStylusButtonActions,
      tailEraser: 'eraser',
      holdToSnapEnabled: true,
      holdToSnapDelayMs: 400,
    },
    themeSettings: { mode: 'light', accentColor: '#5A4FD8', uiScale: 110 },
    penBoxDock: 'bottom',
    penBoxStyle: 'wheel',
    wheelPosition: null,
    recentColors: ['#202124', '#3758CA', '#C94A38', '#23775E', '#D97706', '#7C3AED'],
    workspaceSettings: defaultWorkspaceSettings,
  };
}

export const defaultPreferences: InkPreferences = createDefaultPreferences();

export const MAX_RECENT_COLORS = 6;

/**
 * Normalizes uiScale to one of the allowed discrete values: 100, 110, or 120.
 * Converts legacy float values gracefully.
 */
export function normalizeUiScale(value: unknown): UiScalePercent {
  if (value === 100 || value === 110 || value === 120) return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Legacy float migration
    if (value <= 1.04) return 100;
    if (value >= 1.15) return 120;
    return 110;
  }
  // Invalid or missing -> default to 110
  return 110;
}

/** Returns `#RRGGBB` (upper case) for `#rgb`/`#rrggbb` input, or null when invalid. */
function normalizeRecentHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(value)) return `#${[...value].map((c) => c + c).join('')}`.toUpperCase();
  if (/^[0-9a-f]{6}$/i.test(value)) return `#${value}`.toUpperCase();
  return null;
}

/** Puts `color` first, removes case-insensitive duplicates, and caps the list. */
export function pushRecentColor(list: readonly string[], color: string): string[] {
  const hex = normalizeRecentHex(color);
  if (!hex) return [...list];
  const rest = list.map(normalizeRecentHex).filter((item): item is string => item !== null && item !== hex);
  return [hex, ...new Set(rest)].slice(0, MAX_RECENT_COLORS);
}

export function parseSelectionColors(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((color): color is string => typeof color === 'string') ? [...value] : undefined;
}

function sanitizeRecentColors(value: unknown): string[] {
  if (!Array.isArray(value)) return [...defaultPreferences.recentColors];
  const colors = [...new Set(value.map(normalizeRecentHex).filter((item): item is string => item !== null))];
  return colors.slice(0, MAX_RECENT_COLORS);
}

function sanitizeWheelPosition(value: unknown): WheelPosition | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as Partial<WheelPosition>;
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export function resolveBoardPaper(state: Pick<InkPreferences, 'boardPaper'>, doc?: InkDocument | null): PaperConfig {
  return doc?.paperOverride ?? doc?.paper ?? state.boardPaper;
}

export function resolveScratchpadPaper(state: Pick<InkPreferences, 'boardPaper'>, doc?: InkDocument | null): PaperConfig {
  return doc?.scratchpadPaperOverride ?? state.boardPaper;
}

export function hasBoardPaperOverride(doc?: InkDocument | null): boolean {
  return Boolean(doc?.paperOverride ?? doc?.paper);
}

export function hasScratchpadPaperOverride(doc?: InkDocument | null): boolean {
  return Boolean(doc?.scratchpadPaperOverride);
}

export function selectScratchpadPaper(state: InkStore): PaperConfig {
  return resolveScratchpadPaper(state, state.documents.find((doc) => doc.id === state.activeTabId));
}

function activeBrushFields(brush: BrushPreset) {
  return {
    activeColor: brush.color,
    activeSize: brush.size,
    activeOpacity: brush.opacity,
    engineeringSubMode: brush.engineeringSubMode ?? ('dashed' as const),
    eraserMode: brush.eraserMode ?? ('partial' as const),
  };
}

export function wheelStateFields(wheel: WorkspaceToolWheel) {
  const { wheelSlots, brushSlots, activeTool, activeBrushId, activeToolSetId, activeWheelSlotIndex = -1 } = wheel;
  const slot = wheelSlots[activeWheelSlotIndex];
  const activeBrush = brushSlots.find(({ id }) => id === activeBrushId) ?? brushSlots[0] ?? defaultBrushes[0];
  const eraser = brushSlots.find(({ kind }) => kind === 'eraser') ?? DEFAULT_ERASER;
  const activeBrushPreset = slot?.kind === 'tool' && slot.tool === 'eraser'
    ? { ...eraser, size: slot.eraserSize ?? eraser.size, eraserMode: slot.eraserMode ?? eraser.eraserMode }
    : activeBrush;
  return {
    wheelSlots,
    brushSlots,
    activeTool,
    activeBrushPreset,
    activeToolSetId,
    activeWheelSlotIndex,
    clipMode: activeTool === 'clip',
    shapeConfig: slot?.kind === 'shape' ? slot.shapeConfig : { ...DEFAULT_SHAPE_CONFIG },
    laserConfig: slot?.kind === 'tool' && slot.laserConfig ? slot.laserConfig : { ...DEFAULT_LASER_CONFIG },
    ...activeBrushFields(activeBrushPreset),
  };
}

export function migrateStoredPreferences(stored: Partial<InkPreferences> | undefined): Partial<InkPreferences> | undefined {
  if (!stored) return stored;
  // Companion notes are page-bound in the unified two-canvas model. Legacy
  // persisted document scope is retained only through the document scratchpad
  // targets themselves and must never reactivate the old UI mode.
  if (stored.scratchpadScope === 'document') stored = { ...stored, scratchpadScope: 'page' };
  const version = stored.settingsVersion ?? 1;
  if (version >= CURRENT_SETTINGS_VERSION) return stored;

  const result = { ...stored, settingsVersion: CURRENT_SETTINGS_VERSION };
  if (version < 2) {
    const { activeBrushPreset, brushSlots } = stored;
    result.stylusSettings = { ...defaultPreferences.stylusSettings, ...stored.stylusSettings, ...defaultStylusButtonActions };
    if (brushSlots) {
      result.brushSlots = brushSlots.map((brush) => brush.kind === 'eraser' ? { ...brush, eraserMode: 'partial' } : brush);
    }
    if (activeBrushPreset?.kind === 'eraser') {
      result.activeBrushPreset = { ...activeBrushPreset, eraserMode: 'partial' };
    }
  }
  if (version < 3 && result.pdfMarginPx === 120) result.pdfMarginPx = 0;
  if (version < 4) result.scratchpadPaper = { ...defaultPreferences.boardPaper, ...stored.boardPaper };
  if (version < 5) {
    result.penBoxStyle = 'wheel';
    if (!Array.isArray(result.recentColors)) result.recentColors = [...defaultPreferences.recentColors];
  }
  if (version < 6) {
    // Gentle upgrade: ONLY upgrade untouched legacy default to new Kokuyo default
    const isUntouchedDefault = (p?: Partial<PaperConfig>) =>
      p && p.pattern === 'dot' && p.tone === 'white' && p.spacing === 24 && p.opacity === 0.35
      && !('customBgColor' in p) && !('customLineColor' in p);
    if (isUntouchedDefault(result.boardPaper)) {
      result.boardPaper = { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 28, opacity: 0.85 };
    }
    if (isUntouchedDefault(result.scratchpadPaper)) {
      result.scratchpadPaper = { pattern: 'dot-ruled', tone: 'kokuyo', spacing: 28, opacity: 0.85 };
    }
  }
  if (version < 7) {
    const legacyDefaults: Record<BrushPreset['kind'], readonly number[]> = {
      gel: [.4, .35], fountain: [.45, .4, .35], ballpoint: [], pencil: [.25, .35], highlighter: [.5], engineering: [.4], neon: [], eraser: [],
    };
    const migrateBrush = (brush: BrushPreset): BrushPreset => {
      const defaultBrush = defaultBrushes.find(({ kind }) => kind === brush.kind);
      return defaultBrush && legacyDefaults[brush.kind].includes(brush.smoothing)
        ? { ...brush, smoothing: defaultBrush.smoothing } : brush;
    };
    if (result.brushSlots) result.brushSlots = result.brushSlots.map(migrateBrush);
    if (result.activeBrushPreset) result.activeBrushPreset = migrateBrush(result.activeBrushPreset);
    if (result.stylusSettings?.smoothing === .4) {
      result.stylusSettings = { ...result.stylusSettings, smoothing: defaultPreferences.stylusSettings.smoothing };
    }
  }
  if (version < 8) {
    // Upgrade untouched legacy default (1 or missing) to 110; preserve manual user customizations via normalization.
    const oldUiScale = result.themeSettings?.uiScale;
    if (oldUiScale === undefined || oldUiScale === (1 as unknown)) {
      result.themeSettings = { ...defaultPreferences.themeSettings, ...result.themeSettings, uiScale: 110 };
    } else {
      result.themeSettings = { ...defaultPreferences.themeSettings, ...result.themeSettings, uiScale: normalizeUiScale(oldUiScale) };
    }
  }
  if (version < 9) {
    const wheel = buildToolWheelFromStore({
      activeTool: 'gel', brushSlots: defaultBrushes, activeBrushPreset: defaultBrushes[0], ...result,
    });
    const { activeTool, activeBrushPreset, activeWheelSlotIndex, brushSlots, wheelSlots } = wheelStateFields(wheel);
    Object.assign(result, { activeTool, activeBrushPreset, activeWheelSlotIndex, brushSlots, wheelSlots });
  }
  if (version < 10) {
    result.workspaceSettings = {
      ...defaultWorkspaceSettings,
      ...stored.workspaceSettings,
      wheelZoomSensitivity: stored.workspaceSettings?.wheelZoomSensitivity ?? defaultWorkspaceSettings.wheelZoomSensitivity,
      copyWithPaperBackground: stored.workspaceSettings?.copyWithPaperBackground ?? defaultWorkspaceSettings.copyWithPaperBackground,
      singleKeyShortcutsEnabled: stored.workspaceSettings?.singleKeyShortcutsEnabled ?? defaultWorkspaceSettings.singleKeyShortcutsEnabled,
    };
  }
  if (version < 11 && typeof result.magneticSnapEnabled !== 'boolean') {
    result.magneticSnapEnabled = defaultPreferences.magneticSnapEnabled;
  }
  if (version < 12) {
    for (const key of ['boardPaper', 'scratchpadPaper'] as const) {
      const paper = result[key];
      if (paper?.tone === 'kokuyo' && paper.pattern === 'dot-ruled' && paper.spacing === 28 && paper.opacity === 0.85
        && paper.customBgColor === undefined && paper.customLineColor === undefined) result[key] = defaultPreferences[key];
    }
  }
  result.layers = normalizeLayers(stored.layers);
  result.layerMode = stored.layerMode ?? 'auto';
  return result;
}

export function createPreferencesSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  function savePreferences(patch: Partial<InkPreferences>, staged?: Partial<InkStore>): void {
    const previous = staged ? { ...get(), ...staged } : get();
    const wheelChanged = 'wheelSlots' in patch || 'brushSlots' in patch || 'activeTool' in patch ||
      'activeBrushPreset' in patch || 'activeWheelSlotIndex' in patch;
    runtime.pendingPreferences = { ...runtime.pendingPreferences, ...patch };
    if (wheelChanged) {
      const wheel = buildToolWheelFromStore({ ...previous, ...patch });
      if (wheel.activeTool === 'clip' && previous.activeTool !== 'clip') {
        const { activeTool, activeWheelSlotIndex, activeBrushPreset, wheelSlots } = previous;
        runtime.toolBeforeClip = { activeTool, activeBrushPreset, slotId: wheelSlots[activeWheelSlotIndex]?.slotId };
      } else if (wheel.activeTool !== 'clip') runtime.toolBeforeClip = undefined;
      const fields = { ...patch, ...wheelStateFields(wheel) };
      if (staged) Object.assign(staged, fields);
      else set(fields);
      persistToolWheel(wheel, staged);
    } else if (staged) Object.assign(staged, patch);
    else set(patch);
    runtime.schedulePersistence();
  }

  function persistToolWheel(wheel: WorkspaceToolWheel = buildToolWheelFromStore(get()), staged?: Partial<InkStore>): void {
    const state = staged ? { ...get(), ...staged } : get();
    runtime.pendingPreferences = {
      ...runtime.pendingPreferences,
      wheelSlots: wheel.wheelSlots,
      brushSlots: wheel.brushSlots,
      activeTool: wheel.activeTool,
      activeWheelSlotIndex: wheel.activeWheelSlotIndex,
      activeBrushPreset: state.activeBrushPreset,
    };
    runtime.pendingToolWheel = wheel;
    const lastActiveToolWheel = cloneToolWheel(wheel);
    if (staged) staged.lastActiveToolWheel = lastActiveToolWheel;
    else set({ lastActiveToolWheel });
    if (state.activeTabId && useCollabStore.getState().mode !== 'guest') {
      runtime.saveDocumentPatch(state.activeTabId, { toolWheel: wheel }, staged);
    }
  }

  function loadWorkspaceToolWheel(wheel: WorkspaceToolWheel): void {
    runtime.toolBeforeClip = undefined;
    set(wheelStateFields(cloneToolWheel(wheel)));
  }

  function wheelSlotPatch(index: number, wheel: WorkspaceToolWheel, current: BrushPreset): Partial<InkPreferences> | undefined {
    const slot = wheel.wheelSlots[index];
    const activeTool = slot && wheelSlotTool(slot);
    if (!activeTool) return;
    const fallback = wheel.brushSlots.find(({ id }) => id === current.id) ?? current;
    const activeBrushPreset = slot.kind === 'brush' ? slot.preset ?? fallback : activeTool === 'eraser'
      ? wheel.brushSlots.find(({ kind }) => kind === 'eraser') ?? DEFAULT_ERASER : fallback;
    return { wheelSlots: wheel.wheelSlots, brushSlots: wheel.brushSlots, activeTool, activeBrushPreset, activeWheelSlotIndex: index };
  }

  function activateWheelSlot(index: number, wheel = buildToolWheelFromStore(get())): void {
    const patch = wheelSlotPatch(index, wheel, get().activeBrushPreset);
    if (patch) savePreferences(patch);
  }

  function activeToolPatch(state: InkStore, activeTool: InkTool): Partial<InkPreferences> | undefined {
    const wheel = buildToolWheelFromStore(state);
    const tool = activeTool === 'lasso' ? 'select-lasso' : activeTool;
    const matches = (slot: WheelSlotConfig) => wheelSlotTool(slot) === tool;
    const current = wheel.wheelSlots[wheel.activeWheelSlotIndex];
    if (current && matches(current) && state.activeWheelSlotIndex === wheel.activeWheelSlotIndex && state.activeTool === activeTool) return;
    const preferred = wheel.wheelSlots.findIndex((slot) => matches(slot) && slot.kind === 'brush' && slot.brushId === state.activeBrushPreset.id);
    const index = preferred >= 0 ? preferred : wheel.wheelSlots.findIndex(matches);
    if (index >= 0) return wheelSlotPatch(index, wheel, state.activeBrushPreset);
    const activeBrushPreset = state.activeBrushPreset.kind === activeTool ? state.activeBrushPreset
      : wheel.brushSlots.find((slot) => slot.kind === activeTool)
        ?? defaultBrushes.find((slot) => slot.kind === activeTool) ?? state.activeBrushPreset;
    return { activeTool, activeBrushPreset, activeWheelSlotIndex: -1 };
  }

  function restoreTool(state: InkStore, tool: ToolSnapshot, staged: Partial<InkStore>): void {
    if (sameValue(tool, toolSnapshot(state))) return;
    const { activeBrushPreset: brush, activeWheelSlotIndex: index } = tool;
    const wheelSlots = state.wheelSlots.map((slot, slotIndex) => {
      if (slot.kind === 'brush' && slot.brushId === brush.id) return { ...slot, preset: brush };
      if (slotIndex === index && slot.kind === 'tool' && slot.tool === 'eraser' && tool.activeTool === 'eraser') {
        return { ...slot, eraserSize: brush.size, eraserMode: brush.eraserMode };
      }
      return slot;
    });
    savePreferences({ ...tool, wheelSlots }, staged);
  }

  function replaceActiveSlot(slot: WheelSlotConfig, extra?: Partial<InkPreferences>): void {
    const { activeWheelSlotIndex, wheelSlots } = get();
    savePreferences({ ...extra, wheelSlots: wheelSlots.map((candidate, index) => index === activeWheelSlotIndex ? slot : candidate) });
  }

  function saveToolSet(toolSet: ToolSet, remove = false): void {
    runtime.pendingEntities.toolSets.set(toolSet.id, remove ? null : toolSet);
    runtime.pendingOps.set(`toolPresets:${toolSet.id}`, createSyncOperation('toolPresets', toolSet.id, toolSet.id, remove ? undefined : toolSet));
    set(({ toolSets }) => ({ toolSets: [...toolSets.filter(({ id }) => id !== toolSet.id), ...(remove ? [] : [toolSet])] }));
    runtime.schedulePersistence();
  }

  function editActiveBrush(patch: Partial<Omit<BrushPreset, 'id' | 'kind'>>, extra?: Partial<InkPreferences>): void {
    const { activeTool, activeBrushPreset, brushSlots, wheelSlots, activeWheelSlotIndex } = get();
    if (activeTool !== activeBrushPreset.kind) return;
    const brush = { ...activeBrushPreset, ...patch };
    savePreferences({
      ...extra,
      activeBrushPreset: brush,
      brushSlots: brushSlots.map((slot) => slot.id === brush.id && slot.kind === brush.kind ? brush : slot),
      wheelSlots: wheelSlots.map((slot, index) => slot.kind === 'brush' && index === activeWheelSlotIndex
        ? { ...slot, preset: brush } : slot),
    });
  }

  /** Preference patch recording `color` as most recent, or an empty patch when nothing changes. */
  function recentColorPatch(color: unknown): Partial<InkPreferences> {
    if (typeof color !== 'string' || !normalizeRecentHex(color)) return {};
    const current = get().recentColors;
    const next = pushRecentColor(current, color);
    return next.length === current.length && next.every((item, index) => item === current[index]) ? {} : { recentColors: next };
  }

  runtime.savePreferences = savePreferences;
  runtime.persistToolWheel = persistToolWheel;
  runtime.activeToolPatch = activeToolPatch;
  runtime.restoreTool = restoreTool;
  runtime.resetToolWheelState = () => wheelStateFields(buildToolWheelFromStore(defaultPreferences));
  runtime.wheelStateForPatch = (state, patch) => toolSnapshot({ ...state, ...wheelStateFields(buildToolWheelFromStore({ ...state, ...patch })) });
  runtime.mergePersistedSettings = (stored, preferences) => {
    const existing = migrateStoredPreferences(stored);
    return { settingsVersion: CURRENT_SETTINGS_VERSION, ...existing, ...preferences };
  };
  runtime.buildHydratedPreferences = (persisted, persistedWheel, toolSets) => {
    const stored = migrateStoredPreferences(persisted);
    if (stored !== persisted) {
      runtime.pendingSettingsMigration = true;
      runtime.schedulePersistence();
    }
    const boardPaper = { ...defaultPreferences.boardPaper, ...stored?.boardPaper, ...runtime.pendingPreferences.boardPaper };
    const preferences = {
      ...defaultPreferences,
      ...stored,
      ...runtime.pendingPreferences,
      boardPaper,
      scratchpadPaper: boardPaper,
      stylusSettings: {
        ...defaultPreferences.stylusSettings, ...stored?.stylusSettings, ...runtime.pendingPreferences.stylusSettings,
      },
      themeSettings: {
        ...defaultPreferences.themeSettings, ...stored?.themeSettings, ...runtime.pendingPreferences.themeSettings,
      },
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        ...stored?.workspaceSettings,
        ...runtime.pendingPreferences.workspaceSettings,
        singleKeyShortcutsEnabled: runtime.pendingPreferences.workspaceSettings?.singleKeyShortcutsEnabled
          ?? stored?.workspaceSettings?.singleKeyShortcutsEnabled
          ?? defaultWorkspaceSettings.singleKeyShortcutsEnabled,
      },
    };
    const healedServerUrl = healTauriServerUrl(preferences.workspaceSettings.serverUrl, suiteConfig.cloud?.defaultServerUrl);
    if (healedServerUrl !== preferences.workspaceSettings.serverUrl) {
      preferences.workspaceSettings.serverUrl = healedServerUrl;
      runtime.pendingPreferences = { ...runtime.pendingPreferences, workspaceSettings: preferences.workspaceSettings };
      runtime.schedulePersistence();
    }
    if (preferences.penBoxStyle !== 'wheel' && preferences.penBoxStyle !== 'capsule') preferences.penBoxStyle = defaultPreferences.penBoxStyle;
    preferences.wheelPosition = sanitizeWheelPosition(preferences.wheelPosition);
    if (typeof preferences.workspaceSidebarOpen !== 'boolean') preferences.workspaceSidebarOpen = true;
    preferences.workspaceSidebarWidth = clampWorkspaceSidebarWidth(preferences.workspaceSidebarWidth);
    preferences.recentColors = sanitizeRecentColors(preferences.recentColors);
    preferences.selectionColors = parseSelectionColors(preferences.selectionColors) ?? [...defaultPreferences.selectionColors];
    preferences.themeSettings.uiScale = normalizeUiScale(preferences.themeSettings.uiScale);
    const wheel = buildToolWheelFromStore({
      ...preferences,
      wheelSlots: runtime.pendingPreferences.wheelSlots ?? stored?.wheelSlots ?? (stored ? undefined : DEFAULT_WHEEL_SLOTS),
      activeWheelSlotIndex: runtime.pendingPreferences.activeWheelSlotIndex ?? stored?.activeWheelSlotIndex,
    });
    return {
      ...preferences,
      ...wheelStateFields(wheel),
      toolSets: [...BUILT_IN_TOOL_SETS, ...mergePendingRows(toolSets, runtime.pendingEntities.toolSets)
        .filter((row) => !BUILT_IN_TOOL_SETS.some(({ id }) => id === row.id))],
      lastActiveToolWheel: runtime.pendingToolWheel ?? (persistedWheel ? cloneToolWheel(persistedWheel) : null),
      hydrated: true,
      persistenceError: null,
    };
  };

  const initialPreferences = createDefaultPreferences();
  return {
    ...initialPreferences,
    ...wheelStateFields(buildToolWheelFromStore(initialPreferences)),
    toolSets: [...BUILT_IN_TOOL_SETS],
    lastActiveToolWheel: null,
    lastToolWheelBeforePreset: null,

    loadWorkspaceToolWheel,
    applyToolSet: (id: string, options?: { applySuggestedPaper?: boolean }) => {
      const state = get();
      const toolSet = state.toolSets.find((entry) => entry.id === id);
      if (!toolSet) return;
      const previous = buildToolWheelFromStore(state);
      const wheel = applyToolSetToWheel(toolSet, previous);
      const doc = state.documents.find((entry) => entry.id === state.activeTabId);
      const canClip = !doc || resolveStudyWorkspace(doc, state.documents).resources.some(isDocumentResource);
      set({ lastToolWheelBeforePreset: previous });
      loadWorkspaceToolWheel(canClip ? wheel : adaptToolWheelForCanvasOnly(wheel));
      persistToolWheel();
      runtime.schedulePersistence();
      if (options?.applySuggestedPaper && toolSet.suggestedPaper) {
        const context = resolveFocusedContext(doc, state.documents);
        if (context?.kind === 'canvas' && context.resource) {
          void runtime.library.updateCanvasSettings(context.workspaceId, context.resource.id, { paperOverride: toolSet.suggestedPaper }).catch(() => undefined);
        } else if (context?.ownerDoc) {
          void runtime.library.updateDocumentPaper(context.ownerDoc.id, 'scratchpad', toolSet.suggestedPaper).catch(() => undefined);
        } else if (!doc) get().setBoardPaper(toolSet.suggestedPaper);
      }
    },
    undoLastToolSet: () => {
      const { lastToolWheelBeforePreset } = get();
      if (!lastToolWheelBeforePreset) return;
      loadWorkspaceToolWheel(lastToolWheelBeforePreset);
      set({ lastToolWheelBeforePreset: null });
      persistToolWheel();
      runtime.schedulePersistence();
    },
    saveCurrentAsToolSet: (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return undefined;
      const { wheelSlots, brushSlots } = buildToolWheelFromStore(get());
      const now = Date.now();
      const toolSet: ToolSet = {
        id: crypto.randomUUID(), name: trimmed, icon: 'custom', wheelSlots, brushSlots, createdAt: now, updatedAt: now,
      };
      saveToolSet(toolSet);
      return toolSet;
    },
    renameToolSet: (id: string, name: string) => {
      const toolSet = get().toolSets.find((entry) => entry.id === id);
      const trimmed = name.trim();
      if (toolSet && !toolSet.builtIn && trimmed && toolSet.name !== trimmed) saveToolSet({ ...toolSet, name: trimmed, updatedAt: Date.now() });
    },
    deleteToolSet: (id: string) => {
      const state = get();
      const toolSet = state.toolSets.find((entry) => entry.id === id);
      if (!toolSet || toolSet.builtIn) return;
      if (state.activeToolSetId === id) {
        set({ activeToolSetId: undefined });
        persistToolWheel();
      }
      saveToolSet(toolSet, true);
    },

    setWorkspaceMode: (workspaceMode: InkStore['workspaceMode']) => savePreferences({ workspaceMode }),
    toggleWorkspaceSidebar: () => savePreferences({ workspaceSidebarOpen: !get().workspaceSidebarOpen }),
    setWorkspaceSidebarWidth: (width: number) => savePreferences({ workspaceSidebarWidth: clampWorkspaceSidebarWidth(width) }),
    setWorkspaceSettings: (patch: Partial<InkStore['workspaceSettings']>) => {
      const { workspaceSettings: previous, recentAiBatch } = get();
      const workspaceSettings = { ...previous, ...patch };
      if (inkDb === personalInkDb && !accountCacheBlocked() && previous.authToken &&
          (previous.authToken !== workspaceSettings.authToken || previous.serverUrl !== workspaceSettings.serverUrl)) invalidateAccountWork();
      if (inkDb === personalInkDb && previous.authToken && previous.accountId &&
          (!workspaceSettings.authToken || workspaceSettings.accountId !== previous.accountId)) runtime.clearAccountWorkspaceMemory();
      if (workspaceSettings.serverUrl !== previous.serverUrl || workspaceSettings.authToken !== previous.authToken ||
          workspaceSettings.accountId !== previous.accountId) {
        delete workspaceSettings.accountProfile;
        if (recentAiBatch) set({ recentAiBatch: null });
      }
      savePreferences({ workspaceSettings });
    },
    replaceRefreshedTokens: ({ authToken, refreshToken, expectedAuthToken, expectedAccountId, expectedServerUrl }: Parameters<InkStore['replaceRefreshedTokens']>[0]) => {
      const nextAccess = authToken.trim();
      if (!nextAccess) return false;
      const previous = get().workspaceSettings;
      if (!previous.authToken?.trim()) return false;
      if (expectedAuthToken !== undefined && previous.authToken.trim() !== expectedAuthToken.trim()) return false;
      if (expectedAccountId !== undefined && previous.accountId !== expectedAccountId) return false;
      if (expectedServerUrl !== undefined && previous.serverUrl !== expectedServerUrl) return false;
      const nextRefresh = refreshToken?.trim();
      const workspaceSettings = { ...previous, authToken: nextAccess, ...(nextRefresh ? { refreshToken: nextRefresh } : {}) };
      savePreferences({ workspaceSettings });
      return true;
    },
    setZenMode: (zenMode: boolean) => savePreferences({ zenMode }),
    toggleZenMode: () => savePreferences({ zenMode: !get().zenMode }),
    setActiveTool: (activeTool: InkTool) => {
      const patch = activeToolPatch(get(), activeTool);
      if (patch) savePreferences(patch);
    },
    setActiveBrushPreset: (preset: BrushPreset | string) => {
      const wheel = buildToolWheelFromStore(get());
      const brush = typeof preset === 'string' ? wheel.brushSlots.find((slot) => slot.id === preset) : preset;
      if (!brush) return;
      const index = wheel.wheelSlots.findIndex((slot) => slot.kind === 'brush' && slot.brushId === brush.id);
      const slot = wheel.wheelSlots[index];
      if (slot?.kind === 'brush') {
        wheel.wheelSlots[index] = { ...slot, preset: { ...brush } };
        activateWheelSlot(index, wheel);
        return;
      }
      if (brush.kind === 'eraser' && wheel.wheelSlots.some((candidate) => wheelSlotTool(candidate) === 'eraser')) {
        get().setActiveTool('eraser');
      } else savePreferences({ activeBrushPreset: brush, activeTool: brush.kind, activeWheelSlotIndex: -1 });
    },
    setBrushSlots: (brushSlots: BrushPreset[]) => {
      const { activeBrushPreset, activeTool, wheelSlots } = get();
      const nextSlots = wheelSlots.map((slot) => {
        const updated = slot.kind === 'brush' && brushSlots.find(({ id }) => id === slot.brushId);
        return updated ? { ...slot, preset: { ...updated } } : slot;
      });
      const matching = brushSlots.find((slot) => slot.id === activeBrushPreset.id);
      savePreferences({
        brushSlots, wheelSlots: nextSlots,
        ...(matching && { activeBrushPreset: matching, activeTool: activeTool === activeBrushPreset.kind ? matching.kind : activeTool }),
      });
    },
    updateBrushSlot: (id: string, patch: Partial<Omit<BrushPreset, 'id'>>) => {
      get().setBrushSlots(get().brushSlots.map((slot) => slot.id === id ? { ...slot, ...patch } : slot));
    },
    setActiveColor: (color: string) => {
      const { activeTool, setShapeConfig, setLaserConfig } = get();
      if (activeTool === 'shape') setShapeConfig({ color });
      else if (activeTool === 'laser') setLaserConfig({ color });
      else editActiveBrush({ color }, recentColorPatch(color));
    },
    setActiveSize: (size: number) => {
      if (!Number.isFinite(size) || size <= 0) return;
      const { activeTool, wheelSlots, activeWheelSlotIndex, setShapeConfig, setLaserConfig } = get();
      const slot = wheelSlots[activeWheelSlotIndex];
      if (activeTool === 'shape') setShapeConfig({ strokeWidth: size });
      else if (activeTool === 'laser') setLaserConfig({ size });
      else if (slot?.kind === 'tool' && slot.tool === 'eraser') replaceActiveSlot({ ...slot, eraserSize: size });
      else editActiveBrush({ size });
    },
    setActiveOpacity: (opacity: number) => {
      if (!Number.isFinite(opacity)) return;
      const value = Math.max(0, Math.min(1, opacity));
      if (get().activeTool === 'shape') get().setShapeConfig({ opacity: value });
      else editActiveBrush({ opacity: value });
    },
    setEngineeringSubMode: (engineeringSubMode: InkStore['engineeringSubMode']) => editActiveBrush({ engineeringSubMode }),
    setEraserMode: (eraserMode: InkStore['eraserMode']) => {
      const { activeTool, wheelSlots, activeWheelSlotIndex } = get();
      const slot = wheelSlots[activeWheelSlotIndex];
      if (slot?.kind === 'tool' && slot.tool === 'eraser') replaceActiveSlot({ ...slot, eraserMode });
      else if (activeTool === 'eraser') editActiveBrush({ eraserMode });
    },
    setBoardPaper: (patch: Partial<PaperConfig>) => {
      const boardPaper = { ...get().boardPaper, ...patch };
      savePreferences({ boardPaper, scratchpadPaper: boardPaper });
    },
    setScratchpadPaper: (patch: Partial<PaperConfig>) => get().setBoardPaper(patch),
    setSyncScratchpadPaper: (syncScratchpadPaper: boolean) => savePreferences({ syncScratchpadPaper }),
    setClipMode: (clipMode: boolean) => {
      const { activeTool, activeBrushPreset, setActiveTool, setActiveBrushPreset, wheelSlots } = get();
      if (clipMode) setActiveTool('clip');
      else if (activeTool === 'clip') {
        const previous = runtime.toolBeforeClip;
        const index = wheelSlots.findIndex(({ slotId }) => slotId === previous?.slotId);
        const slot = wheelSlots[index];
        if (slot && wheelSlotTool(slot) === previous?.activeTool) activateWheelSlot(index);
        else if (previous) {
          savePreferences({ activeTool: previous.activeTool, activeBrushPreset: previous.activeBrushPreset, activeWheelSlotIndex: -1 });
        } else setActiveBrushPreset(activeBrushPreset);
      }
    },
    setScratchpadOpen: (scratchpadOpen: boolean) => savePreferences({ scratchpadOpen }),
    setScratchpadScope: () => savePreferences({ scratchpadScope: 'page' }),
    setSelectionLockStrokeWidth: (selectionLockStrokeWidth: boolean) => savePreferences({ selectionLockStrokeWidth }),
    setSelectionColors: (colors: string[]) => {
      const selectionColors = parseSelectionColors(colors);
      if (!selectionColors) return;
      const id = 'selectionColors';
      runtime.pendingOps.set(`preferences:${id}`, createSyncOperation('preferences', id, id, { id, selectionColors }));
      savePreferences({ selectionColors });
    },
    setStylusSettings: (patch: Partial<InkStore['stylusSettings']>) => savePreferences({ stylusSettings: { ...get().stylusSettings, ...patch } }),
    setMagneticSnapEnabled: (magneticSnapEnabled: boolean) => savePreferences({ magneticSnapEnabled }),
    setThemeSettings: (patch: Partial<InkStore['themeSettings']>) => savePreferences({ themeSettings: { ...get().themeSettings, ...patch } }),
    setPenBoxDock: (penBoxDock: InkStore['penBoxDock']) => savePreferences({ penBoxDock }),
    setPenBoxStyle: (penBoxStyle: InkStore['penBoxStyle']) => {
      if (penBoxStyle === 'wheel' || penBoxStyle === 'capsule') savePreferences({ penBoxStyle });
    },
    setWheelPosition: (position: WheelPosition | null) => savePreferences({ wheelPosition: sanitizeWheelPosition(position) }),
    activateWheelSlot,
    setWheelSlot: (index: number, slot: Parameters<InkStore['setWheelSlot']>[1]) => {
      if (!Number.isInteger(index) || index < 0 || index >= DEFAULT_WHEEL_SLOTS.length) return;
      const wheel = buildToolWheelFromStore(get());
      const previous = wheel.wheelSlots[index];
      const { slotId } = previous;
      if (slot.kind === 'brush') {
        const source = slot.preset ?? wheel.brushSlots.find(({ id }) => id === slot.brushId)
          ?? defaultBrushes.find(({ id }) => id === slot.brushId);
        if (!source) return;
        const brushId = `slot-${index}-${source.kind}-${crypto.randomUUID()}`;
        const preset = { ...source, pressureGamma: source.pressureGamma ?? get().stylusSettings.pressureGamma, id: brushId };
        wheel.wheelSlots[index] = { slotId, kind: 'brush', brushId, preset };
      } else if (slot.kind === 'shape') wheel.wheelSlots[index] = { slotId, kind: 'shape', shapeConfig: { ...slot.shapeConfig } };
      else wheel.wheelSlots[index] = { ...slot, slotId };
      if (previous.kind === 'brush') wheel.brushSlots = wheel.brushSlots.filter(({ id }) => id !== previous.brushId);
      if (index === wheel.activeWheelSlotIndex && slot.kind === 'tool' && slot.tool === 'clip') {
        const state = get();
        const doc = state.documents.find(({ id }) => id === state.activeTabId);
        const clipAvailable = doc ? resolveStudyWorkspace(doc, state.documents).resources.some(isDocumentResource)
          : Boolean(state.activePdfDocId);
        if (clipAvailable) activateWheelSlot(index, wheel);
        else savePreferences({ wheelSlots: wheel.wheelSlots, brushSlots: wheel.brushSlots, activeWheelSlotIndex: undefined });
      } else if (index === wheel.activeWheelSlotIndex) activateWheelSlot(index, wheel);
      else savePreferences({ wheelSlots: wheel.wheelSlots, brushSlots: wheel.brushSlots });
    },
    moveWheelSlot: (fromIndex: number, toIndex: number) => {
      const { wheelSlots, activeWheelSlotIndex } = get();
      if (fromIndex === toIndex || !wheelSlots[fromIndex] || !wheelSlots[toIndex]) return;
      const active = wheelSlots[activeWheelSlotIndex];
      const next = [...wheelSlots];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      savePreferences({ wheelSlots: next, activeWheelSlotIndex: next.indexOf(active) });
    },
    resetWheelSlots: () => savePreferences({ wheelSlots: undefined, activeWheelSlotIndex: undefined }),
    addRecentColor: (color: string) => {
      const patch = recentColorPatch(color);
      if (patch.recentColors) savePreferences(patch);
    },
    setActiveSmoothing: (smoothing: number) => {
      if (Number.isFinite(smoothing)) editActiveBrush({ smoothing: Math.max(0, Math.min(1, smoothing)) });
    },
    setActivePressureGamma: (pressureGamma: number) => {
      if (Number.isFinite(pressureGamma) && pressureGamma > 0) editActiveBrush({ pressureGamma });
    },
    setShapeConfig: (patch: Partial<InkStore['shapeConfig']>) => {
      const { activeTool, shapeConfig, wheelSlots, activeWheelSlotIndex } = get();
      if (activeTool !== 'shape') return;
      const slot = wheelSlots[activeWheelSlotIndex];
      const next = { ...shapeConfig, ...patch };
      if (patch.maskReveal && next.fillMode === 'stroke') next.fillMode = 'fill';
      if (slot?.kind === 'shape') replaceActiveSlot({ ...slot, shapeConfig: next }, recentColorPatch(patch.color ?? patch.fillColor));
      else set({ shapeConfig: next });
    },
    setLaserConfig: (patch: Partial<InkStore['laserConfig']>) => {
      const { activeTool, laserConfig, wheelSlots, activeWheelSlotIndex } = get();
      if (activeTool !== 'laser') return;
      const slot = wheelSlots[activeWheelSlotIndex];
      const next = { ...laserConfig, ...patch };
      if (slot?.kind === 'tool' && slot.tool === 'laser') replaceActiveSlot({ ...slot, laserConfig: next }, recentColorPatch(patch.color));
      else set({ laserConfig: next });
    },
  };
}
