// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../CloudStorageManager', () => ({ CloudStorageManager: () => null }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => null }));

beforeEach(async () => {
  await inkDb.open();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings } });
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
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
  expect(screen.getByLabelText('官方云端地址')).toBeTruthy();
  expect(useInkStore.getState().workspaceSettings.syncEnabled).toBe(false);
  fireEvent.click(selfHosted);
  expect(screen.getByLabelText('服务器地址')).toBeTruthy();
  expect(screen.getByLabelText('个人访问令牌 (PAT，可选)')).toBeTruthy();
  fireEvent.click(local);
  expect(useInkStore.getState().workspaceSettings.syncEnabled).toBe(false);
  await act(async () => {});
  expect(fetcher).not.toHaveBeenCalled();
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

it('opens Sync & Connections when the requested initial tab changes in an existing modal', () => {
  const onClose = vi.fn();
  const { rerender } = render(<SettingsModal initialTab="appearance" onClose={onClose} />);
  expect(screen.queryByRole('radiogroup', { name: '云同步与服务器' })).toBeNull();
  rerender(<SettingsModal initialTab="sync" onClose={onClose} />);
  expect(screen.getByRole('radiogroup', { name: '云同步与服务器' })).toBeTruthy();
});
