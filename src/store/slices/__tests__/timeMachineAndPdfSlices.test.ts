import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { createPdfSlice } from '../pdfSlice';
import { createTimeMachineSlice } from '../timeMachineSlice';
import type { InkStore } from '../types';
import { createTestRuntime } from './testHelpers';

function makeStore() {
  const runtime = createTestRuntime();
  return create<InkStore>()((set, get) => ({
    documents: [],
    activeTabId: null,
    ...createTimeMachineSlice(set, get, runtime),
    ...createPdfSlice(set, get, runtime),
  }) as unknown as InkStore);
}

describe('timeMachineSlice & pdfSlice', () => {
  it('opens, toggles diff, and exits timeMachinePreview', () => {
    const store = makeStore();
    expect(store.getState().timeMachinePreview).toBeNull();

    const snapshot = {
      id: 'snap-1',
      workspaceId: 'ws-1',
      kind: 'manual' as const,
      label: 'Checkpoint 1',
      createdAt: 1000,
      summary: { strokeCount: 0, noteCount: 0, docCount: 0 } as never,
      payload: {
        rootDoc: { id: 'ws-1', title: 'WS' } as never,
        childDocs: [],
        strokesByTarget: {},
        notesByTarget: {},
        clipsByTarget: {},
        docRefsByTarget: {},
        pageFramesByTarget: {},
        imagesByTarget: {},
        spatialLinks: [],
      },
    };

    store.setState({
      timeMachinePreview: {
        workspaceId: 'ws-1',
        snapshot,
        showDiff: false,
      },
    });
    expect(store.getState().timeMachinePreview?.showDiff).toBe(false);

    store.getState().toggleTimeMachineDiff();
    expect(store.getState().timeMachinePreview?.showDiff).toBe(true);

    store.getState().exitTimeMachinePreview();
    expect(store.getState().timeMachinePreview).toBeNull();
  });

  it('queues and clears PDF jump requests', () => {
    const store = makeStore();
    expect(store.getState().pdfJumpRequest).toBeNull();

    store.getState().requestPdfJump(3, { minX: 10, minY: 20, maxX: 100, maxY: 80 }, 'pdf-1');
    const req = store.getState().pdfJumpRequest;
    expect(req?.page).toBe(3);
    expect(req?.docId).toBe('pdf-1');
    expect(req?.bbox?.maxX).toBe(100);

    store.getState().clearPdfJumpRequest(req!.nonce);
    expect(store.getState().pdfJumpRequest).toBeNull();
  });
});
