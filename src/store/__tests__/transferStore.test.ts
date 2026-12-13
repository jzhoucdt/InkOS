import { afterEach, expect, it, vi } from 'vitest';
import { useTransferStore } from '../transferStore';

const store = useTransferStore.getState();
const upload = { name: 'Paper.pdf', direction: 'upload', channel: 'edge', loadedBytes: 0, totalBytes: 1024 } as const;

afterEach(() => {
  store.resetTransferStore();
  vi.restoreAllMocks();
});

it('reuses a failed transfer row by direction and source hash when restarting', () => {
  const id = store.startTransfer({ ...upload, id: 'first', sha256: 'paper' });
  store.failTransfer(id, 'Failed', vi.fn());

  expect(store.startTransfer({ ...upload, name: '  ', id: 'retry', sha256: 'paper' })).toBe(id);
  expect(Object.values(useTransferStore.getState().items)).toEqual([
    expect.objectContaining({ id, name: 'Paper.pdf', status: 'active' }),
  ]);
  expect(useTransferStore.getState().items[id].retry).toBeUndefined();
  const downloadId = store.startTransfer({ ...upload, name: '', direction: 'download', id: 'download', sha256: 'paper' });
  expect(useTransferStore.getState().items[downloadId].name).toBe('未命名文件');
  expect(Object.keys(useTransferStore.getState().items)).toEqual([id, downloadId]);
});

it('replaces a concurrent transfer row and ignores the older attempt’s final update', () => {
  const old = store.startTransfer({ ...upload, id: 'old', sha256: 'paper' });
  const next = store.startTransfer({ ...upload, id: 'next', sha256: 'paper' });
  store.failTransfer(old, 'Failed');
  store.removeTransfer(old);

  expect(Object.values(useTransferStore.getState().items)).toEqual([expect.objectContaining({ id: next, status: 'active' })]);
});

it('retains the 40 latest completed or failed transfers alongside all active and queued transfers', () => {
  vi.spyOn(Date, 'now').mockReturnValue(1);
  store.startTransfer({ ...upload, id: 'active' });
  store.startTransfer({ ...upload, id: 'queued', status: 'queued' });
  for (let index = 0; index < 43; index++) {
    const id = store.startTransfer({ ...upload, id: `transfer-${index}`, sha256: `paper-${index}` });
    if (index % 2) store.failTransfer(id, 'Failed');
    else store.completeTransfer(id);
  }

  expect(Object.keys(useTransferStore.getState().items)).toEqual([
    'active', 'queued', ...Array.from({ length: 40 }, (_, index) => `transfer-${index + 3}`),
  ]);
});
