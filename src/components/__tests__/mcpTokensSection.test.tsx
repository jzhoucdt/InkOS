// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';

const api = vi.hoisted(() => ({
  listMcpTokens: vi.fn(), createMcpToken: vi.fn(), revokeMcpToken: vi.fn(),
}));
vi.mock('../../sync/syncClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sync/syncClient')>()),
  createSyncClient: () => api,
}));
vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../CloudStorageManager', () => ({ CloudStorageManager: () => null }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => null }));

const token = { tokenHash: 'a'.repeat(64), scope: 'read', issuedAt: 1_700_000_000, expiresAt: null };

beforeEach(async () => {
  await inkDb.open();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings } });
  api.listMcpTokens.mockResolvedValue({ tokens: [token] });
  api.createMcpToken.mockResolvedValue({ ...token, token: 'ink_mcp_once_secret' });
  api.revokeMcpToken.mockResolvedValue({ revoked: true });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function showSettings(syncMode: 'local' | 'cloud' | 'self-hosted', syncEnabled: boolean, authToken = 'session') {
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings, syncMode, syncEnabled, serverUrl: 'https://ink.example.test', authToken } });
  return render(<SettingsModal initialTab="integrations" onClose={vi.fn()} />);
}

describe('MCP token manager', () => {
  it('stays hidden offline and without an authenticated synced connection', () => {
    showSettings('local', false);
    expect(screen.queryByText('MCP 访问令牌')).toBeNull();
    cleanup();
    showSettings('self-hosted', true, '');
    expect(screen.queryByText('MCP 访问令牌')).toBeNull();
    cleanup();
    showSettings('cloud', false);
    expect(screen.queryByText('MCP 访问令牌')).toBeNull();
  });

  it.each(['self-hosted', 'cloud'] as const)('supports signed-in %s token management', async (syncMode) => {
    showSettings(syncMode, true);
    expect(await screen.findByText('https://ink.example.test/mcp')).toBeTruthy();
    expect(await screen.findByText(/aaaaaaaaaaaa/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '创建 MCP 令牌' }));
    expect(await screen.findByText('ink_mcp_once_secret')).toBeTruthy();
    expect(api.createMcpToken).toHaveBeenCalledWith(expect.objectContaining({ scope: 'read', expiresAt: expect.any(Number) }));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(api.revokeMcpToken).toHaveBeenCalledWith(token.tokenHash));
    expect(api.listMcpTokens).toHaveBeenCalled();
  });
});
