// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditOfflineDetachReadiness, executeSafeOfflineDetach, type OfflineDetachAudit, type ExecuteOfflineDetachOptions } from '../../services/offlineDetachAudit';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { OfflineDetachWizardHost, OfflineDetachWizardModal, requestOfflineDetachWizard } from '../OfflineDetachWizardModal';

vi.mock('../../services/offlineDetachAudit', () => ({
  auditOfflineDetachReadiness: vi.fn(), executeSafeOfflineDetach: vi.fn(),
}));
vi.mock('../Dialog', () => ({ Dialog: ({ title, children }: { title: string; children: React.ReactNode }) =>
  <section role="dialog" aria-label={title}>{children}</section> }));

const ready: OfflineDetachAudit = { localCompleteCount: 4, cloudOnlyCount: 0, missingBlobCount: 0,
  estimatedMissingBytes: 0, pendingUploadCount: 0, sharedWithMeCount: 0,
  localCompleteWorkspaceIds: ['a', 'b', 'c', 'd'], remoteStubWorkspaceIds: [], missingBlobWorkspaceIds: [],
  missingBlobs: [], remoteSharedWorkspaceIds: [] };
const incomplete: OfflineDetachAudit = { ...ready, cloudOnlyCount: 2, missingBlobCount: 3,
  estimatedMissingBytes: 118 * 1024 * 1024, pendingUploadCount: 7, sharedWithMeCount: 2 };

beforeEach(() => {
  vi.mocked(auditOfflineDetachReadiness).mockResolvedValue(incomplete);
  vi.mocked(executeSafeOfflineDetach).mockResolvedValue(ready);
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, syncEnabled: true, syncMode: 'cloud', authToken: 'token' } });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

async function open() {
  const onClose = vi.fn();
  const onComplete = vi.fn();
  render(<OfflineDetachWizardModal onClose={onClose} onComplete={onComplete} />);
  await screen.findByText('4 个工作区');
  return { onClose, onComplete };
}

describe('safe return to offline pre-flight', () => {
  it('renders exact audit counts, recommended download choice and an unchecked public-device checkbox', async () => {
    await open();
    expect(screen.getByText('2 个工作区 · 3 个附件（118 MB）')).toBeTruthy();
    expect(screen.getByText(/7 项未同步的本地更改/)).toBeTruthy();
    expect(screen.getByText(/2 个共享协作工作区/)).toBeTruthy();
    expect(screen.getByText(/织野云服务/)).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /先全部下载到本机/ }).checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /直接断开/ }).checked).toBe(false);
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /同时清空/ }).checked).toBe(false);
  });

  it('offers one-step confirmation when every workspace is complete', async () => {
    vi.mocked(auditOfflineDetachReadiness).mockResolvedValue(ready);
    const { onClose, onComplete } = await open();
    expect(screen.getByText('全部已就绪')).toBeTruthy();
    expect(screen.getByText('所有工作区均已完整保存在本机')).toBeTruthy();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认退回仅本机离线' })); });
    expect(executeSafeOfflineDetach).toHaveBeenCalledWith(expect.objectContaining({ mode: 'download-all', wipeLocalDevice: false }));
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('downloads with live byte progress then completes', async () => {
    let finish!: () => void;
    let options!: ExecuteOfflineDetachOptions;
    vi.mocked(executeSafeOfflineDetach).mockImplementation((next) => { options = next; return new Promise((resolve) => { finish = () => resolve(ready); }); });
    const { onClose } = await open();
    fireEvent.click(screen.getByRole('button', { name: '全部下载并退回离线' }));
    await waitFor(() => expect(executeSafeOfflineDetach).toHaveBeenCalledOnce());
    act(() => options.onProgress?.({ completed: 1, total: 5, downloadedBytes: 42.5 * 1024 * 1024,
      totalBytes: 118 * 1024 * 1024, currentLabel: '研究笔记' }));
    expect(screen.getByText('正在下载 1 / 5 · 42.5 MB / 118 MB')).toBeTruthy();
    expect(screen.getByText('研究笔记')).toBeTruthy();
    expect(screen.getByRole<HTMLProgressElement>('progressbar').value).toBeCloseTo(42.5 / 118 * 100);
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
    await act(async () => { finish(); });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the modal and connection open on a partial failure and retries the exact error', async () => {
    vi.mocked(executeSafeOfflineDetach).mockRejectedValueOnce(new Error('附件下载失败，请检查网络后重试。'));
    const { onClose } = await open();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '全部下载并退回离线' })); });
    expect(screen.getByRole('alert').textContent).toBe('附件下载失败，请检查网络后重试。');
    expect(onClose).not.toHaveBeenCalled();
    expect(useInkStore.getState().workspaceSettings.syncEnabled).toBe(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })); });
    expect(executeSafeOfflineDetach).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('cancels an active download through AbortSignal without completing', async () => {
    let signal!: AbortSignal;
    vi.mocked(executeSafeOfflineDetach).mockImplementation((options) => new Promise((_, reject) => {
      signal = options.signal!;
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    const { onClose, onComplete } = await open();
    fireEvent.click(screen.getByRole('button', { name: '全部下载并退回离线' }));
    await waitFor(() => expect(executeSafeOfflineDetach).toHaveBeenCalledOnce());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消' })); });
    expect(signal.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
    expect(useInkStore.getState().workspaceSettings.syncEnabled).toBe(true);
  });

  it('submits immediate detach for the keep-local-only choice', async () => {
    await open();
    fireEvent.click(screen.getByRole('radio', { name: /直接断开/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认退回仅本机离线' })); });
    expect(executeSafeOfflineDetach).toHaveBeenCalledWith(expect.objectContaining({ mode: 'keep-local-only', wipeLocalDevice: false }));
  });

  it('changes the CTA and skips download when the public-device checkbox is checked', async () => {
    await open();
    fireEvent.click(screen.getByRole('checkbox', { name: /同时清空/ }));
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByText(/一并清除本机安全快照（inkDb\.kv）/)).toBeTruthy();
    expect(screen.getByText(/清空本机数据会一并移除这些更改/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '清空本机数据并退回离线' })); });
    expect(executeSafeOfflineDetach).toHaveBeenCalledWith(expect.objectContaining({ mode: 'keep-local-only', wipeLocalDevice: true }));
  });

  it('opens through the shared request event and closes without an operation', async () => {
    render(<OfflineDetachWizardHost />);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => requestOfflineDetachWizard());
    await screen.findByText('4 个工作区');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(executeSafeOfflineDetach).not.toHaveBeenCalled();
  });

  it('offers retry when the audit itself fails', async () => {
    vi.mocked(auditOfflineDetachReadiness).mockRejectedValueOnce(new Error('本机数据检查失败'));
    render(<OfflineDetachWizardModal onClose={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toBe('本机数据检查失败');
    fireEvent.click(screen.getByRole('button', { name: '重试检查' }));
    await screen.findByText('4 个工作区');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
