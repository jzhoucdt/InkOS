import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerWorkspacePreview, STROKE_FADE_MS, strokeFadeOpacity, WorkspacePullPreview, WorkspaceSyncStateMachine,
} from '../workspaceSyncUiState';

afterEach(() => { vi.useRealTimers(); });

describe('incremental workspace preview', () => {
  it('keeps pulls editable, excludes local strokes, and fades remote additions for 400 ms', async () => {
    vi.useFakeTimers();
    const ids = new Set(['old', 'removed']);
    const machine = new WorkspaceSyncStateMachine(() => new Set(ids));
    const phases: string[] = [];
    machine.subscribe(() => phases.push(machine.getState().phase));
    const up = machine.beginStroke();
    const secondUp = machine.beginStroke();
    const pulling = machine.begin();
    up();
    await Promise.resolve();
    expect(phases).toEqual([]);
    secondUp();
    ids.add('just-finished');
    await pulling;
    expect(machine.getState()).toMatchObject({ phase: 'CATCHING_UP', previousIds: new Set(ids) });
    ids.delete('removed');
    ids.add('incoming');
    ids.add('local-during-pull');
    machine.recordLocalStroke('local-during-pull');
    machine.finish();
    expect(machine.getState()).toMatchObject({ phase: 'FADE_IN_NEW', newStrokeIds: new Set(['incoming']) });
    expect(STROKE_FADE_MS).toBe(400);
    expect(strokeFadeOpacity(100, 100)).toBe(0);
    expect(strokeFadeOpacity(100, 300)).toBeCloseTo(.875);
    expect(strokeFadeOpacity(100, 510)).toBe(1);
    vi.advanceTimersByTime(399);
    expect(machine.getState().phase).toBe('FADE_IN_NEW');
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(['CATCHING_UP', 'CATCHING_UP', 'FADE_IN_NEW', 'EDITING']);
  });

  it('keeps overlapping page and stream pulls scoped to the mounted workspace', async () => {
    const machine = new WorkspaceSyncStateMachine(() => new Set(['unchanged']));
    const unregister = registerWorkspacePreview(machine, new Set(['root', 'child']));
    const first = new WorkspacePullPreview();
    const second = new WorkspacePullPreview();
    try {
      await first.begin(new Set(['other']));
      expect(machine.getState().phase).toBe('EDITING');
      await first.begin(new Set(['child']));
      await first.begin(new Set(['root']));
      await second.begin(new Set(['root']));
      first.finish();
      expect(machine.getState().phase).toBe('CATCHING_UP');
      second.finish();
      expect(machine.getState().phase).toBe('EDITING');
    } finally {
      unregister();
    }
  });

  it('aborts an outstanding pen wait without a late preview', async () => {
    const machine = new WorkspaceSyncStateMachine(() => new Set());
    const controller = new AbortController();
    const up = machine.beginStroke();
    const waiting = machine.begin(controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    up();
    expect(machine.getState().phase).toBe('EDITING');
  });
});
