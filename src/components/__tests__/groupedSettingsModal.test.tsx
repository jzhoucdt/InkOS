// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import * as accountSessionGuard from '../../db/accountSessionGuard';
import { runtimeAdapter } from '../../runtime/adapter';
import * as offlineDetachAudit from '../../services/offlineDetachAudit';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../CloudStorageManager', () => ({ CloudStorageManager: () => <div data-testid="cloud-storage-manager">云端存储管理</div> }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => <div data-testid="external-drive-section">外接云盘</div> }));
vi.mock('../McpTokensSection', () => ({ McpTokensSection: () => <div data-testid="mcp-tokens-section">MCP 令牌</div> }));

describe('grouped SettingsModal section registry and inline confirmations', () => {
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(runtimeAdapter, 'platform');

  function setPlatform(platform: 'web' | 'tauri') {
    Object.defineProperty(runtimeAdapter, 'platform', { configurable: true, value: platform });
  }

  beforeEach(async () => {
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings } });
    setPlatform('web');
  });

  afterEach(async () => {
    cleanup();
    if (originalPlatformDescriptor) {
      Object.defineProperty(runtimeAdapter, 'platform', originalPlatformDescriptor);
    } else {
      delete (runtimeAdapter as { platform?: string }).platform;
    }
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('groups navigation into Account, Preferences, Device, and About and hides Desktop Behavior on web', () => {
    const { container } = render(<SettingsModal onClose={vi.fn()} />);

    const groupLabels = Array.from(container.querySelectorAll('.settings-rail-group-label'))
      .map((el) => el.textContent?.trim());
    expect(groupLabels).toEqual(['账号与同步', '偏好设置', '设备与性能', '关于']);

    // Web hides Desktop Behavior (tray toggle)
    expect(screen.queryByRole('tab', { name: '桌面行为' })).toBeNull();
    expect(screen.getByRole('tab', { name: '同步与账号' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '存储与备份' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '集成与外接云盘' })).toBeTruthy();

    // Verify separated contents in Storage & Backups and Integrations
    fireEvent.click(screen.getByRole('tab', { name: '存储与备份' }));
    expect(screen.getByTestId('cloud-storage-manager')).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: '启动时打开' })).toBeTruthy();

    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        syncMode: 'cloud',
        syncEnabled: true,
        serverUrl: 'https://cloud.example.com',
        authToken: 'token-123',
      },
    });
    fireEvent.click(screen.getByRole('tab', { name: '集成与外接云盘' }));
    expect(screen.getByTestId('external-drive-section')).toBeTruthy();
    expect(screen.getByTestId('mcp-tokens-section')).toBeTruthy();
  });

  it('shows Desktop Behavior with tray toggle when runtimeAdapter.platform is tauri', () => {
    setPlatform('tauri');
    render(<SettingsModal onClose={vi.fn()} />);

    const desktopTab = screen.getByRole('tab', { name: '桌面行为' });
    expect(desktopTab).toBeTruthy();
    fireEvent.click(desktopTab);
    expect(screen.getByText('关闭窗口时最小化到系统托盘')).toBeTruthy();
  });

  it.each([
    ['appearance', '外观'],
    ['input', '触控笔与输入'],
    ['performance', '性能与缓存'],
    ['cloud', '同步与账号'],
    ['sync', '同步与账号'],
    ['ocr', 'OCR 与 Math Notes'],
    ['about', '关于与许可证'],
  ] as const)('maps legacy initialTab alias "%s" to "%s"', (alias, expectedLabel) => {
    render(<SettingsModal initialTab={alias} onClose={vi.fn()} />);
    const selectedTab = screen.getByRole('tab', { name: expectedLabel });
    expect(selectedTab.getAttribute('aria-selected')).toBe('true');
  });

  it('completes routine disconnect inline without chaining OfflineDetachWizardModal', async () => {
    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        syncEnabled: true,
        syncMode: 'self-hosted',
        serverUrl: 'https://sync.example.test',
        authToken: 'saved-token',
      },
    });
    const detachSpy = vi.spyOn(offlineDetachAudit, 'executeSafeOfflineDetach').mockResolvedValue({
      localCompleteCount: 0,
      cloudOnlyCount: 0,
      missingBlobCount: 0,
      estimatedMissingBytes: 0,
      pendingUploadCount: 0,
      sharedWithMeCount: 0,
      localCompleteWorkspaceIds: [],
      remoteStubWorkspaceIds: [],
      missingBlobWorkspaceIds: [],
      missingBlobs: [],
      remoteSharedWorkspaceIds: [],
    });
    const modalEventSpy = vi.fn();
    window.addEventListener('inkos:request-offline-detach', modalEventSpy);

    render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '断开同步，退回仅本机模式' }));

    expect(modalEventSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: '确认断开同步' })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '确认退回仅本机离线' }));
    });

    await waitFor(() => expect(detachSpy).toHaveBeenCalledWith({ mode: 'keep-local-only', wipeLocalDevice: false }));
    expect(screen.queryByRole('region', { name: '确认断开同步' })).toBeNull();
    window.removeEventListener('inkos:request-offline-detach', modalEventSpy);
  });

  it('completes routine sign-out inline without chaining LogoutConfirmModals', async () => {
    useInkStore.setState({
      workspaceSettings: {
        ...defaultWorkspaceSettings,
        syncEnabled: true,
        syncMode: 'self-hosted',
        serverUrl: 'https://sync.example.test',
        authToken: 'saved-token',
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({})));
    const signOutSpy = vi.spyOn(accountSessionGuard, 'signOutAccount').mockResolvedValue(undefined);
    const modalEventSpy = vi.fn();
    window.addEventListener('inkos:request-account-logout', modalEventSpy);

    render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '退出登录' }));

    expect(modalEventSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: '确认退出登录' })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保留本机缓存并退出' }));
    });

    await waitFor(() => expect(signOutSpy).toHaveBeenCalledWith('keep-locked'));
    expect(screen.queryByRole('region', { name: '确认退出登录' })).toBeNull();
    window.removeEventListener('inkos:request-account-logout', modalEventSpy);
  });
});
