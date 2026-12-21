import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useCanvasInteraction, type ActiveCanvasSelection, type SelectionBrushDraft } from '../canvas/canvasInteraction';
import { beginSelectionWheelEdit, endSelectionWheelEdit, flushSelectionWheelEdit, ROUTED_WHEEL_EVENT, type WheelInput } from '../canvas/wheelRouter';
import { useInkStore } from '../store/useInkStore';
import type { BrushKind, BrushPreset, EngineeringSubMode, ShapeToolConfig, Stroke } from '../types/ink';

export type PenKind = Exclude<BrushKind, 'eraser'>;

/** Panels owned by a pen box (the radial color wheel is tracked separately so it can stack on a panel). */
export type PenBoxPopover = 'detail' | 'size' | 'opacity' | 'smoothing' | 'utility';
export type ScrubAttribute = 'size' | 'opacity' | 'smoothing';
export type ShapeColorChannel = 'stroke' | 'fill';
type WheelBrushPatch = Partial<Pick<BrushPreset, ScrubAttribute | 'color'>>;

export function resolveShapeColorChannel(shapeConfig: ShapeToolConfig, preferred: ShapeColorChannel): ShapeColorChannel {
  return shapeConfig.fillMode === 'both' ? preferred : shapeConfig.fillMode;
}

export function useRadialWheelInput(
  root: RefObject<HTMLElement | null>,
  handle: (input: WheelInput, target: Element | null) => void,
  enabled = true,
): void {
  const latest = useRef(handle);
  latest.current = handle;
  useLayoutEffect(() => {
    const element = root.current;
    if (!enabled || !element) return;
    const consume = (event: Event, input: WheelInput) => {
      event.preventDefault();
      event.stopPropagation();
      latest.current(input, event.target instanceof Element ? event.target : null);
    };
    const native = (event: WheelEvent) => consume(event, event);
    const routed = (event: Event) => consume(event, (event as CustomEvent<WheelInput>).detail);
    element.addEventListener('wheel', native, { passive: false });
    element.addEventListener(ROUTED_WHEEL_EVENT, routed);
    return () => {
      element.removeEventListener('wheel', native);
      element.removeEventListener(ROUTED_WHEEL_EVENT, routed);
    };
  }, [enabled, root]);
}

/** Brush attributes shown by the pen UI: either the active preset or the (possibly mixed) selection. */
export interface DisplayedBrush {
  color: string;
  size: number;
  opacity: number;
  smoothing: number;
  kind: BrushKind;
  engineeringSubMode?: EngineeringSubMode;
  mixedColor: boolean;
  mixedSize: boolean;
  mixedOpacity: boolean;
  mixedSmoothing: boolean;
  mixedKind: boolean;
}

export const OPACITY_MIN = 0;

/** Value range of the size control for a brush kind (`null` = mixed selection). */
export function sizeRange(kind: BrushKind | null): { min: number; max: number; step: number } {
  if (kind === 'eraser') return { min: 4, max: 64, step: 1 };
  if (kind === 'highlighter') return { min: 6, max: 48, step: 1 };
  if (kind === null) return { min: 0.5, max: 48, step: 0.5 };
  return { min: 0.5, max: 20, step: 0.1 };
}

export function attributeRange(attribute: ScrubAttribute, kind: BrushKind | null): { min: number; max: number; step: number } {
  if (attribute === 'size') return sizeRange(kind);
  if (attribute === 'opacity') return { min: OPACITY_MIN, max: 1, step: 0.01 };
  return { min: 0, max: 1, step: 0.01 };
}

export function clampAttribute(attribute: ScrubAttribute, kind: BrushKind | null, value: number): number {
  const { min, max, step } = attributeRange(attribute, kind);
  const snapped = Math.round(value / step) * step;
  return Math.max(min, Math.min(max, Number(snapped.toFixed(3))));
}

export function formatSize(size: number, kind: BrushKind | null): string {
  return kind === 'highlighter' || kind === 'eraser' || size >= 10 ? String(Math.round(size)) : size.toFixed(1);
}

function distinct<T>(values: readonly T[]): boolean {
  return values.some((value) => !Object.is(value, values[0]));
}

function selectionStrokeBrush({ brush, shape }: Stroke, patch?: Partial<BrushPreset> | null): BrushPreset {
  if (!shape) return patch ? { ...brush, ...patch } : brush;
  const color = shape.maskReveal || shape.fillMode === 'fill' ? shape.fillColor || shape.strokeColor : shape.strokeColor;
  return {
    ...brush,
    color: patch?.color ?? color,
    size: patch?.size ?? shape.strokeWidth,
    opacity: patch?.opacity ?? shape.opacity,
  };
}

/** Merges the selection's strokes (with any live draft) into one displayed brush with mixed-value flags. */
export function describeSelectionBrush(strokes: ActiveCanvasSelection['strokes'], patch?: Partial<BrushPreset> | null): DisplayedBrush | null {
  if (!strokes.length) return null;
  const brushes = strokes.map((stroke) => selectionStrokeBrush(stroke, patch));
  const handwriting = brushes.filter((_, index) => !strokes[index].shape);
  const first = brushes[0];
  const pen = handwriting[0] ?? first;
  return {
    color: first.color,
    size: first.size,
    opacity: first.opacity,
    smoothing: pen.smoothing,
    kind: pen.kind,
    engineeringSubMode: pen.engineeringSubMode,
    mixedColor: distinct(brushes.map((brush) => brush.color.toLowerCase())),
    mixedSize: distinct(brushes.map((brush) => brush.size)),
    mixedOpacity: distinct(brushes.map((brush) => brush.opacity)),
    mixedSmoothing: distinct(handwriting.map((brush) => brush.smoothing)),
    mixedKind: distinct(handwriting.map((brush) => brush.kind)),
  };
}

/** The full-preset patch Channel A stamps onto selected strokes. */
export function presetPatch(slot: BrushPreset): Partial<BrushPreset> {
  return {
    id: slot.id, name: slot.name, kind: slot.kind, color: slot.color, size: slot.size,
    opacity: slot.opacity, smoothing: slot.smoothing, pressureGamma: slot.pressureGamma, engineeringSubMode: slot.engineeringSubMode,
  };
}

function toolBrush({ activeTool, activeBrushPreset, shapeConfig, laserConfig }: Pick<ReturnType<typeof useInkStore.getState>,
  'activeTool' | 'activeBrushPreset' | 'shapeConfig' | 'laserConfig'>, activeShapeChannel: ShapeColorChannel): BrushPreset {
  if (activeTool === 'shape') {
    const color = activeShapeChannel === 'fill' ? (shapeConfig.fillColor ?? shapeConfig.color) : shapeConfig.color;
    return { ...activeBrushPreset, kind: 'gel', color, size: shapeConfig.strokeWidth, opacity: shapeConfig.opacity, smoothing: 0 };
  }
  if (activeTool === 'laser') return { ...activeBrushPreset, kind: 'gel', color: laserConfig.color, size: laserConfig.size, opacity: 1, smoothing: 0 };
  return activeBrushPreset;
}

function patchActiveTool(patch: WheelBrushPatch, preferredChannel: ShapeColorChannel) {
  const state = useInkStore.getState();
  if (state.activeTool === 'shape') {
    const colorChannel = resolveShapeColorChannel(state.shapeConfig, preferredChannel);
    state.setShapeConfig({
      ...(patch.size !== undefined && { strokeWidth: patch.size }),
      ...(patch.opacity !== undefined && { opacity: patch.opacity }),
      ...(patch.color !== undefined && (colorChannel === 'fill' ? { fillColor: patch.color } : { color: patch.color })),
    });
    return;
  }
  if (state.activeTool === 'laser') {
    state.setLaserConfig({
      ...(patch.size !== undefined && { size: patch.size }),
      ...(patch.color !== undefined && { color: patch.color }),
    });
    return;
  }
  if (state.clipMode || state.activeTool !== state.activeBrushPreset.kind) return;
  if (patch.size !== undefined) state.setActiveSize(patch.size);
  if (state.activeTool === 'eraser') return;
  if (patch.opacity !== undefined) state.setActiveOpacity(patch.opacity);
  if (patch.smoothing !== undefined) state.setActiveSmoothing(patch.smoothing);
  if (patch.color !== undefined) state.setActiveColor(patch.color);
}

const keepOpenSelector = '[data-ink-pen-ui], [data-ink-eyedropper]';

/**
 * Closes pen UI on any pointerdown outside it — in the capture phase, so it runs before the canvas sees the
 * event — and on Escape. It never calls preventDefault / stopPropagation on the pointer event: that exact
 * pointerdown must reach `.ink-canvas` so the first stroke after dismissing draws ink.
 */
export function useOutsideDismiss(open: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const onOutsidePointerDown = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest(keepOpenSelector)) return;
      latest.current();
    };
    // Document capture runs after window-capture handlers (color wheel / eyedropper Escape) that stop propagation.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      if (e.target instanceof Element && e.target.closest('[data-ink-eyedropper], [data-inline-numeric-edit]')) return;
      if (document.querySelector('[data-ink-eyedropper]')) return;
      e.preventDefault();
      e.stopPropagation();
      latest.current();
    };
    window.addEventListener('pointerdown', onOutsidePointerDown, { capture: true });
    document.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', onOutsidePointerDown, { capture: true });
      document.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [open]);
}

/** Shared state + dual-channel styling actions for both the radial pen wheel and the capsule pen dock. */
export function usePenBoxController() {
  const { activeSelection, selectionBrushDraft, setSelectionBrushDraft } = useCanvasInteraction();
  const preset = useInkStore((s) => s.activeBrushPreset);
  const activeTool = useInkStore((s) => s.activeTool);
  const clipMode = useInkStore((s) => s.clipMode);
  const shapeConfig = useInkStore((s) => s.shapeConfig);
  const laserConfig = useInkStore((s) => s.laserConfig);
  const [shapeColorChannel, setShapeColorChannel] = useState<ShapeColorChannel>('stroke');
  const preferredShapeChannel = useRef(shapeColorChannel);
  preferredShapeChannel.current = shapeColorChannel;
  const activeShapeChannel = resolveShapeColorChannel(shapeConfig, shapeColorChannel);
  const [popover, setPopover] = useState<PenBoxPopover | null>(null);
  const [colorOpen, setColorOpen] = useState(false);
  const draft = useRef<Partial<BrushPreset>>({});
  const wheelBatch = useRef<{
    selection: ActiveCanvasSelection;
    selectionKey: string;
    patch: WheelBrushPatch;
    timer: number;
  } | null>(null);

  const selection = activeSelection && activeSelection.strokeIds.length > 0 ? activeSelection : null;
  const isEditingSelection = Boolean(selection);
  const hasHandwritingSelection = Boolean(selection?.strokes.some((stroke) => !stroke.shape));
  const hasShapeSelection = Boolean(selection?.strokes.some((stroke) => Boolean(stroke.shape)));
  const selectionKey = selection ? `${selection.targetId}|${selection.strokeIds.join(',')}` : '';
  const livePatch: SelectionBrushDraft['patch'] | null = selection && selectionBrushDraft?.targetId === selection.targetId
    ? selectionBrushDraft.patch : null;

  const display = useMemo<DisplayedBrush>(() => {
    const displayed = toolBrush({ activeTool, activeBrushPreset: preset, shapeConfig, laserConfig }, activeShapeChannel);
    return (selection && describeSelectionBrush(selection.strokes, livePatch)) || {
      ...displayed, mixedColor: false, mixedSize: false, mixedOpacity: false, mixedSmoothing: false, mixedKind: false,
    };
  }, [selection, livePatch, preset, activeTool, shapeConfig, laserConfig, activeShapeChannel]);
  const brushControls = !clipMode && activeTool === preset.kind && activeTool !== 'eraser';
  const colorAvailable = isEditingSelection || brushControls || (!clipMode && (activeTool === 'shape' || activeTool === 'laser'));
  const attributeAvailable = {
    size: colorAvailable || (!clipMode && activeTool === 'eraser'),
    opacity: isEditingSelection || brushControls || (!clipMode && activeTool === 'shape'),
    smoothing: isEditingSelection ? hasHandwritingSelection : brushControls,
  };

  const ref = useRef({ selection, selectionKey, setSelectionBrushDraft });
  ref.current = { selection, selectionKey, setSelectionBrushDraft };

  const previewPatch = useCallback((patch: Partial<BrushPreset>, clear?: keyof BrushPreset) => {
    const { selection: current, setSelectionBrushDraft: setDraft } = ref.current;
    if (!current) return;
    const next = { ...draft.current, ...patch };
    if (clear) delete next[clear];
    draft.current = next;
    setDraft(Object.keys(next).length ? { targetId: current.targetId, patch: next } : null);
  }, []);

  const pushDraft = useCallback(<K extends keyof BrushPreset>(key: K, value: BrushPreset[K] | null) => {
    if (value === null || value === undefined) previewPatch({}, key);
    else previewPatch({ [key]: value });
  }, [previewPatch]);

  const commitPatch = useCallback((patch: Partial<BrushPreset>, current = ref.current.selection) => {
    if (!current) return;
    draft.current = {};
    ref.current.setSelectionBrushDraft(null);
    useInkStore.getState().updateSelectedStrokesBrush(current.targetId, current.strokeIds, patch);
  }, []);

  const flushWheelPatch = useCallback(function flush() {
    endSelectionWheelEdit(flush);
    const batch = wheelBatch.current;
    if (!batch) return;
    wheelBatch.current = null;
    window.clearTimeout(batch.timer);
    commitPatch(batch.patch, batch.selection);
  }, [commitPatch]);

  // An in-flight edit still belongs to the original selection when focus changes.
  useLayoutEffect(() => {
    if (Object.keys(draft.current).length) ref.current.setSelectionBrushDraft(null);
    draft.current = {};
    return flushWheelPatch;
  }, [selectionKey, flushWheelPatch]);

  useEffect(() => {
    if (!selectionKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if (key === 'escape' || ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y'))) flushWheelPatch();
    };
    window.addEventListener('pointerdown', flushWheelPatch, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', flushWheelPatch, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [selectionKey, flushWheelPatch]);

  const readWheelBrush = useCallback(() => {
    const current = ref.current.selection;
    if (current) flushSelectionWheelEdit(flushWheelPatch);
    const state = useInkStore.getState();
    if (!current) return toolBrush(state, resolveShapeColorChannel(state.shapeConfig, preferredShapeChannel.current));
    const strokes = state.strokesByTarget[current.targetId];
    const first = strokes?.find((stroke) => stroke.id === current.strokeIds[0]) ?? current.strokes[0];
    const brush = selectionStrokeBrush(first, draft.current);
    if (!first.shape) return brush;
    const pen = current.strokes.find((stroke) => !stroke.shape);
    if (!pen) return brush;
    const livePen = strokes?.find((stroke) => stroke.id === pen.id) ?? pen;
    return { ...brush, smoothing: draft.current.smoothing ?? livePen.brush.smoothing };
  }, [flushWheelPatch]);

  const queueWheelPatch = useCallback((patch: WheelBrushPatch) => {
    const { selection: current, selectionKey: key } = ref.current;
    if (!current) {
      patchActiveTool(patch, preferredShapeChannel.current);
      return;
    }
    if (wheelBatch.current && wheelBatch.current.selectionKey !== key) flushWheelPatch();
    const previous = wheelBatch.current;
    const hasChange = Object.keys(patch).length > 0;
    if (!previous && !hasChange) return;
    beginSelectionWheelEdit(flushWheelPatch);
    if (previous) window.clearTimeout(previous.timer);
    wheelBatch.current = {
      selection: current, selectionKey: key,
      patch: { ...previous?.patch, ...patch },
      timer: window.setTimeout(flushWheelPatch, 350),
    };
    if (hasChange) previewPatch(patch);
  }, [flushWheelPatch, previewPatch]);

  const commitSelection = useCallback((patch: Partial<BrushPreset>) => {
    flushSelectionWheelEdit();
    commitPatch(patch);
  }, [commitPatch]);

  const closeAllPopovers = useCallback(() => {
    flushWheelPatch();
    setPopover(null);
    setColorOpen(false);
    if (Object.keys(draft.current).length) {
      draft.current = {};
      ref.current.setSelectionBrushDraft(null);
    }
  }, [flushWheelPatch]);

  /** Channel A: stamps a full pen preset on the selection (one undo entry). Returns true when it did. */
  const applySlotPreset = useCallback((slot: BrushPreset): boolean => {
    if (!ref.current.selection || slot.kind === 'eraser') return false;
    commitSelection(presetPatch(slot));
    return true;
  }, [commitSelection]);

  // Channel B: single-attribute edits. `preview*` drafts live on the selection, `apply*` commits one undo entry.
  const applyKind = useCallback((kind: PenKind) => commitSelection({ kind }), [commitSelection]);

  const applyColor = useCallback((hex: string) => {
    if (ref.current.selection) commitSelection({ color: hex });
    else patchActiveTool({ color: hex }, preferredShapeChannel.current);
  }, [commitSelection]);
  const previewColor = useCallback((hex: string | null) => pushDraft('color', hex), [pushDraft]);

  const applySize = useCallback((size: number) => {
    if (ref.current.selection) commitSelection({ size });
    else patchActiveTool({ size }, preferredShapeChannel.current);
  }, [commitSelection]);
  const previewSize = useCallback((size: number | null) => pushDraft('size', size), [pushDraft]);

  const applyOpacity = useCallback((opacity: number) => {
    if (ref.current.selection) commitSelection({ opacity });
    else patchActiveTool({ opacity }, preferredShapeChannel.current);
  }, [commitSelection]);
  const previewOpacity = useCallback((opacity: number | null) => pushDraft('opacity', opacity), [pushDraft]);

  const applySmoothing = useCallback((smoothing: number) => {
    if (ref.current.selection) commitSelection({ smoothing });
    else patchActiveTool({ smoothing }, preferredShapeChannel.current);
  }, [commitSelection]);
  const previewSmoothing = useCallback((smoothing: number | null) => pushDraft('smoothing', smoothing), [pushDraft]);

  const apply = useMemo(() => ({ size: applySize, opacity: applyOpacity, smoothing: applySmoothing }),
    [applySize, applyOpacity, applySmoothing]);
  const preview = useMemo(() => ({ size: previewSize, opacity: previewOpacity, smoothing: previewSmoothing }),
    [previewSize, previewOpacity, previewSmoothing]);

  /**
   * Live value while scrubbing an attribute: drafts on the selection, or edits the active brush directly
   * (brush edits are preferences, not undo entries, so live writes are fine).
   */
  const scrub = useCallback((attribute: ScrubAttribute, value: number) => {
    if (ref.current.selection) preview[attribute](value);
    else apply[attribute](value);
  }, [apply, preview]);

  /** Ends a scrub or applies a direct discrete value (preset, stepper, numeric input). */
  const commitScrub = useCallback((attribute: ScrubAttribute, value: number | null) => {
    if (!ref.current.selection) {
      if (value !== null) apply[attribute](value);
      return;
    }
    if (value === null) preview[attribute](null);
    else apply[attribute](value);
  }, [apply, preview]);

  const togglePopover = useCallback((next: PenBoxPopover) => {
    setColorOpen(false);
    setPopover((current) => (current === next ? null : next));
  }, []);

  const openColor = useCallback((open = true) => {
    setColorOpen(open);
  }, []);

  useOutsideDismiss(Boolean(popover) || colorOpen, closeAllPopovers);

  return {
    selection, isEditingSelection, hasHandwritingSelection, hasShapeSelection,
    selectionCount: selection?.strokeIds.length ?? 0, display, colorAvailable, attributeAvailable,
    shapeColorChannel: activeShapeChannel, setShapeColorChannel,
    popover, setPopover, togglePopover, colorOpen, openColor, closeAllPopovers,
    applySlotPreset, applyKind, applyColor, previewColor, applySize, previewSize, applyOpacity, previewOpacity,
    applySmoothing, previewSmoothing, scrub, commitScrub, readWheelBrush, queueWheelPatch, flushWheelPatch,
  };
}

export type PenBoxController = ReturnType<typeof usePenBoxController>;
