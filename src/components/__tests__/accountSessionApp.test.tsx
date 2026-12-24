// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { suiteConfig } from '../../config/suiteConfig';
import { finishAccountLogin, getAccountGuardState, restoreAccountSessionGuard } from '../../db/accountSessionGuard';
import { inkDb } from '../../db/inkDb';
import * as legacyStrokeCleanup from '../../db/legacyStrokeCleanup';
import { newDocument } from '../../store/library';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { accountOwnerScope } from '../../sync/accountOwnerScope';
import { createSyncClient } from '../../sync/syncClient';
import * as offlineDetachService from '../../services/offlineDetachAudit';
import type { InkDocument } from '../../types/ink';
import { requestAccountLogout } from '../LogoutConfirmModals';
import type { OfflineDetachAudit } from '../../services/offlineDetachAudit';

vi.mock('../StudyWorkspaceView', () => ({
  StudyWorkspaceView: ({ doc }: { doc: InkDocument }) => <div data-testid="private-canvas">{doc.title}</div>,
}));
vi.mock('../SharedWorkspaceView', () => ({
  SharedWorkspaceView: ({ token }: { token: string }) => <div data-testid="public-share">{token}</div>,
}));

const server = 'https://sync.example.test';
const session = { ...defaultWorkspaceSettings, serverUrl: server, accountId: 'owner', authToken: 'test-auth' };
const ownerScope = accountOwnerScope(server, session.accountId);
const dialogMethods = (['showModal', 'close'] as const).filter((method) => !(method in HTMLDialogElement.prototype));

describe('account startup and revocation boundary', () => {
  beforeEach(async () => {
    for (const method of dialogMethods) {
      Object.defineProperty(HTMLDialogElement.prototype, method, {
        configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal'; },
      });
    }
    localStorage.clear();
    finishAccountLogin();
    vi.spyOn(legacyStrokeCleanup, 'scheduleLegacyDiskSweep').mockImplementation(() => undefined);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
  });

  afterEach(async () => {
    cleanup();
    for (const method of dialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function seedPrivateWorkspace(authenticated: boolean) {
    const workspace = { ...newDocument('board', 'Private canvas', 'account-workspace'),
      syncState: 'synced' as const, ownerAccountId: authenticated ? ownerScope : undefined };
    const sourceSha256 = 'f'.repeat(64);
    await inkDb.documents.put({ ...workspace, sourceSha256 });
    await inkDb.blobs.put({ sha256: sourceSha256, blob: new Blob(['private source']) });
    await inkDb.kv.put({ key: 'workspace-session', value: { openTabIds: [workspace.id], activeTabId: workspace.id } });
    useInkStore.setState({ hydrated: true, workspaceSettings: authenticated ? session : defaultWorkspaceSettings });
  }

  it('starts on the local bookshelf without fetching or opening authentication even when cloud login is suggested', async () => {
    const previousCloud = suiteConfig.cloud;
    const fetcher = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    suiteConfig.cloud = { enabled: true, defaultServerUrl: 'https://cloud.example.test', authMode: 'password', requireLogin: true };
    useInkStore.setState({ hydrated: true, workspaceSettings: { ...defaultWorkspaceSettings } });
    try {
      render(<App pathname="/" />);
      await waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
      expect(document.querySelector('dialog.ink-cloud-auth-dialog[open]')).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
      expect(useInkStore.getState().workspaceSettings.serverUrl).toBe('');
    } finally {
      suiteConfig.cloud = previousCloud;
    }
  });

  it('unmounts the canvas on 401 while transient errors leave the workspace mounted', async () => {
    await seedPrivateWorkspace(true);
    const fetch = vi.fn(async () => Response.json({}, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    render(<App />);
    expect(await screen.findByTestId('private-canvas')).toBeTruthy();
    await act(async () => { await expect(createSyncClient(session).getMe()).rejects.toMatchObject({ status: 503 }); });
    expect(screen.getByTestId('private-canvas')).toBeTruthy();

    fetch.mockImplementation(async () => Response.json({}, { status: 401 }));
    await act(async () => { await expect(createSyncClient(session).getMe()).rejects.toMatchObject({ status: 401 }); });
    expect(screen.queryByTestId('private-canvas')).toBeNull();
    expect(screen.getByRole('button', { name: /重新登录/ })).toBeTruthy();
    await act(async () => { await restoreAccountSessionGuard(); });
    expect(await inkDb.documents.count()).toBe(0);
    expect(await inkDb.blobs.count()).toBe(0);
  });

  it('locks from a cross-tab storage event without prompting', async () => {
    await seedPrivateWorkspace(true);
    render(<App />);
    await screen.findByTestId('private-canvas');
    const event = { id: 'remote-tab', accountId: ownerScope, disposition: 'wipe', revoked: true };
    await act(async () => {
      localStorage.setItem('inkos:session-guard:event', JSON.stringify(event));
      window.dispatchEvent(new StorageEvent('storage', { key: 'inkos:session-guard:event', newValue: JSON.stringify(event) }));
    });
    expect(getAccountGuardState()).toBe('revoked');
    expect(screen.queryByTestId('private-canvas')).toBeNull();
    expect(screen.getByRole('button', { name: /重新登录/ })).toBeTruthy();
    await act(async () => { await restoreAccountSessionGuard(); });
    expect(await inkDb.blobs.count()).toBe(0);
  });

  it('handles a suspension from a direct authenticated API and ignores anonymous 401s', async () => {
    await seedPrivateWorkspace(true);
    const fetcher = vi.fn(async () => Response.json({}, { status: 401 }));
    vi.stubGlobal('fetch', fetcher);
    render(<App />);
    await screen.findByTestId('private-canvas');
    await act(async () => { await fetch(`${server}/api/share/demo`); });
    expect(screen.getByTestId('private-canvas')).toBeTruthy();

    fetcher.mockImplementation(async () => Response.json({ detail: { code: 'ACCOUNT_SUSPENDED' } }, { status: 403 }));
    await act(async () => { await fetch(`${server}/api/shares`, { headers: { Authorization: `Bearer ${session.authToken}` } }); });
    expect(screen.queryByTestId('private-canvas')).toBeNull();
    expect(screen.getByRole('button', { name: /重新登录/ })).toBeTruthy();
    await act(async () => { await restoreAccountSessionGuard(); });
    expect(await inkDb.blobs.count()).toBe(0);
  });

  it.each(['wipe', 'keep-local'] as const)('handles the safe offline %s choice in the workspace shell', async (disposition) => {
    await seedPrivateWorkspace(true);
    const executeDetach = vi.spyOn(offlineDetachService, 'executeSafeOfflineDetach');
    const completedAudit: OfflineDetachAudit = { localCompleteCount: 1, cloudOnlyCount: 0, missingBlobCount: 0,
      estimatedMissingBytes: 0, pendingUploadCount: 0, sharedWithMeCount: 0,
      localCompleteWorkspaceIds: ['account-workspace'], remoteStubWorkspaceIds: [], missingBlobWorkspaceIds: [],
      missingBlobs: [], remoteSharedWorkspaceIds: [] };
    vi.spyOn(offlineDetachService, 'auditOfflineDetachReadiness').mockResolvedValue(completedAudit);
    executeDetach.mockResolvedValue(completedAudit);
    render(<App />);
    await screen.findByTestId('private-canvas');
    await act(async () => { requestAccountLogout(); });
    expect(await screen.findByRole('dialog', { name: '退回仅本机离线' })).toBeTruthy();
    if (disposition === 'wipe') {
      const wipeCheckbox = screen.getByRole<HTMLInputElement>('checkbox', { name: /同时清空这台设备/ });
      await act(async () => { fireEvent.click(wipeCheckbox.closest('label')!); });
      expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /同时清空这台设备/ }).checked).toBe(true);
    }
    const name = disposition === 'wipe' ? '清空本机数据并退回离线' : '确认退回仅本机离线';
    await screen.findByRole('button', { name });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(false));
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name });
    await act(async () => { confirm.click(); });
    await waitFor(() => expect(executeDetach).toHaveBeenCalledOnce());
    expect(executeDetach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mode: disposition === 'wipe' ? 'keep-local-only' : 'download-all', wipeLocalDevice: disposition === 'wipe',
    }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '退回仅本机离线' })).toBeNull());
  });

  it('purges stale unauthenticated cache at startup without rendering its previous tab', async () => {
    await seedPrivateWorkspace(false);
    render(<App pathname="/w/account-workspace" />);
    expect(screen.queryByTestId('private-canvas')).toBeNull();
    await waitFor(() => expect(useInkStore.getState().libraryReady).toBe(true));
    expect(await inkDb.documents.count()).toBe(0);
    expect(await inkDb.blobs.count()).toBe(0);
    expect(screen.queryByTestId('private-canvas')).toBeNull();
  });

  it('routes a direct public share without opening the personal library or applying its pending sign-out', async () => {
    await seedPrivateWorkspace(false);
    localStorage.setItem('inkos:session-guard:event', JSON.stringify({
      id: 'private-elsewhere', accountId: ownerScope, disposition: 'wipe', revoked: true,
    }));
    const documents = vi.spyOn(inkDb.documents, 'toArray');
    const preferences = vi.spyOn(inkDb.kv, 'get');
    render(<App pathname="/s/public-room" />);
    expect((await screen.findByTestId('public-share')).textContent).toBe('public-room');
    expect(screen.queryByRole('button', { name: /重新登录/ })).toBeNull();
    expect(documents).not.toHaveBeenCalled();
    expect(preferences).not.toHaveBeenCalled();
    expect(await inkDb.blobs.count()).toBe(1);
  });
});
