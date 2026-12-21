import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { selectCanRedo, selectCanUndo, useInkStore } from '../store/useInkStore';
import { canEditWorkspaceContent } from '../store/collabStore';
import { resolveFocusedContext } from '../store/focusedContext';
import type { BBox, BrushPreset, CanvasTargetId, InkSelection, Stroke, WorkspaceSettings } from '../types/ink';
import type { Camera, Point } from './geometry';
import { PalmRejectionController } from './palmRejection';

export const boardTarget = 'board:default';
export interface CanvasCommands {
  center(): Point;
  camera(): Camera;
  fit(): void;
  zoomBy?(factor: number): void;
  readOnly?: boolean;
  copy(): boolean;
  cut?(): boolean;
  paste(data: DataTransfer | null): void;
  duplicate(): void;
  remove(): void;
  clear(): boolean;
  note(): void;
  mathNote(): void;
  selection(): InkSelection;
}

/** Live stroke selection on the active canvas, for floating pen UI. */
export interface ActiveCanvasSelection {
  targetId: CanvasTargetId;
  strokeIds: string[];
  strokes: Stroke[];
}

/** Uncommitted brush edits previewed on a target's selected strokes. */
export interface SelectionBrushDraft {
  targetId: CanvasTargetId;
  patch: Partial<BrushPreset>;
}

function sameSelection(current: ActiveCanvasSelection, targetId: CanvasTargetId, strokes: readonly Stroke[]): boolean {
  return current.targetId === targetId && current.strokes.length === strokes.length &&
    current.strokes.every((stroke, index) => stroke.id === strokes[index].id && stroke.brush === strokes[index].brush);
}

export function isEditing(target: EventTarget | null): boolean {
  return target instanceof Element && ((target instanceof HTMLElement && target.isContentEditable)
    || Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')));
}

export function isShortcutBlocked(event: KeyboardEvent): boolean {
  return event.defaultPrevented || event.isComposing || isEditing(event.target)
    || Boolean(document.querySelector('dialog[open], [aria-modal="true"]'));
}

export function allowsSingleKeyShortcuts(settings?: Pick<WorkspaceSettings, 'singleKeyShortcutsEnabled'>): boolean {
  return settings?.singleKeyShortcutsEnabled !== false;
}

function useInteraction(onOpenPdf: (file: File) => void) {
  const [signals] = useState(() => createTargetSignals({ activeTarget: boardTarget, selectionBrushDraft: null }));
  const { activeTarget, searchFocus, selectionBrushDraft } = useSyncExternalStore(signals.subscribe, signals.read);
  const getActiveTarget = useCallback(() => signals.read().activeTarget, [signals]);
  const setActiveTarget = useCallback((targetId: CanvasTargetId) => signals.update({ activeTarget: targetId }), [signals]);
  const writingRef = useRef(false);
  const [writingListeners] = useState(() => new Set<() => void>());
  const subscribeWriting = useCallback((listener: () => void) => {
    writingListeners.add(listener);
    return () => { writingListeners.delete(listener); };
  }, [writingListeners]);
  const setWriting = useCallback((active: boolean) => {
    if (writingRef.current === active) return;
    writingRef.current = active;
    writingListeners.forEach((listener) => listener());
  }, [writingListeners]);
  const isWriting = useCallback(() => writingRef.current, []);
  const [status, setStatus] = useState('');
  const focusNonce = useRef(0);
  const revealSearchResult = useCallback((targetId: CanvasTargetId, bbox?: BBox) => {
    signals.update({ searchFocus: { targetId, bbox, nonce: ++focusNonce.current } });
  }, [signals]);
  const clearSearchFocus = useCallback((nonce: number) => {
    if (signals.read().searchFocus?.nonce === nonce) signals.update({ searchFocus: undefined });
  }, [signals]);
  const [activeSelection, setActiveSelection] = useState<ActiveCanvasSelection | null>(null);
  const reportSelection = useCallback((targetId: CanvasTargetId, strokes: Stroke[]) => {
    // A target with nothing selected cannot preview a brush draft any more.
    if (!strokes.length && signals.read().selectionBrushDraft?.targetId === targetId) signals.update({ selectionBrushDraft: null });
    setActiveSelection((current) => {
      if (!strokes.length) return current?.targetId === targetId ? null : current;
      if (current && sameSelection(current, targetId, strokes)) return current;
      return { targetId, strokeIds: strokes.map((stroke) => stroke.id), strokes };
    });
  }, [signals]);
  const setSelectionBrushDraft = useCallback((draft: SelectionBrushDraft | null) => signals.update({ selectionBrushDraft: draft }), [signals]);
  const commands = useRef(new Map<CanvasTargetId, CanvasCommands>());
  const lazyTargets = useRef(new Map<CanvasTargetId, () => void>());
  const statusTimer = useRef(0);
  const spaceHeld = useRef(false);
  const register = useCallback((target: CanvasTargetId, entry: CanvasCommands) => {
    commands.current.set(target, entry);
    return () => { if (commands.current.get(target) === entry) commands.current.delete(target); };
  }, []);
  const registerLazyTarget = useCallback((target: CanvasTargetId, activate: () => void) => {
    lazyTargets.current.set(target, activate);
    return () => { if (lazyTargets.current.get(target) === activate) lazyTargets.current.delete(target); };
  }, []);
  const getCanvasCenter = useCallback((target: CanvasTargetId) => commands.current.get(target)?.center(), []);
  const getCanvasCamera = useCallback((target: CanvasTargetId) => commands.current.get(target)?.camera(), []);
  const fitCanvas = useCallback((target: CanvasTargetId) => commands.current.get(target)?.fit(), []);
  const zoomCanvas = useCallback((target: CanvasTargetId, factor: number) => commands.current.get(target)?.zoomBy?.(factor), []);
  const getSelection = useCallback((target: CanvasTargetId) => commands.current.get(target)?.selection(), []);
  const notify = useCallback((message: string) => {
    setStatus(message);
    clearTimeout(statusTimer.current);
    statusTimer.current = window.setTimeout(() => setStatus(''), 2800);
  }, []);

  useEffect(() => {
    const current = (activate = false) => {
      const state = useInkStore.getState();
      const activeTarget = getActiveTarget();
      // Popouts and mounted panes track the actual surface independently of the stored Dock focus.
      let target: CanvasTargetId | null = activeTarget;
      if (!commands.current.has(activeTarget) && !lazyTargets.current.has(activeTarget)) {
        const rootDoc = state.documents.find(({ id }) => id === state.activeTabId);
        const pages = state.activePdfDocId ? { [state.activePdfDocId]: state.pdfCurrentPage } : {};
        target = resolveFocusedContext(rootDoc, state.documents, pages)?.targetId ?? null;
      }
      if (target && activate && !commands.current.has(target)) lazyTargets.current.get(target)?.();
      return { state, target, commands: target ? commands.current.get(target) : undefined };
    };
    const blocked = (target: EventTarget | null) => isEditing(target) || Boolean(document.querySelector('dialog[open], [aria-modal="true"]'));
    const keydown = (e: KeyboardEvent) => {
      if (isShortcutBlocked(e)) return;
      const key = e.key.toLowerCase();
      const modifier = e.ctrlKey || e.metaKey;
      const isBackslash = e.code === 'Backslash' || e.key === '|' || e.key === '\\';
      const allowSingleKey = !modifier && !e.altKey && allowsSingleKeyShortcuts(useInkStore.getState().workspaceSettings);
      const { state, target, commands: available } = current(allowSingleKey && (key === 't' || key === '='));
      if (modifier && e.shiftKey && !e.altKey && isBackslash && state.activeTabId && !e.repeat) {
        e.preventDefault();
        state.toggleZenMode();
      } else if (key === 'escape') {
        if (state.zenMode) state.setZenMode(false);
        else if (state.clipMode) state.setClipMode(false);
        else if (available?.clear()) e.preventDefault();
      } else if (e.code === 'Space' && available && !(e.target instanceof HTMLElement && e.target.closest('button, a'))) {
        e.preventDefault();
        spaceHeld.current = true;
      } else if (modifier && (key === 'z' || key === 'y') && !available?.readOnly && canEditWorkspaceContent()) {
        const historyTarget = target && (available || lazyTargets.current.has(target)) ? target : undefined;
        const redo = key === 'y' || e.shiftKey;
        if ((redo ? selectCanRedo : selectCanUndo)(state, historyTarget)) {
          e.preventDefault();
          if (redo) state.redo(historyTarget);
          else state.undo(historyTarget);
        }
      } else if (modifier && key === 'c' && !window.getSelection()?.toString() && available?.copy()) {
        e.preventDefault();
      } else if (modifier && key === 'x' && !e.shiftKey && !e.altKey && !e.repeat && !e.defaultPrevented &&
        !available?.readOnly && canEditWorkspaceContent() && !window.getSelection()?.toString() &&
        ![...e.composedPath(), document.activeElement].some((node) => isEditing(node) ||
          (node instanceof Element && node.closest('.block-workspace, .web-pane-workspace, iframe'))) && available?.cut?.()) {
        e.preventDefault();
      } else if (modifier && key === 'd' && available && !available.readOnly) {
        e.preventDefault();
        available.duplicate();
      } else if (!modifier && key === 'delete' && available && !available.readOnly) {
        e.preventDefault();
        available.remove();
      } else if (!modifier && !e.altKey && key === 't' && allowsSingleKeyShortcuts(state.workspaceSettings) && available && !available.readOnly && !e.repeat) {
        e.preventDefault();
        available.note();
      } else if (!modifier && !e.altKey && key === '=' && allowsSingleKeyShortcuts(state.workspaceSettings) && available && !available.readOnly && state.workspaceSettings.mathAutoEval && !e.repeat) {
        e.preventDefault();
        available.mathNote();
      }
    };
    const releaseSpace = (e: KeyboardEvent) => { if (e.code === 'Space') spaceHeld.current = false; };
    const blur = () => { spaceHeld.current = false; };
    const paste = (e: ClipboardEvent) => {
      if (blocked(e.target)) return;
      const available = current(true).commands;
      if (available && !available.readOnly) {
        e.preventDefault();
        available.paste(e.clipboardData);
      }
    };
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', releaseSpace);
    window.addEventListener('blur', blur);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', releaseSpace);
      window.removeEventListener('blur', blur);
      window.removeEventListener('paste', paste);
    };
  }, [getActiveTarget]);
  return useMemo(() => ({ activeTarget, setActiveTarget, subscribeWriting, isWriting, setWriting, status, notify, spaceHeld,
    register, getCanvasCenter, getCanvasCamera, fitCanvas, zoomCanvas, getSelection, onOpenPdf, searchFocus, revealSearchResult, clearSearchFocus,
    activeSelection, reportSelection, selectionBrushDraft, setSelectionBrushDraft, getActiveTarget, registerLazyTarget, signals }),
  [activeSelection, reportSelection, selectionBrushDraft, setSelectionBrushDraft, activeTarget, subscribeWriting, isWriting, setWriting, status, notify, register, getCanvasCenter, getCanvasCamera, fitCanvas, zoomCanvas, getSelection, onOpenPdf, searchFocus, revealSearchResult, clearSearchFocus, getActiveTarget, registerLazyTarget, setActiveTarget, signals]);
}

const CanvasInteraction = createContext<ReturnType<typeof useInteraction> | null>(null);
type CanvasSurfaceCommands = Pick<ReturnType<typeof useInteraction>, 'setActiveTarget' | 'getActiveTarget' | 'isWriting' | 'subscribeWriting' |
  'registerLazyTarget' | 'getCanvasCenter' | 'getCanvasCamera' | 'fitCanvas' | 'zoomCanvas' | 'revealSearchResult' | 'notify'>;
const CanvasSurfaceInteraction = createContext<CanvasSurfaceCommands | null>(null);

interface CanvasTargetSignals {
  activeTarget: CanvasTargetId;
  searchFocus?: { targetId: CanvasTargetId; bbox?: BBox; nonce: number };
  selectionBrushDraft: SelectionBrushDraft | null;
}

function createTargetSignals(initial: CanvasTargetSignals) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(patch: Partial<CanvasTargetSignals>) {
      const next = { ...current, ...patch };
      if (current.activeTarget === next.activeTarget && current.searchFocus === next.searchFocus
        && current.selectionBrushDraft === next.selectionBrushDraft) return;
      current = next;
      listeners.forEach((listener) => listener());
    },
  };
}

type CanvasTargetCommands = Pick<ReturnType<typeof useInteraction>,
  'register' | 'setActiveTarget' | 'setWriting' | 'spaceHeld' | 'onOpenPdf' | 'notify' | 'clearSearchFocus' | 'reportSelection'>;

const CanvasTargetInteraction = createContext<(CanvasTargetCommands & {
  signals: ReturnType<typeof createTargetSignals>;
  palm: PalmRejectionController;
}) | null>(null);

export function CanvasInteractionProvider({ children, onOpenPdf }: { children: ReactNode; onOpenPdf: (file: File) => void }) {
  const interaction = useInteraction(onOpenPdf);
  const [palm] = useState(() => new PalmRejectionController());
  useEffect(() => {
    // Capture before selection tools consume the event, including releases outside a pane.
    const observe = (event: PointerEvent) => palm.observe(event);
    const reset = () => palm.reset();
    const types = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const;
    for (const type of types) window.addEventListener(type, observe, true);
    window.addEventListener('blur', reset);
    return () => {
      for (const type of types) window.removeEventListener(type, observe, true);
      window.removeEventListener('blur', reset);
    };
  }, [palm]);
  const { setActiveTarget, getActiveTarget, isWriting, subscribeWriting, registerLazyTarget, getCanvasCenter, getCanvasCamera, fitCanvas, zoomCanvas, revealSearchResult, notify,
    signals, register, setWriting, spaceHeld, clearSearchFocus, reportSelection } = interaction;
  const commands = useMemo(() => ({ setActiveTarget, getActiveTarget, isWriting, subscribeWriting, registerLazyTarget, getCanvasCenter, getCanvasCamera, fitCanvas, zoomCanvas, revealSearchResult, notify }),
    [setActiveTarget, getActiveTarget, isWriting, subscribeWriting, registerLazyTarget, getCanvasCenter, getCanvasCamera, fitCanvas, zoomCanvas, revealSearchResult, notify]);
  const targetCommands = useMemo(() => ({ signals, palm, register, setActiveTarget, setWriting, spaceHeld, onOpenPdf, notify, clearSearchFocus, reportSelection }),
    [signals, palm, register, setActiveTarget, setWriting, spaceHeld, onOpenPdf, notify, clearSearchFocus, reportSelection]);
  return <CanvasInteraction.Provider value={interaction}>
    <CanvasSurfaceInteraction.Provider value={commands}>
      <CanvasTargetInteraction.Provider value={targetCommands}>{children}</CanvasTargetInteraction.Provider>
    </CanvasSurfaceInteraction.Provider>
  </CanvasInteraction.Provider>;
}

export function useCanvasInteraction() {
  const context = useContext(CanvasInteraction);
  if (!context) throw new Error('CanvasInteractionProvider is missing');
  return context;
}

export function useCanvasSurfaceCommands() {
  const context = useContext(CanvasSurfaceInteraction);
  if (!context) throw new Error('CanvasInteractionProvider is missing');
  return context;
}

export function useOptionalWritingSource(): Pick<CanvasSurfaceCommands, 'isWriting' | 'subscribeWriting'> | null {
  return useContext(CanvasSurfaceInteraction);
}

export function useWritingState() {
  const { subscribeWriting, isWriting } = useCanvasSurfaceCommands();
  return useSyncExternalStore(subscribeWriting, isWriting);
}

/** A canvas subscribes only to the interaction state for its own target. */
export function useCanvasTargetInteraction(targetId: CanvasTargetId) {
  const context = useContext(CanvasTargetInteraction);
  if (!context) throw new Error('CanvasInteractionProvider is missing');
  const { signals, ...commands } = context;
  const active = useSyncExternalStore(signals.subscribe, () => signals.read().activeTarget === targetId);
  const searchFocus = useSyncExternalStore(signals.subscribe, () => {
    const focus = signals.read().searchFocus;
    return focus?.targetId === targetId ? focus : undefined;
  });
  const selectionBrushDraft = useSyncExternalStore(signals.subscribe, () => {
    const draft = signals.read().selectionBrushDraft;
    return draft?.targetId === targetId ? draft : null;
  });
  return { ...commands, active, searchFocus, selectionBrushDraft };
}
