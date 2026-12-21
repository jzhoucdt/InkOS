import { createContext } from 'react';

export const STROKE_FADE_MS = 400;

export type WorkspaceSyncUiState =
  | { phase: 'EDITING' }
  | { phase: 'CATCHING_UP'; previousIds: ReadonlySet<string> }
  | { phase: 'FADE_IN_NEW'; newStrokeIds: ReadonlySet<string>; startedAt: number };

export function strokeFadeOpacity(startedAt: number, now: number): number {
  const progress = Math.max(0, Math.min(1, (now - startedAt) / STROKE_FADE_MS));
  return 1 - (1 - progress) ** 3;
}

const editing = { phase: 'EDITING' } as const;

export class WorkspaceSyncStateMachine {
  private state: WorkspaceSyncUiState = editing;
  private listeners = new Set<() => void>();
  private pens = new Set<symbol>();
  private waiting = new Set<() => void>();
  private pulls = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly strokeIds: () => Set<string>) {}

  getState = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private transition(state: WorkspaceSyncUiState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  beginStroke() {
    const pen = Symbol();
    this.pens.add(pen);
    return () => {
      this.pens.delete(pen);
      if (!this.pens.size) for (const resume of this.waiting) resume();
    };
  }

  async begin(signal?: AbortSignal) {
    while (this.pens.size) {
      signal?.throwIfAborted();
      await new Promise<void>((resolve) => {
        const resume = () => {
          this.waiting.delete(resume);
          signal?.removeEventListener('abort', resume);
          resolve();
        };
        this.waiting.add(resume);
        signal?.addEventListener('abort', resume, { once: true });
      });
    }
    signal?.throwIfAborted();
    if (++this.pulls === 1) {
      clearTimeout(this.timer);
      this.transition({ phase: 'CATCHING_UP', previousIds: this.strokeIds() });
    }
  }

  recordLocalStroke(id: string) {
    if (this.state.phase === 'CATCHING_UP') {
      const previousIds = new Set(this.state.previousIds);
      previousIds.add(id);
      this.transition({ phase: 'CATCHING_UP', previousIds });
    } else if (this.state.phase === 'FADE_IN_NEW' && this.state.newStrokeIds.has(id)) {
      const newStrokeIds = new Set(this.state.newStrokeIds);
      newStrokeIds.delete(id);
      if (newStrokeIds.size) this.transition({ ...this.state, newStrokeIds });
      else {
        clearTimeout(this.timer);
        this.transition(editing);
      }
    }
  }

  finish() {
    if (this.state.phase !== 'CATCHING_UP' || --this.pulls > 0) return;
    const newStrokeIds = this.strokeIds();
    for (const id of this.state.previousIds) newStrokeIds.delete(id);
    if (!newStrokeIds.size) {
      this.transition(editing);
      return;
    }
    this.transition({ phase: 'FADE_IN_NEW', newStrokeIds, startedAt: performance.now() });
    this.timer = setTimeout(() => this.transition(editing), STROKE_FADE_MS);
  }
}

export const WorkspaceSyncContext = createContext<{
  machine: WorkspaceSyncStateMachine;
  state: WorkspaceSyncUiState;
} | null>(null);

// Only a mounted workspace participates. Background shelf pulls must stay silent.
const previews = new Map<WorkspaceSyncStateMachine, ReadonlySet<string>>();

export function registerWorkspacePreview(machine: WorkspaceSyncStateMachine, documentIds: ReadonlySet<string>) {
  previews.set(machine, documentIds);
  return () => { previews.delete(machine); };
}

/** One lease across all pages, including the final store refresh. */
export class WorkspacePullPreview {
  private active = new Set<WorkspaceSyncStateMachine>();
  hasCommittedChanges = false;

  needsPreview(documentId: string) {
    for (const [machine, ids] of previews) {
      if (!this.active.has(machine) && ids.has(documentId)) return true;
    }
    return false;
  }

  async begin(documentIds: ReadonlySet<string>, signal?: AbortSignal) {
    for (const [machine, ids] of previews) {
      if (this.active.has(machine) || ![...ids].some((id) => documentIds.has(id))) continue;
      await machine.begin(signal);
      this.active.add(machine);
    }
  }

  finish() {
    for (const machine of this.active) machine.finish();
    this.active.clear();
    this.hasCommittedChanges = false;
  }
}
