import { createContext, useContext } from 'react';
import { createStore, useStore } from 'zustand';
import type { SyncProgressState } from './syncProgress';

interface SyncDisplay {
  status?: string;
  progress?: SyncProgressState;
  diagnostic?: string[];
  pending: number;
}

export const SyncDisplayContext = createContext(createStore<SyncDisplay>(() => ({ pending: 0 })));

export function createSyncDisplay() {
  const store = createStore<SyncDisplay>(() => ({ status: '尚未同步', pending: 0 }));
  return {
    store,
    setSyncStatus: (status: string) => store.setState({ status }),
    setSyncProgress: (progress?: SyncProgressState) => store.setState({ progress }),
    setSyncDiagnostic: (diagnostic: string[]) => store.setState({ diagnostic }),
    setPendingCount(pending: number) {
      if (pending !== store.getState().pending) store.setState({ pending });
    },
    tick(elapsedSeconds: number) {
      const { progress, status } = store.getState();
      if (!status?.startsWith('正在同步')) return;
      store.setState({
        status: `${status.replace(/ · 已耗时 \d+ 秒$/, '')} · 已耗时 ${elapsedSeconds} 秒`,
        progress: progress && { ...progress, elapsedSeconds },
      });
    },
  };
}

export function useSyncDisplay() {
  const { status, progress, diagnostic, pending } = useStore(useContext(SyncDisplayContext));
  const waiting = pending > 0 && (!progress || ['done', 'pending', 'idle'].includes(progress.stage));
  return { status: waiting ? `${pending} 条更改待上传` : status, progress: waiting ? undefined : progress, diagnostic };
}
