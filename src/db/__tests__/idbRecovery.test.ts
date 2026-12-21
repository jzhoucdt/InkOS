// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageRecoveryScreen } from '../../components/StorageRecoveryScreen';
import { continueInEphemeralMode, initializeLibrary, retryLibraryInitialization } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { classifyIndexedDbError, useIdbRecoveryStore } from '../idbRecovery';
import { inkDb, openInkDb } from '../inkDb';

describe('IndexedDB error classification and recovery', () => {
  beforeEach(() => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    useIdbRecoveryStore.getState().resetState();
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    useIdbRecoveryStore.getState().resetState();
    inkDb.close();
    await inkDb.delete();
  });

  it('classifies VersionError, QuotaExceededError, InvalidStateError, SecurityError, BlockedError, and nested Dexie errors', () => {
    expect(classifyIndexedDbError(new DOMException('The requested version (12) is less than the existing version (15).', 'VersionError'))).toMatchObject({
      kind: 'version',
      name: 'VersionError',
    });
    expect(classifyIndexedDbError({ name: 'OpenFailedError', inner: new DOMException('Quota exceeded', 'QuotaExceededError') })).toMatchObject({
      kind: 'quota',
      name: 'QuotaExceededError',
    });
    expect(classifyIndexedDbError({ code: 22, message: 'Legacy quota error' })).toMatchObject({
      kind: 'quota',
    });
    expect(classifyIndexedDbError(new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError'))).toMatchObject({
      kind: 'invalid-state',
      name: 'InvalidStateError',
    });
    expect(classifyIndexedDbError({ cause: new DOMException('The operation is insecure.', 'SecurityError') })).toMatchObject({
      kind: 'invalid-state',
      name: 'SecurityError',
    });
    expect(classifyIndexedDbError({ name: 'BlockedError', message: 'Database upgrade blocked' })).toMatchObject({
      kind: 'blocked',
      name: 'BlockedError',
    });
    expect(classifyIndexedDbError(new Error('Unexpected I/O failure'))).toMatchObject({
      kind: 'unknown',
      name: 'Error',
    });
  });

  it('catches VersionError in initializeLibrary() without unhandled rejection or auto-deleting the database', async () => {
    const versionError = new DOMException('The requested version (12) is less than the existing version (15).', 'VersionError');
    const openSpy = vi.spyOn(inkDb, 'open').mockRejectedValueOnce(versionError);
    const deleteSpy = vi.spyOn(inkDb, 'delete');

    await expect(initializeLibrary()).resolves.toBeUndefined();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(useInkStore.getState().libraryReady).toBe(false);
    expect(useIdbRecoveryStore.getState().failure).toMatchObject({
      kind: 'version',
      name: 'VersionError',
    });
  });

  it('catches SecurityError in openInkDb() and allows continuing in ephemeral mode or retrying', async () => {
    const securityError = new DOMException('IndexedDB is disabled in private mode.', 'SecurityError');
    const openSpy = vi.spyOn(inkDb, 'open').mockRejectedValueOnce(securityError);

    const openResult = await openInkDb(inkDb);
    expect(openResult.ok).toBe(false);
    if (!openResult.ok) {
      expect(openResult.failure.kind).toBe('invalid-state');
      expect(openResult.failure.name).toBe('SecurityError');
    }

    openSpy.mockRejectedValueOnce(securityError);
    await initializeLibrary();
    expect(useIdbRecoveryStore.getState().failure?.kind).toBe('invalid-state');

    continueInEphemeralMode();
    expect(useIdbRecoveryStore.getState().ephemeralMode).toBe(true);
    expect(useIdbRecoveryStore.getState().failure).toBeNull();
    expect(useInkStore.getState().libraryReady).toBe(true);

    openSpy.mockRestore();
    await retryLibraryInitialization();
    expect(useIdbRecoveryStore.getState().ephemeralMode).toBe(false);
    expect(useIdbRecoveryStore.getState().failure).toBeNull();
    expect(useInkStore.getState().libraryReady).toBe(true);
  });

  it('renders StorageRecoveryScreen and requires explicit confirmation before resetting local cache', () => {
    const onRetry = vi.fn();
    const onContinueEphemeral = vi.fn();
    const onResetLocalCache = vi.fn();
    const failure = classifyIndexedDbError(new DOMException('Version downgrade', 'VersionError'));

    render(createElement(StorageRecoveryScreen, {
      failure,
      onRetry,
      onContinueEphemeral,
      onResetLocalCache,
    }));

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('本地数据库版本高于当前应用')).toBeTruthy();
    expect(screen.getByText('Local database is newer than this app version')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /重试 \/ Retry/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /进入临时模式 \/ Temporary Mode/ }));
    expect(onContinueEphemeral).toHaveBeenCalledTimes(1);

    // Clicking reset once must NOT immediately delete; it opens confirmation.
    fireEvent.click(screen.getByRole('button', { name: /重置本地缓存 \/ Reset Local Cache/ }));
    expect(onResetLocalCache).not.toHaveBeenCalled();
    expect(screen.getByText(/确认重置本地缓存/)).toBeTruthy();

    // Canceling closes confirmation without deleting.
    fireEvent.click(screen.getByRole('button', { name: /取消 \/ Cancel/ }));
    expect(onResetLocalCache).not.toHaveBeenCalled();

    // Confirming triggers reset.
    fireEvent.click(screen.getByRole('button', { name: /重置本地缓存 \/ Reset Local Cache/ }));
    fireEvent.click(screen.getByRole('button', { name: /确认永久清除并重建 \/ Confirm Reset/ }));
    expect(onResetLocalCache).toHaveBeenCalledTimes(1);
  });
});
