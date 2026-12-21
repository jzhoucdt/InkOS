import { listWorkspaceSnapshots, previewWorkspaceSnapshot } from '../timeMachine';
import type { WorkspaceSnapshotEntry } from '../../types/ink';
import type { InkGetState, InkSetState, InkStoreRuntime } from './types';

export function createTimeMachineSlice(set: InkSetState, get: InkGetState, runtime: InkStoreRuntime) {
  return {
    timeMachineOpen: false,
    timeMachinePreview: null,
    workspaceSnapshots: [] as WorkspaceSnapshotEntry[],

    setTimeMachineOpen: (timeMachineOpen: boolean) => {
      if (!timeMachineOpen) runtime.previewRequest++;
      set({ timeMachineOpen, ...(!timeMachineOpen && { timeMachinePreview: null }) });
    },
    enterTimeMachinePreview: async (entry: WorkspaceSnapshotEntry) => {
      const request = ++runtime.previewRequest;
      const activeTabId = get().activeTabId;
      const snapshot = await previewWorkspaceSnapshot(entry);
      if (request === runtime.previewRequest && activeTabId === get().activeTabId) {
        set({ timeMachinePreview: { workspaceId: snapshot.workspaceId, snapshot, showDiff: false } });
      }
    },
    toggleTimeMachineDiff: () => {
      const preview = get().timeMachinePreview;
      if (preview) set({ timeMachinePreview: { ...preview, showDiff: !preview.showDiff } });
    },
    exitTimeMachinePreview: () => {
      runtime.previewRequest++;
      set({ timeMachinePreview: null });
    },
    refreshWorkspaceSnapshots: async (workspaceId: string) => {
      const snapshots = await listWorkspaceSnapshots(workspaceId);
      set({ workspaceSnapshots: snapshots });
      return snapshots;
    },
  };
}
