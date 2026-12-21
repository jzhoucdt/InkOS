import { create } from 'zustand';

export type TransferDirection = 'upload' | 'download';
export type TransferChannel = 'edge' | 'range' | 'direct';
export type TransferStatus = 'queued' | 'active' | 'done' | 'error';
export type TransferErrorCode = 'FILE_TOO_LARGE' | 'QUOTA_EXCEEDED' | 'INVALID_BLOB';

export interface TransferItem {
  id: string;
  sha256?: string;
  documentId?: string;
  workspaceId?: string;
  resourceId?: string;
  name: string;
  direction: TransferDirection;
  channel: TransferChannel;
  loadedBytes: number;
  totalBytes: number;
  speedBps: number;
  status: TransferStatus;
  error?: string;
  errorCode?: TransferErrorCode;
  terminal?: boolean;
  makeLocalOnly?: () => void | Promise<void>;
  startedAt: number;
  updatedAt: number;
  backgroundCache?: boolean;
  retry?: () => void | Promise<void>;
}

type TransferItems = Record<string, TransferItem>;
type Progress = Pick<TransferItem, 'loadedBytes'> & Partial<Pick<TransferItem, 'totalBytes' | 'channel' | 'status'>>;
type TransferInput = Omit<TransferItem, 'startedAt' | 'updatedAt' | 'speedBps' | 'status'> & { status?: TransferStatus };

export interface PdfOpenError {
  documentId: string;
  sha256?: string;
  message: string;
}

interface TransferState {
  items: TransferItems;
  pdfOpenError: PdfOpenError | null;
  lastSyncedAt: number | null;
  justSyncedUntil: number | null;
  startTransfer(input: TransferInput): string;
  updateTransferProgress(id: string, patch: Progress): void;
  completeTransfer(id: string): void;
  failTransfer(id: string, error: string, retry?: TransferItem['retry'],
    details?: Pick<TransferItem, 'errorCode' | 'terminal' | 'makeLocalOnly'>): void;
  removeTransfer(id: string): void;
  clearFinishedTransfers(): void;
  markSynced(timestamp?: number): void;
  clearJustSynced(): void;
  resetTransferStore(): void;
}

const initialState = () => ({
  items: {}, pdfOpenError: null, lastSyncedAt: null, justSyncedUntil: null,
});

const finishedTransferLimit = 40;

export function transferDisplayName(name?: string): string {
  return name?.trim() || '未命名文件';
}

export const useTransferStore = create<TransferState>()((set) => {
  const samples = new Map<string, { time: number; loadedBytes: number }>();

  function saveItem(items: TransferItems, item: TransferItem): TransferItems {
    if (isPending(item)) {
      items[item.id] = item;
      return items;
    }
    samples.delete(item.id);
    // Reinsert the updated item so equally recent entries retain completion order.
    delete items[item.id];
    items[item.id] = item;
    const finished = Object.values(items).filter((entry) => !isPending(entry));
    if (finished.length > finishedTransferLimit) {
      finished.reverse().sort((a, b) => b.updatedAt - a.updatedAt);
      for (const entry of finished.slice(finishedTransferLimit)) delete items[entry.id];
    }
    return items;
  }

  function update(id: string, change: (item: TransferItem, now: number) => TransferItem) {
    set((state) => {
      const item = state.items[id];
      return item ? { items: saveItem({ ...state.items }, change(item, Date.now())) } : state;
    });
  }

  return {
    ...initialState(),
    startTransfer(input) {
      const now = Date.now();
      let id = input.id;
      set((state) => {
        const previous = input.sha256 ? Object.values(state.items).find((item) =>
          item.sha256 === input.sha256 && item.direction === input.direction && (input.direction === 'download' ||
            item.workspaceId === input.workspaceId && item.documentId === input.documentId && item.resourceId === input.resourceId)) : undefined;
        // A live attempt keeps its own ID so late callbacks cannot affect its replacement.
        if (previous && !isPending(previous)) id = previous.id;
        const items = { ...state.items };
        if (previous && previous.id !== id) {
          delete items[previous.id];
          samples.delete(previous.id);
        }
        const item = { ...input, id, name: transferDisplayName(input.name?.trim() || previous?.name),
          status: input.status ?? 'active', speedBps: 0, startedAt: now, updatedAt: now };
        samples.set(id, { time: now, loadedBytes: item.loadedBytes });
        return { items: saveItem(items, item) };
      });
      return id;
    },
    updateTransferProgress(id, patch) {
      update(id, (item, now) => {
        const sample = samples.get(id);
        let speedBps = item.speedBps;
        if (!sample || patch.loadedBytes < item.loadedBytes || (patch.channel && patch.channel !== item.channel)) {
          samples.set(id, { time: now, loadedBytes: patch.loadedBytes });
          speedBps = 0;
        } else if (now > sample.time) {
          const instantaneous = (patch.loadedBytes - sample.loadedBytes) * 1000 / (now - sample.time);
          speedBps = speedBps === 0 ? instantaneous : 0.25 * instantaneous + 0.75 * speedBps;
          samples.set(id, { time: now, loadedBytes: patch.loadedBytes });
        }
        return { ...item, ...patch, speedBps, updatedAt: now };
      });
    },
    completeTransfer(id) {
      samples.delete(id);
      update(id, (item, now) => ({ ...item, status: 'done', loadedBytes: Math.max(item.loadedBytes, item.totalBytes),
        speedBps: 0, error: undefined, retry: undefined, terminal: undefined, errorCode: undefined, makeLocalOnly: undefined, updatedAt: now }));
    },
    failTransfer(id, error, retry, details) {
      samples.delete(id);
      update(id, (item, now) => ({ ...item, status: 'error', speedBps: 0, error, retry, ...details, updatedAt: now }));
    },
    removeTransfer(id) {
      samples.delete(id);
      set((state) => {
        const items = { ...state.items };
        delete items[id];
        return { items };
      });
    },
    clearFinishedTransfers() {
      set((state) => {
        const items = Object.fromEntries(Object.entries(state.items).filter(([id, item]) => {
          if (isPending(item)) return true;
          samples.delete(id);
          return false;
        }));
        return { items };
      });
    },
    markSynced: (lastSyncedAt = Date.now()) => set({ lastSyncedAt, justSyncedUntil: lastSyncedAt + 2500 }),
    clearJustSynced: () => set({ justSyncedUntil: null }),
    resetTransferStore() {
      samples.clear();
      set(initialState());
    },
  };
});

function isPending(item: TransferItem): boolean {
  return item.status === 'queued' || item.status === 'active';
}

function isPendingUpload(item: TransferItem): boolean {
  return item.direction === 'upload' && isPending(item);
}

export function hasActiveUploads(items: TransferItems): boolean {
  return Object.values(items).some(isPendingUpload);
}

export function selectActiveUploadForWorkspace(items: TransferItems, workspaceId: string, relatedDocIds: string[]) {
  const uploads = Object.values(items).filter((item) => isPendingUpload(item) &&
    (item.workspaceId === workspaceId || (item.documentId !== undefined && relatedDocIds.includes(item.documentId))));
  if (!uploads.length) return null;
  let loadedBytes = 0;
  let totalBytes = 0;
  for (const item of uploads) {
    loadedBytes += item.loadedBytes;
    totalBytes += item.totalBytes;
  }
  const channel = (uploads.find((item) => item.status === 'active') ?? uploads[0]).channel;
  return { percent: totalBytes > 0 ? Math.min(100, loadedBytes / totalBytes * 100) : 0,
    loadedBytes, totalBytes, activeCount: uploads.length, channel };
}

export function formatTransferBytes(bytes: number): string {
  let size = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${Number(size.toFixed(unit === 0 ? 0 : 1))} ${units[unit]}`;
}

export function formatTransferSpeed(bps: number): string {
  return `${formatTransferBytes(bps)}/s`;
}
