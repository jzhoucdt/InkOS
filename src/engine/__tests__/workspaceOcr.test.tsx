// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider, useCanvasInteraction } from '../../canvas/canvasInteraction';
import { enterWritingFreeze, exitWritingFreeze, resetWritingFreezeForTest } from '../../runtime/writingFreeze';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { MarkdownNote, Stroke } from '../../types/ink';
import * as localOcr from '../localOcr';
import { evaluateMathNote } from '../mathNotes';
import { computePointsBBox } from '../spatialIndex';
import { useWorkspaceOcr, WorkspaceOcrSubscription } from '../workspaceOcr';
import { hashStrokeIds } from '../transcriptionFingerprint';

const board = newDocument('board', 'Workspace OCR', 'workspace-ocr');
const targetId = `board:${board.id}` as const;

function stroke(id: string, coordinates: [number, number][]): Stroke {
  const points = coordinates.map(([x, y], timestamp) => ({ x, y, timestamp, pressure: .5, tiltX: 0, tiltY: 0 }));
  return {
    id, targetId, layerId: 'main', points, bbox: computePointsBBox(points, .75),
    brush: { id: 'gel', name: 'Gel', kind: 'gel', size: 1.5, color: '#202124', opacity: 1, smoothing: 0 },
    cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
  };
}

describe('workspace OCR math notes', () => {
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(document.createElement('div'));
  });

  afterEach(async () => {
    await act(() => root.unmount());
    resetWritingFreezeForTest();
    vi.useRealTimers();
    await useInkStore.getState().flushPersistence();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function Workspace() {
    useWorkspaceOcr(targetId, false, true);
    return null;
  }

  function setupDirtyStroke() {
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: [stroke('pending', [[0, 0], [15, 24]])] },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    const recognize = vi.fn<localOcr.OcrProvider['recognize']>().mockResolvedValue({
      clusterId: 'ocr:pending', text: 'fresh', provider: 'web-backend',
    });
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });
    return recognize;
  }

  it('waits for both writing and cooldown, aborts stale recognition, and retries the dirty cluster', async () => {
    const recognize = setupDirtyStroke();
    let finish!: (value: localOcr.OcrTranscription) => void;
    recognize.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let setWriting!: (active: boolean) => void;
    function Controls() {
      setWriting = useCanvasInteraction().setWriting;
      return null;
    }
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={vi.fn()}>
      <Controls /><WorkspaceOcrSubscription targetId={targetId} ready />
    </CanvasInteractionProvider>));
    setWriting(true);
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(recognize).not.toHaveBeenCalled();
    enterWritingFreeze();
    setWriting(false);
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(recognize).not.toHaveBeenCalled();
    exitWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(499));
    expect(recognize).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(951));
    expect(recognize).toHaveBeenCalledTimes(1);
    enterWritingFreeze();
    expect(recognize.mock.calls[0][1]?.aborted).toBe(true);
    finish({ clusterId: 'ocr:pending', text: 'stale', provider: 'web-backend' });
    setWriting(true);
    exitWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(useInkStore.getState().strokesByTarget[targetId]?.[0].transcription).toBeUndefined();
    expect(recognize).toHaveBeenCalledTimes(1);
    setWriting(false);
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(useInkStore.getState().strokesByTarget[targetId]?.[0].transcription?.text).toBe('fresh');
  });

  it('respects explicit writing outside a provider and cancels deferred work on unmount', async () => {
    const recognize = setupDirtyStroke();
    await act(() => root.render(<WorkspaceOcrSubscription targetId={targetId} ready writing />));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(recognize).not.toHaveBeenCalled();
    enterWritingFreeze();
    await act(() => root.render(<WorkspaceOcrSubscription targetId={targetId} ready writing={false} />));
    await act(() => root.render(null));
    exitWritingFreeze();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(recognize).not.toHaveBeenCalled();
  });

  async function recognize(text: string, { trailingInk = false, previousNote }: {
    trailingInk?: boolean; previousNote?: MarkdownNote;
  } = {}): Promise<MarkdownNote[]> {
    const strokes = [stroke('body', [[0, 0], [15, 24]])];
    if (trailingInk) strokes.push(stroke('top', [[24, 8], [41, 8]]), stroke('bottom', [[24, 15], [41, 15]]));
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      notesByTarget: { [targetId]: previousNote ? [previousNote] : [] },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: true },
    }, true);
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({
      recognize: async ({ clusterId }) => ({ clusterId, text, provider: 'web-backend' }),
    });

    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));

    const state = useInkStore.getState();
    const ids = strokes.map(({ id }) => id).sort();
    const transcriptions = state.strokesByTarget[targetId]?.map(({ transcription }) => transcription) ?? [];
    expect(transcriptions).toEqual(strokes.map(() => expect.objectContaining({ text, source: 'local-ocr', strokeCount: ids.length,
      strokeHash: hashStrokeIds(ids) })));
    for (const transcription of transcriptions) {
      expect(transcription).not.toHaveProperty('strokeIds');
      expect(JSON.stringify(transcription).length).toBeLessThan(1024);
    }
    return state.notesByTarget[targetId] ?? [];
  }

  it.each(['2 + 3 =', '\\int_{0}^{5} x^{2} dx ＝', '$$2 + 3 =$$', '\\(2 + 3 =\\)'])('indexes %s without creating a duplicate card', async (text) => {
    expect(await recognize(text)).toEqual([]);
  });

  it('uses the handwritten equals even when OCR drops it', async () => {
    expect(await recognize('\\int_{0}^{5} x dx', { trailingInk: true })).toEqual([]);
  });

  it('does not replace a previously saved note during a trailing-equals transcription', async () => {
    const previousNote: MarkdownNote = { id: `math:${targetId}:ocr:body`, targetId, layerId: 'ai-notes',
      content: 'Earlier result', x: 0, y: 30, width: 240, height: 112, collapsed: false, createdAt: 0, updatedAt: 0 };
    expect(await recognize('2 + 3 =', { previousNote })).toEqual([previousNote]);
  });

  it('creates a plot card for a function', async () => {
    const notes = await recognize('y = sin(x)');
    expect(notes).toEqual([expect.objectContaining({ content: 'y = sin(x)', layerId: 'ai-notes', height: 170 })]);
    expect(evaluateMathNote(notes[0].content)?.plotPoints).toHaveLength(201);
  });

  it('skips automatic OCR for oversized clusters', async () => {
    const strokes = Array.from({ length: 121 }, (_, index) => stroke(`stroke-${index}`, [[0, 0], [15, 24]]));
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    const recognize = vi.fn(async ({ clusterId }: { clusterId: string }) => ({ clusterId, text: 'ignored', provider: 'web-backend' as const }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });
    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(recognize).not.toHaveBeenCalled();
    expect(useInkStore.getState().strokesByTarget[targetId]?.every(({ transcription }) => !transcription)).toBe(true);
  });

  it('short-circuits disabled OCR without traversing the stroke collection', async () => {
    const strokes = new Proxy([stroke('disabled', [[0, 0], [15, 24]])], {
      get(target, property, receiver) {
        if (property === 'map' || property === 'filter' || property === 'join' || property === 'some') {
          throw new Error(`disabled OCR traversed strokes with ${String(property)}`);
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'disabled' },
    }, true);

    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    expect(useInkStore.getState().strokesByTarget[targetId]).toBe(strokes);
  });

  it('processes only dirty clusters and keeps remaining same-generation tasks alive after writeback', async () => {
    const first = stroke('first', [[0, 0], [10, 10]]);
    const second = stroke('second', [[200, 0], [210, 10]]);
    const clean = { ...stroke('clean', [[400, 0], [410, 10]]), dirty: false,
      transcription: { clusterId: 'clean-cluster', text: 'already indexed', bbox: stroke('clean', [[400, 0], [410, 10]]).bbox,
        updatedAt: Date.now(), source: 'local-ocr' as const } };
    const strokes = [first, second, clean];
    const initial = useInkStore.getInitialState();
    useInkStore.setState({ ...initial, documents: [board], strokesByTarget: { [targetId]: strokes },
      workspaceSettings: { ...initial.workspaceSettings, ocrProvider: 'pix2text', mathAutoEval: false },
    }, true);
    const recognize = vi.fn(async ({ clusterId }: { clusterId: string }) => ({ clusterId, text: clusterId, provider: 'web-backend' as const }));
    vi.spyOn(localOcr, 'createLocalOcrProvider').mockReturnValue({ recognize });

    await act(() => root.render(<Workspace />));
    await act(() => vi.advanceTimersByTimeAsync(950));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(recognize).toHaveBeenCalledTimes(2);
    expect(recognize.mock.calls.map(([request]) => request.clusterId)).toEqual(['ocr:first', 'ocr:second']);
    expect(useInkStore.getState().strokesByTarget[targetId]?.filter(({ transcription }) => transcription?.text.startsWith('ocr:'))).toHaveLength(2);
  });

  it.each(['= 2+3', '= diff(x^2, x)'])('keeps creating a scalar card for %s', async (text) => {
    expect(await recognize(text)).toEqual([expect.objectContaining({ content: text, layerId: 'ai-notes', height: 112 })]);
  });

  it.each(['solve(2*x + 5 = 13, x)', 'diff(x^2, x)', 'integrate(x, x)'])('creates a card for the bare command %s', async (text) => {
    expect(await recognize(text)).toEqual([expect.objectContaining({ content: `= ${text}`, layerId: 'ai-notes', height: 112 })]);
  });
});
