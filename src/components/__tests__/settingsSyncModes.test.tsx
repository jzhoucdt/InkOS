// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { suiteConfig } from '../../config/suiteConfig';
import { inkDb } from '../../db/inkDb';
import { runtimeAdapter } from '../../runtime/adapter';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { createSyncOperation } from '../../sync/syncClient';
import { accountOwnerScope } from '../../sync/accountOwnerScope';
import { newDocument } from '../../store/library';
import { SettingsModal } from '../SettingsModal';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../CloudStorageManager', () => ({ CloudStorageManager: () => null }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => null }));

const originalCloud = suiteConfig.cloud;
const originalPlatform = runtimeAdapter.platform;

beforeEach(async () => {
  suiteConfig.cloud = undefined;
  vi.stubEnv('VITE_SYNC_SERVER_URL', '');
  vi.stubEnv('VITE_LOCK_SERVER_URL', 'false');
  await inkDb.open();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings } });
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  suiteConfig.cloud = originalCloud;
  Object.assign(runtimeAdapter, { platform: originalPlatform });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('offers local, official cloud and self-hosted modes equally with local selected and no requests', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  render(<SettingsModal initialTab="sync" onClose={vi.fn()} onCloudAuth={vi.fn()} />);
  const local = screen.getByRole('radio', { name: /仅本机离线/ });
  const cloud = screen.getByRole('radio', { name: /官方云同步/ });
  const selfHosted = screen.getByRole('radio', { name: /自托管服务器/ });
  expect(local.getAttribute('aria-checked')).toBe('true');
  expect(cloud.getAttribute('aria-checked')).toBe('false');
  expect(selfHosted.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(cloud);
  expect(screen.getByText('官方云端地址')).toBeTruthy();
  expect(screen.getByText(location.origin)).toBeTruthy();
  expect(useInkStore.getState().workspaceSettings.syncEnabled).toBe(false);
  fireEvent.click(selfHosted);
  const address = screen.getByLabelText<HTMLInputElement>('服务器地址');
  fireEvent.change(address, { target: { value: 'https://self.example.test' } });
  expect(address.value).toBe('https://self.example.test');
  expect(screen.getByLabelText('个人访问令牌 (PAT，可选)')).toBeTruthy();
  fireEvent.click(local);
  expect(useInkStore.getState().workspaceSettings.syncEnabled).toBe(false);
  await act(async () => {});
  expect(fetcher).not.toHaveBeenCalled();
});

it('keeps the saved cloud URL read-only and signs in without a server switch when no URL is configured', () => {
  vi.stubEnv('VITE_SYNC_SERVER_URL', undefined);
  const onCloudAuth = vi.fn();
  const serverUrl = 'https://ink.example.test';
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, syncMode: 'cloud', serverUrl,
    authToken: 'account-session', accountId: 'account-1' } });
  const { container } = render(<SettingsModal initialTab="sync" onClose={vi.fn()} onCloudAuth={onCloudAuth} />);
  expect(screen.getByText(serverUrl)).toBeTruthy();
  expect(container.querySelector('input[type="url"]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '登录织野账号 · Folven ID' }));
  expect(onCloudAuth).toHaveBeenCalledExactlyOnceWith(serverUrl);
  expect(screen.queryByText('切换同步服务器')).toBeNull();
  expect(useInkStore.getState().workspaceSettings.serverUrl).toBe(serverUrl);
});

it('blocks official login on an unconfigured Tauri build without clearing the saved address', () => {
  Object.assign(runtimeAdapter, { platform: 'tauri' });
  const onCloudAuth = vi.fn();
  const serverUrl = 'https://tauri.localhost';
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, syncMode: 'local', serverUrl } });
  render(<SettingsModal initialTab="sync" onClose={vi.fn()} onCloudAuth={onCloudAuth} />);
  fireEvent.click(screen.getByRole('radio', { name: /官方云同步/ }));
  expect(useInkStore.getState().workspaceSettings.serverUrl).toBe(serverUrl);
  expect(screen.getByText('尚未配置官方云端地址')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '登录织野账号 · Folven ID' }));
  expect(screen.getByRole('alert').textContent).toBe('尚未配置官方云端地址');
  expect(onCloudAuth).not.toHaveBeenCalled();
});

it('allows a locked self-hosted build to set its first server URL', () => {
  vi.stubEnv('VITE_LOCK_SERVER_URL', 'true');
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, syncMode: 'self-hosted', serverUrl: '' } });
  render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('服务器地址'), { target: { value: 'https://self.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: '保存连接设置' }));
  expect(useInkStore.getState().workspaceSettings.serverUrl).toBe('https://self.example.test');
  expect(screen.queryByLabelText('服务器地址')).toBeNull();
});

it('discards self-hosted edits and opens official login directly with the read-only suite URL', () => {
  const onCloudAuth = vi.fn();
  suiteConfig.cloud = { enabled: true, defaultServerUrl: ' https://official.example.test ', authMode: 'hybrid' };
  vi.stubEnv('VITE_SYNC_SERVER_URL', 'https://build.example.test');
  const { container } = render(<SettingsModal initialTab="sync" onClose={vi.fn()} onCloudAuth={onCloudAuth} />);
  fireEvent.click(screen.getByRole('radio', { name: /自托管服务器/ }));
  fireEvent.change(screen.getByLabelText('服务器地址'), { target: { value: 'https://draft.example.test' } });
  fireEvent.click(screen.getByRole('radio', { name: /官方云同步/ }));
  expect(screen.getByText('https://official.example.test')).toBeTruthy();
  expect(container.querySelector('input[type="url"]')).toBeNull();
  expect(screen.getByText('使用织野账号 · Folven ID 登录官方云端。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '保存连接设置' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '登录织野账号 · Folven ID' }));
  expect(onCloudAuth).toHaveBeenCalledWith('https://official.example.test');
  expect(useInkStore.getState().workspaceSettings.serverUrl).toBe('https://official.example.test');
});

it('confirms a switch to the fixed build URL without asking for a destination', async () => {
  vi.stubEnv('VITE_SYNC_SERVER_URL', ' https://build.example.test/ ');
  vi.stubEnv('VITE_LOCK_SERVER_URL', 'true');
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, syncMode: 'self-hosted',
    serverUrl: 'https://self.example.test', authToken: 'account-session', accountId: 'account-1' }, hydrated: true });
  const onCloudAuth = vi.fn();
  const { container } = render(<SettingsModal initialTab="sync" onClose={vi.fn()} onCloudAuth={onCloudAuth} />);
  fireEvent.click(screen.getByRole('radio', { name: /官方云同步/ }));
  expect(screen.getByText('https://build.example.test/')).toBeTruthy();
  expect(container.querySelector('input[type="url"]')).toBeNull();
  const confirm = screen.getByRole('button', { name: '已知晓，继续切换' });
  await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
  fireEvent.click(confirm);
  await waitFor(() => expect(onCloudAuth).toHaveBeenCalledWith('https://build.example.test'));
  expect(useInkStore.getState().workspaceSettings).toMatchObject({ syncMode: 'cloud', serverUrl: 'https://build.example.test', authToken: '' });
});

it('opens inline disconnect confirmation from the connected local choice and explicit disconnect action', async () => {
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, syncEnabled: true, serverUrl: 'https://sync.example.test', authToken: 'saved-token' } });
  const documents = useInkStore.getState().documents;
  const request = vi.fn();
  window.addEventListener('inkos:request-offline-detach', request);
  render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('radio', { name: /仅本机离线/ }));
  expect(request).not.toHaveBeenCalled();
  expect(screen.getByRole('region', { name: '确认断开同步' })).toBeTruthy();
  expect(useInkStore.getState().workspaceSettings).toMatchObject({ syncEnabled: true, serverUrl: 'https://sync.example.test', authToken: 'saved-token' });
  expect(useInkStore.getState().documents).toBe(documents);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('region', { name: '确认断开同步' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '断开同步，退回仅本机模式' }));
  expect(screen.getByRole('region', { name: '确认断开同步' })).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
  window.removeEventListener('inkos:request-offline-detach', request);
});

it('opens the cross-server switch dialog when switching modes or servers while signed in', async () => {
  const onCloudAuth = vi.fn();
  const onBackupExport = vi.fn();
  const session = { ...defaultWorkspaceSettings, syncMode: 'self-hosted' as const,
    serverUrl: 'https://self-a.example.test', authToken: 'account-session', accountId: 'account-1' };
  const owner = accountOwnerScope(session.serverUrl, session.accountId)!;
  const doc = { ...newDocument('board', 'Unsynced', 'u-doc'), syncState: 'synced' as const, ownerAccountId: owner };
  await inkDb.documents.put(doc);
  await inkDb.syncOps.bulkPut([
    { ...createSyncOperation('documents', doc.id, doc.id, doc, 1), ownerAccountId: owner },
    { ...createSyncOperation('notes', doc.id, 'n1', { id: 'n1', targetId: 'board:u-doc', content: 'hi' }, 2), ownerAccountId: owner },
  ]);
  useInkStore.setState({ workspaceSettings: session, hydrated: true });

  const { unmount } = render(<SettingsModal initialTab="sync" onClose={vi.fn()} onCloudAuth={onCloudAuth} onBackupExport={onBackupExport} />);
  fireEvent.click(screen.getByRole('radio', { name: /官方云同步/ }));
  await waitFor(() => expect(screen.getByText(/还有/)).toBeTruthy());
  expect(screen.getByText('2')).toBeTruthy();
  expect(screen.getByText(/两端账号数据互不相通/)).toBeTruthy();
  // Cancel leaves session completely untouched
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(useInkStore.getState().workspaceSettings).toMatchObject({
    syncMode: 'self-hosted', serverUrl: 'https://self-a.example.test', authToken: 'account-session', accountId: 'account-1',
  });
  expect(onCloudAuth).not.toHaveBeenCalled();

  // Backup & export closes modal without clearing session and invokes callback
  fireEvent.click(screen.getByRole('radio', { name: /官方云同步/ }));
  await waitFor(() => expect(screen.getByRole('button', { name: '前往备份与导出' })).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '前往备份与导出' }));
  expect(onBackupExport).toHaveBeenCalledOnce();
  expect(useInkStore.getState().workspaceSettings).toMatchObject({
    syncMode: 'self-hosted', serverUrl: 'https://self-a.example.test', authToken: 'account-session', accountId: 'account-1',
  });
  unmount();

  // Self-hosted A -> B confirm switch clears auth, switches target URL, and calls onCloudAuth
  const onClose = vi.fn();
  render(<SettingsModal initialTab="sync" onClose={onClose} onCloudAuth={onCloudAuth} />);
  fireEvent.change(screen.getByLabelText('服务器地址'), { target: { value: 'https://self-b.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: '登录 / 注册服务器账号' }));
  await waitFor(() => expect(screen.getByText(/两端账号数据互不相通/)).toBeTruthy());
  await waitFor(() => expect(screen.getByRole('button', { name: '已知晓，继续切换' }).hasAttribute('disabled')).toBe(false));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '已知晓，继续切换' })); });
  await waitFor(() => expect(onCloudAuth).toHaveBeenCalledWith('https://self-b.example.test'));
  expect(useInkStore.getState().workspaceSettings).toMatchObject({
    syncMode: 'self-hosted', serverUrl: 'https://self-b.example.test', authToken: '', syncEnabled: false,
  });
  expect(useInkStore.getState().workspaceSettings.accountId).toBeUndefined();
});

it('opens Sync & Connections when the requested initial tab changes in an existing modal', () => {
  const onClose = vi.fn();
  const { rerender } = render(<SettingsModal initialTab="appearance" onClose={onClose} />);
  expect(screen.queryByRole('radiogroup', { name: '云同步与服务器' })).toBeNull();
  rerender(<SettingsModal initialTab="sync" onClose={onClose} />);
  expect(screen.getByRole('radiogroup', { name: '云同步与服务器' })).toBeTruthy();
});
