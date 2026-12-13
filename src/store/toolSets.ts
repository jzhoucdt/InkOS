import type { BrushPreset, InkTool, LaserToolConfig, ShapeToolConfig, ToolSet, WheelSlotConfig, WheelToolKind, WorkspaceToolWheel } from '../types/ink';

type OptionalSlotId<T> = T extends WheelSlotConfig ? Omit<T, 'slotId'> & { slotId?: string } : never;
export type WheelSlotInput = OptionalSlotId<WheelSlotConfig>;
type NormalizedToolWheel = WorkspaceToolWheel & { activeWheelSlotIndex: number };

export const DEFAULT_SHAPE_CONFIG: ShapeToolConfig = {
  shapeKind: 'rect', fillMode: 'stroke', color: '#202124', strokeWidth: 2, opacity: 1,
};
export const DEFAULT_LASER_CONFIG: LaserToolConfig = { color: '#FF2E4C', size: 6 };

export const LAST_ACTIVE_TOOL_WHEEL_KEY = 'last-active-tool-wheel';

function brush(id: string, name: string, kind: BrushPreset['kind'], color: string, size: number,
  opacity = 1, smoothing = 0.10): BrushPreset {
  return { id, name, kind, color, size, opacity, smoothing };
}

export const DEFAULT_ERASER = { ...brush('eraser', '橡皮擦', 'eraser', '#202124', 16, 1, 0), eraserMode: 'partial' as const };
const finePen = brush('canvas-fine-pen', '细签字笔', 'gel', '#202124', 1.2);

export const defaultBrushes: BrushPreset[] = [
  brush('gel', '签字笔', 'gel', '#202124', 3.5),
  brush('fountain', '钢笔', 'fountain', '#172554', 5),
  brush('pencil', '铅笔', 'pencil', '#3f3f46', 3, .8),
  brush('highlighter', '荧光笔', 'highlighter', '#facc15', 18, .35, .20),
  { ...brush('engineering', '工程笔', 'engineering', '#202124', 3, 1, .15), engineeringSubMode: 'dashed' },
  { ...DEFAULT_ERASER },
  brush('neon', '霓虹发光笔', 'neon', '#00A8FF', 4),
];

function brushSlot(slotId: string, preset: BrushPreset): WheelSlotConfig {
  return { slotId, kind: 'brush', brushId: preset.id, preset: { ...preset } };
}

function toolSlot(slotId: string, tool: WheelToolKind, eraser = DEFAULT_ERASER): WheelSlotConfig {
  return {
    slotId, kind: 'tool', tool,
    ...(tool === 'eraser' && { eraserMode: eraser.eraserMode, eraserSize: eraser.size }),
    ...(tool === 'laser' && { laserConfig: { ...DEFAULT_LASER_CONFIG } }),
  };
}

export const DEFAULT_WHEEL_SLOTS: WheelSlotConfig[] = [
  ...defaultBrushes.slice(0, 4).map((preset, index) => brushSlot(`slot-${index}`, { pressureGamma: 1, ...preset })),
  toolSlot('slot-4', 'eraser'),
  toolSlot('slot-5', 'select-lasso'),
  toolSlot('slot-6', 'clip'),
  toolSlot('slot-7', 'note'),
];

function builtIn(id: string, name: string, icon: ToolSet['icon'], brushes: BrushPreset[],
  tools: WheelToolKind[], suggestedPaper?: ToolSet['suggestedPaper']): ToolSet {
  const presets = brushes.map((preset) => ({ pressureGamma: 1, ...preset }));
  return {
    id, name, icon, builtIn: true, suggestedPaper, createdAt: 0, updatedAt: 0,
    brushSlots: [...presets, { ...DEFAULT_ERASER, name: '橡皮擦' }],
    wheelSlots: [
      ...presets.map((preset, index) => brushSlot(`${id}-slot-${index}`, preset)),
      ...tools.map((tool, index) => toolSlot(`${id}-slot-${presets.length + index}`, tool)),
    ],
  };
}

export const BUILT_IN_TOOL_SETS: ToolSet[] = [
  builtIn('math-derivation', '数理推导', 'math', [
    brush('math-gel-black', '黑签字笔', 'gel', '#202124', 1.5),
    brush('math-fountain-blue', '蓝钢笔', 'fountain', '#2B4C9B', 1.5),
    brush('math-gel-red', '赭红细笔', 'gel', '#A93F35', 1.2),
    brush('math-pencil-gray', '灰铅笔', 'pencil', '#52555E', 2, 0.82),
    { ...brush('math-engineering-dashed', '工程虚线笔', 'engineering', '#2B303A', 1.5, 1, 0.15), engineeringSubMode: 'dashed' },
  ], ['eraser', 'select-lasso', 'note']),
  builtIn('paper-reading', '论文精读', 'paper', [
    brush('paper-gel-black', '黑签字笔', 'gel', '#202124', 1.5),
    brush('paper-gel-red', '红批注笔', 'gel', '#C93B32', 1.5),
    brush('paper-highlighter-yellow', '暖黄荧光笔', 'highlighter', '#FACC15', 18, 0.36, 0.20),
    brush('paper-highlighter-blue', '淡蓝荧光笔', 'highlighter', '#60A5FA', 18, 0.34, 0.20),
  ], ['eraser', 'select-lasso', 'clip', 'note']),
  builtIn('dark-chalkboard', '深色黑板', 'chalkboard', [
    brush('chalk-pencil-white', '象牙白粉笔', 'pencil', '#F5F1E6', 2, 0.94),
    brush('chalk-pencil-yellow', '暖黄粉笔', 'pencil', '#F7D774', 1.8, 0.92),
    brush('chalk-pencil-cyan', '晴空青粉笔', 'pencil', '#67D8EF', 1.8, 0.92),
    brush('chalk-pencil-pink', '珊瑚粉粉笔', 'pencil', '#F48C8C', 1.8, 0.92),
  ], ['eraser', 'select-lasso', 'clip', 'note'], { tone: 'chalkboard', pattern: 'blank' }),
];

export function wheelSlotTool(slot: WheelSlotConfig): InkTool | undefined {
  if (slot.kind === 'brush') return slot.preset?.kind;
  return slot.kind === 'tool' ? slot.tool : 'shape';
}

export function normalizeWheelSlots(
  wheelSlots: readonly WheelSlotInput[] | undefined,
  brushSlots: readonly BrushPreset[],
  activeTool: InkTool,
  activeBrushId: string,
  activeWheelSlotIndex?: number,
): Pick<WorkspaceToolWheel, 'wheelSlots' | 'brushSlots' | 'activeBrushId'> & { activeWheelSlotIndex: number } {
  const originalBrushes = new Map(brushSlots.map((preset) => [preset.id, { ...preset }]));
  const brushes = new Map(originalBrushes);
  const activeBrush = originalBrushes.get(activeBrushId);
  const legacyEraser = activeTool === 'eraser' && activeBrush?.kind === 'eraser' ? activeBrush
    : brushSlots.find((preset) => preset.kind === 'eraser') ?? DEFAULT_ERASER;
  const slotIds = new Set<string>();
  const brushIds = new Set<string>();
  const reservedSlotIds = new Set(wheelSlots?.map((slot) => slot?.slotId));
  const reservedBrushIds = new Set(wheelSlots?.flatMap((slot) => slot?.kind === 'brush' ? [slot.brushId] : []));

  const slots = DEFAULT_WHEEL_SLOTS.map((fallback, index): WheelSlotConfig => {
    const provided = wheelSlots?.[index];
    const slot = provided ?? fallback;
    let slotId = slot.slotId || `slot-${index}`;
    while (slotIds.has(slotId) || (slotId !== slot.slotId && reservedSlotIds.has(slotId))) slotId = `${slotId}-${index}`;
    slotIds.add(slotId);

    if (slot.kind === 'shape') return { slotId, kind: 'shape', shapeConfig: { ...DEFAULT_SHAPE_CONFIG, ...slot.shapeConfig } };
    if (slot.kind === 'tool') return {
      ...toolSlot(slotId, slot.tool), ...slot, slotId,
      ...(slot.tool === 'eraser' && {
        eraserMode: (provided?.kind === 'tool' ? provided.eraserMode : undefined) ?? legacyEraser.eraserMode ?? 'partial',
        eraserSize: (provided?.kind === 'tool' ? provided.eraserSize : undefined) ?? legacyEraser.size,
      }),
      ...(slot.tool === 'laser' && { laserConfig: { ...DEFAULT_LASER_CONFIG, ...slot.laserConfig } }),
    };

    let brushId = slot.brushId;
    const preset = (provided?.kind === 'brush' ? provided.preset : undefined) ?? originalBrushes.get(brushId)
      ?? slot.preset ?? defaultBrushes.find(({ id }) => id === brushId);
    const source = preset ?? (fallback.kind === 'brush' ? fallback.preset : undefined) ?? defaultBrushes[0];
    if (brushIds.has(brushId) || !brushId) {
      brushId = `${slotId}-${source.kind}`;
      while (brushes.has(brushId) || reservedBrushIds.has(brushId)) brushId = `${brushId}-${index}`;
    }
    brushIds.add(brushId);
    const privatePreset = { ...source, id: brushId };
    brushes.set(brushId, privatePreset);
    return brushSlot(slotId, privatePreset);
  });

  const tool = activeTool === 'lasso' ? 'select-lasso' : activeTool;
  const matchesTool = (slot: WheelSlotConfig) => wheelSlotTool(slot) === tool;
  const matchesInstance = (slot: WheelSlotConfig) => matchesTool(slot) && (slot.kind !== 'brush' || slot.brushId === activeBrushId);
  const requested = activeWheelSlotIndex === undefined ? undefined : slots[activeWheelSlotIndex];
  const activeIndex = activeWheelSlotIndex === -1 ? -1
    : activeWheelSlotIndex !== undefined && requested && matchesTool(requested) ? activeWheelSlotIndex
    : slots.findIndex(matchesInstance);
  const active = slots[activeIndex];
  return {
    wheelSlots: slots,
    brushSlots: [...brushes.values()],
    activeBrushId: active?.kind === 'brush' ? active.brushId : activeBrushId,
    activeWheelSlotIndex: activeIndex,
  };
}

export function cloneToolWheel(wheel: WorkspaceToolWheel): NormalizedToolWheel {
  const { wheelSlots, brushSlots, activeTool, activeBrushId, activeWheelSlotIndex } = wheel;
  return {
    ...wheel,
    ...normalizeWheelSlots(wheelSlots, brushSlots, activeTool, activeBrushId, activeWheelSlotIndex),
  };
}

export function adaptToolWheelForCanvasOnly(wheel: WorkspaceToolWheel): WorkspaceToolWheel {
  const next = cloneToolWheel(wheel);
  if (next.activeTool !== 'clip' && !next.wheelSlots.some((slot) => slot.kind === 'tool' && slot.tool === 'clip')) return next;
  const clipIndex = next.activeWheelSlotIndex === -1
    ? next.wheelSlots.findIndex((slot) => slot.kind === 'tool' && slot.tool === 'clip') : next.activeWheelSlotIndex;
  next.wheelSlots = next.wheelSlots.map((slot) => slot.kind === 'tool' && slot.tool === 'clip'
    ? brushSlot(slot.slotId, finePen) : slot);
  if (next.activeTool === 'clip') {
    next.activeTool = finePen.kind;
    next.activeBrushId = clipIndex < 0 ? next.brushSlots.find(({ kind }) => kind === finePen.kind)?.id ?? finePen.id : finePen.id;
    next.activeWheelSlotIndex = clipIndex < 0 ? next.wheelSlots.findIndex((slot) => wheelSlotTool(slot) === finePen.kind) : clipIndex;
  }
  return cloneToolWheel(next);
}

export function restoreClipTool(wheel: WorkspaceToolWheel): WorkspaceToolWheel {
  const next = cloneToolWheel(wheel);
  if (next.wheelSlots.some((slot) => slot.kind === 'tool' && slot.tool === 'clip')) return next;
  const index = next.wheelSlots.findIndex((slot) => slot.kind === 'brush' && slot.brushId === finePen.id
    && Object.entries(finePen).every(([key, value]) => slot.preset?.[key as keyof BrushPreset] === value));
  if (index < 0) return next;
  next.wheelSlots[index] = toolSlot(next.wheelSlots[index].slotId, 'clip');
  if (next.activeWheelSlotIndex === index) next.activeWheelSlotIndex = -1;
  return next;
}

export function buildToolWheelFromStore(state: {
  wheelSlots?: WheelSlotConfig[];
  brushSlots: BrushPreset[];
  activeTool: InkTool;
  activeBrushPreset: BrushPreset;
  activeToolSetId?: string;
  activeWheelSlotIndex?: number;
}): NormalizedToolWheel {
  const { wheelSlots, brushSlots, activeTool, activeBrushPreset, activeToolSetId, activeWheelSlotIndex } = state;
  const selected = wheelSlots?.[activeWheelSlotIndex ?? -1];
  const index = brushSlots.findIndex(({ id }) => id === activeBrushPreset.id);
  const brushes = [...brushSlots];
  if (selected?.kind !== 'tool' || selected.tool !== 'eraser' || activeTool !== 'eraser') {
    brushes[index === -1 ? brushes.length : index] = activeBrushPreset;
  }
  return { activeTool, activeToolSetId,
    ...normalizeWheelSlots(wheelSlots, brushes, activeTool, activeBrushPreset.id, activeWheelSlotIndex) };
}

export function applyToolSetToWheel(toolSet: ToolSet, previous?: WorkspaceToolWheel): WorkspaceToolWheel {
  const firstBrushIndex = toolSet.wheelSlots.findIndex((slot) => slot.kind === 'brush');
  const firstSlot = toolSet.wheelSlots[firstBrushIndex < 0 ? 0 : firstBrushIndex];
  const active = (firstSlot?.kind === 'brush' ? firstSlot.preset ?? toolSet.brushSlots.find(({ id }) => id === firstSlot.brushId) : undefined)
    ?? toolSet.brushSlots.find(({ kind }) => kind !== 'eraser') ?? toolSet.brushSlots[0];
  return cloneToolWheel({
    wheelSlots: toolSet.wheelSlots,
    brushSlots: toolSet.brushSlots,
    activeBrushId: active?.id ?? previous?.activeBrushId ?? 'gel',
    activeTool: (firstSlot && wheelSlotTool(firstSlot)) ?? active?.kind ?? previous?.activeTool ?? 'gel',
    activeWheelSlotIndex: firstBrushIndex < 0 ? 0 : firstBrushIndex,
    activeToolSetId: toolSet.id,
  });
}
