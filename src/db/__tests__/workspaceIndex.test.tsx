// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { useInkStore } from '../../store/useInkStore';
import type { MarkdownNote, Stroke } from '../../types/ink';
import * as fts from '../ftsIndex';
import { useWorkspaceIndex } from '../workspaceIndex';

const targetId = 'board:freeze';
const note: MarkdownNote = {
  id: 'note', targetId, content: 'before', x: 0, y: 0, width: 10, height: 10,
  collapsed: false, createdAt: 1, updatedAt: 1,
};
const bbox = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
const stroke: Stroke = {
  id: 'stroke', targetId, layerId: 'ink', bbox, points: [], cluster_id: 'cluster', dirty: false,
  brush: { id: 'gel', name: 'Gel', kind: 'gel', color: '#000000', size: 1, opacity: 1, smoothing: 0 },
  transcription: { clusterId: 'cluster', text: 'recognized', source: 'local-ocr', bbox, updatedAt: 1 },
  createdAt: 1, updatedAt: 1,
};

describe('workspace index writing freeze', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(fts, 'replaceTargetFts').mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    resetWritingFreezeForTest();
    useInkStore.setState(useInkStore.getInitialState(), true);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('defers markdown and handwriting independently and restarts debounce on a newer edit', async () => {
    renderHook(() => useWorkspaceIndex(true));
    enterWritingFreeze();
    useInkStore.setState({ notesByTarget: { [targetId]: [note] }, strokesByTarget: { [targetId]: [stroke] } });
    await vi.advanceTimersByTimeAsync(2500);
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
    useInkStore.setState({ notesByTarget: { [targetId]: [{ ...note, content: 'after' }] } });
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(499);
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fts.replaceTargetFts).toHaveBeenCalledOnce();
    expect(fts.replaceTargetFts).toHaveBeenCalledWith(targetId, 'handwriting', [expect.objectContaining({ text: 'recognized' })]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fts.replaceTargetFts).toHaveBeenCalledTimes(2);
    expect(fts.replaceTargetFts).toHaveBeenLastCalledWith(targetId, 'markdown', [expect.objectContaining({ text: 'after' })]);
  });

  it('cancels already deferred and still debouncing updates on unmount', async () => {
    const view = renderHook(() => useWorkspaceIndex(true));
    enterWritingFreeze();
    useInkStore.setState({ notesByTarget: { [targetId]: [note] } });
    await vi.advanceTimersByTimeAsync(2500);
    useInkStore.setState({ strokesByTarget: { [targetId]: [stroke] } });
    view.unmount();
    exitWritingFreeze();
    await vi.advanceTimersByTimeAsync(3000);
    expect(fts.replaceTargetFts).not.toHaveBeenCalled();
  });
});
