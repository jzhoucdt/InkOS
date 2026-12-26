// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { suiteConfig } from '../../config/suiteConfig';
import { inkDb } from '../../db/inkDb';
import { generateSamplePdfBytes } from '../../engine/samplePdf';
import { installDesktopDiagnostics } from '../../runtime/desktopDiagnostics';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useTransferStore, type TransferItem } from '../../store/transferStore';
import { useInkStore } from '../../store/useInkStore';
import { LocalSafetySnapshotError } from '../../sync/localSafetySnapshot';
import { SyncHttpError } from '../../sync/syncClient';
import { CloudAuthModal } from '../CloudAuthModal';
import { CloudStorageManager } from '../CloudStorageManager';
import { SettingsModal } from '../SettingsModal';
import { TransferStatusPill } from '../TransferStatusPill';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => null }));

const forbiddenJargon = [
  'Tauri 侧车',
  'RapidOCR',
  'Pix2Text',
  'Apple Math Notes',
  '卡西欧',
  '压感 γ',
  'One-Euro',
  'IndexedDB',
  'PAT',
  'OIDC',
  '.inkos',
];

function makeTransfer(id: string, patch: Partial<TransferItem> = {}): TransferItem {
  return {
    id,
    name: `${id}.pdf`,
    direction: 'upload',
    channel: 'edge',
    status: 'error',
    loadedBytes: 1024,
    totalBytes: 4096,
    speedBps: 0,
    startedAt: 1,
    updatedAt: 2,
    ...patch,
  };
}

describe('plain-language settings, progressive disclosure, error mapping, and brand cleanup', () => {
  const originalCloud = suiteConfig.cloud;

  beforeEach(async () => {
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings } });
    useTransferStore.getState().resetTransferStore();
  });

  afterEach(async () => {
    cleanup();
    suiteConfig.cloud = originalCloud;
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses plain Chinese labels without jargon across input, performance, sync, and OCR primary rows', () => {
    for (const tab of ['input', 'performance', 'sync', 'ocr'] as const) {
      const { container, unmount } = render(<SettingsModal initialTab={tab} onClose={vi.fn()} />);
      const panelText = container.querySelector('.ink-settings-panel')?.textContent ?? '';
      for (const term of forbiddenJargon) {
        expect(panelText, `tab "${tab}" should not contain "${term}"`).not.toContain(term);
      }
      unmount();
    }
  });

  it('collapses advanced controls by default and preserves saved values when toggled', () => {
    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        ocrProvider: 'pix2text',
        ocrBackendUrl: 'https://ocr.example.test/api/ocr',
        syncMode: 'self-hosted',
        serverUrl: 'https://sync.example.test',
        authToken: 'saved-secret-token',
      },
      stylusSettings: {
        ...useInkStore.getState().stylusSettings,
        pressureGamma: 1.35,
      },
    });

    // OCR tab: custom web OCR URL hidden behind Advanced disclosure
    const ocrView = render(<SettingsModal initialTab="ocr" onClose={vi.fn()} />);
    expect(screen.queryByLabelText('自定义网页端识别服务地址')).toBeNull();
    const ocrToggle = screen.getByRole('button', { name: /高级设置.*自定义网页端识别服务地址/ });
    expect(ocrToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(ocrToggle);
    expect(ocrToggle.getAttribute('aria-expanded')).toBe('true');
    const ocrInput = screen.getByLabelText('自定义网页端识别服务地址') as HTMLInputElement;
    expect(ocrInput.value).toBe('https://ocr.example.test/api/ocr');
    fireEvent.click(ocrToggle);
    expect(screen.queryByLabelText('自定义网页端识别服务地址')).toBeNull();
    fireEvent.click(ocrToggle);
    expect((screen.getByLabelText('自定义网页端识别服务地址') as HTMLInputElement).value).toBe('https://ocr.example.test/api/ocr');
    ocrView.unmount();

    // Input tab: numeric pressure gamma slider hidden behind Advanced disclosure
    const inputView = render(<SettingsModal initialTab="input" onClose={vi.fn()} />);
    expect(screen.queryByText('压感灵敏度曲线')).toBeNull();
    const inputToggle = screen.getByRole('button', { name: /高级设置.*压感响应曲线微调/ });
    fireEvent.click(inputToggle);
    expect(screen.getByText('压感灵敏度曲线')).toBeTruthy();
    expect(screen.getByText('1.35')).toBeTruthy();
    inputView.unmount();

    // Performance tab: storage backend details hidden behind Advanced disclosure
    const perfView = render(<SettingsModal initialTab="performance" onClose={vi.fn()} />);
    expect(screen.queryByText(/画布显示缓存保存在运行内存中/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /高级设置.*缓存存储位置与重建说明/ }));
    expect(screen.getByText(/画布显示缓存保存在运行内存中/)).toBeTruthy();
    perfView.unmount();

    // Sync tab: self-hosted token hidden behind Advanced disclosure and preserves value
    const syncView = render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);
    expect(screen.queryByLabelText('个人访问令牌（可选）')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /高级设置.*使用访问令牌连接/ }));
    expect((screen.getByLabelText('个人访问令牌（可选）') as HTMLInputElement).value).toBe('saved-secret-token');
    syncView.unmount();
  });

  it('shows loading state and inline mapped error alert when TransferStatusPill recovery buttons reject', async () => {
    let rejectLocalOnly!: (reason?: unknown) => void;
    let rejectRetry!: (reason?: unknown) => void;
    const makeLocalOnly = vi.fn(() => new Promise<void>((_, reject) => { rejectLocalOnly = reject; }));
    const retry = vi.fn(() => new Promise<void>((_, reject) => { rejectRetry = reject; }));

    useTransferStore.setState({
      items: {
        quota: makeTransfer('quota', {
          terminal: true,
          errorCode: 'QUOTA_EXCEEDED',
          error: '同步请求失败 502 (Bad Gateway)',
          makeLocalOnly,
          retry,
        }),
      },
    });

    render(<TransferStatusPill />);
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-transfer-pill]')!);

    // Mapped initial error message should not leak 502
    expect(screen.getByText('服务器短暂维护中，笔记已安全留在本地，稍后将自动重试')).toBeTruthy();
    expect(document.body.textContent).not.toContain('502');

    // Click "改为仅本地" -> loading state -> rejects with IndexedDB checkpoint error -> inline alert
    fireEvent.click(screen.getByRole('button', { name: '改为仅本地' }));
    expect(screen.getByRole('button', { name: '处理中…' }).hasAttribute('disabled')).toBe(true);
    await act(async () => {
      rejectLocalOnly(new LocalSafetySnapshotError('storage_unavailable', 'IndexedDB is unavailable'));
    });
    const localAlert = await screen.findByRole('alert');
    expect(localAlert.textContent).toContain('无法写入本地安全备份');
    expect(localAlert.textContent).not.toMatch(/IndexedDB/i);

    // Click "重试" -> loading state -> rejects with SyncHttpError(503) -> inline alert
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByRole('button', { name: '重试中…' }).hasAttribute('disabled')).toBe(true);
    await act(async () => {
      rejectRetry(new SyncHttpError(503, 'Service Unavailable'));
    });
    const retryAlert = await screen.findByRole('alert');
    expect(retryAlert.textContent).toBe('云端服务暂时不可用，请稍后重试');
    expect(retryAlert.textContent).not.toContain('503');
  });

  it('shows inline mapped error alert and loading state when CloudAuthModal config retry rejects', async () => {
    suiteConfig.cloud = {
      enabled: true,
      authMode: 'phone-sms',
      phoneAuthBasePath: '/api/auth/phone',
      defaultServerUrl: 'https://cloud.example.test',
    };

    let rejectRetryConfig!: (reason?: unknown) => void;
    let phoneConfigCalls = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.endsWith('/api/auth/phone/config')) {
        phoneConfigCalls += 1;
        if (phoneConfigCalls === 1) {
          return new Response('<html>502 Bad Gateway</html>', { status: 502 });
        }
        return await new Promise<Response>((_, reject) => { rejectRetryConfig = reject; });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetcher);

    render(<CloudAuthModal onClose={vi.fn()} onSuccess={vi.fn()} serverUrl="https://cloud.example.test" />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('服务器短暂维护中，笔记已安全留在本地，稍后将自动重试');
    expect(alert.textContent).not.toContain('502');

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByRole('button', { name: '重试中…' }).hasAttribute('disabled')).toBe(true);
    await waitFor(() => {
      expect(typeof rejectRetryConfig).toBe('function');
    });

    await act(async () => {
      rejectRetryConfig(new SyncHttpError(503, 'Upstream down'));
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '重试' }).hasAttribute('disabled')).toBe(false);
    });
    expect(screen.getByRole('alert').textContent).toContain('服务器短暂维护中，笔记已安全留在本地，稍后将自动重试');
    expect(screen.getByRole('alert').textContent).not.toContain('503');
  });

  it('replaces legacy InkOS and DailyOS strings in sample PDF, diagnostics export, and cloud storage legend', async () => {
    const pdfText = new TextDecoder().decode(generateSamplePdfBytes(2));
    expect(pdfText).toContain('FOLVEN CANVAS RESEARCH NOTES');
    expect(pdfText).toContain('Folven Canvas sample paper');
    expect(pdfText).not.toMatch(/InkOS|INKOS/);

    // Verify CloudStorageManager legend uses 行板 instead of DailyOS while preserving dailyos_used_bytes payload
    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        syncEnabled: true,
        serverUrl: 'https://sync.example.test',
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      quota_bytes: 1000,
      unlimited: false,
      used_bytes: 500,
      inkos_used_bytes: 300,
      dailyos_used_bytes: 200,
      trash_bytes: 0,
      max_file_bytes: 500 * 1024 ** 2,
      workspaces: [],
    })));
    render(<CloudStorageManager />);
    await screen.findByText('云端空间');
    expect(document.body.textContent).toContain('行板');
    expect(document.body.textContent).not.toContain('DailyOS');

    // Verify desktopDiagnostics export filename uses Folven-Canvas-diagnostics-
    const downloads: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:diag');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    installDesktopDiagnostics();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F8', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toMatch(/^Folven-Canvas-diagnostics-.*\.json$/);
    expect(downloads[0]).not.toMatch(/InkOS/i);
  });
});
