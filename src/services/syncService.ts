import * as appExit from '../sync/appExit';
import * as autoSync from '../sync/autoSync';
import * as cloudAccessNotice from '../sync/cloudAccessNotice';
import * as cloudQuotaNotice from '../sync/cloudQuotaNotice';
import * as deviceSyncState from '../sync/deviceSyncState';
import * as exitSyncGuard from '../sync/exitSyncGuard';
import * as multiWindowSyncMod from '../sync/multiWindowSync';
import * as onDemandCache from '../sync/onDemandCache';
import * as pendingSyncOps from '../sync/pendingSyncOps';
import * as sessionHandoff from '../sync/sessionHandoff';
import * as syncClient from '../sync/syncClient';
import * as syncDisplay from '../sync/syncDisplay';
import * as syncForShare from '../sync/syncForShare';
import * as syncProgress from '../sync/syncProgress';
import * as transferConstants from '../sync/transferConstants';
import * as workspaceBlobReferences from '../sync/workspaceBlobReferences';
import * as workspaceCloudState from '../sync/workspaceCloudState';
import * as workspaceDiagnostic from '../sync/workspaceDiagnostic';
import * as workspaceSync from '../sync/workspaceSync';
import * as workspaceSyncUiState from '../sync/workspaceSyncUiState';

export type { CloudAccessNotice } from '../sync/cloudAccessNotice';
export type { DeviceSyncRecord, DeviceSyncStatus, DiagnosticPackage } from '../sync/deviceSyncState';
export type { ExitPrompt, ExitSyncGuardDependencies } from '../sync/exitSyncGuard';
export type { MainDockGroup } from '../sync/multiWindowSync';
export type {
  AuthSession,
  BlobDownloadProgress,
  DetachedPrivateDraft,
  PhoneAuthConfig,
  SharedWorkspaceItem,
  StandaloneAuthConfig,
  StorageSummary,
  SyncConfig,
  SyncProgress,
} from '../sync/syncClient';
export type { SyncProgressState } from '../sync/syncProgress';
export type { WorkspaceSnapshot } from '../sync/workspaceSync';

// Constants, contexts, and classes
export const SyncHttpError = syncClient.SyncHttpError;
export type SyncHttpError = syncClient.SyncHttpError;
export const SyncDisplayContext = syncDisplay.SyncDisplayContext;
export const WorkspaceSyncContext = workspaceSyncUiState.WorkspaceSyncContext;
export const WorkspaceSyncStateMachine = workspaceSyncUiState.WorkspaceSyncStateMachine;
export type WorkspaceSyncStateMachine = workspaceSyncUiState.WorkspaceSyncStateMachine;
export const multiWindowSync = multiWindowSyncMod.multiWindowSync;
export const syncStageLabels = syncProgress.syncStageLabels;
export const pendingExitKey = appExit.pendingExitKey;
export const MAX_CLOUD_BLOB_BYTES = transferConstants.MAX_CLOUD_BLOB_BYTES;
export const RANGE_CHUNK_SIZE = transferConstants.RANGE_CHUNK_SIZE;

// Core sync client helpers
export function createSyncClient(...args: Parameters<typeof syncClient.createSyncClient>) {
  return syncClient.createSyncClient(...args);
}

export function documentIdForTarget(...args: Parameters<typeof syncClient.documentIdForTarget>) {
  return syncClient.documentIdForTarget(...args);
}

export const isCloudQuotaError = syncClient.isCloudQuotaError;

export function isSameTrustedOrigin(...args: Parameters<typeof syncClient.isSameTrustedOrigin>) {
  return syncClient.isSameTrustedOrigin(...args);
}

export function normalizeSyncUrl(...args: Parameters<typeof syncClient.normalizeSyncUrl>) {
  return syncClient.normalizeSyncUrl(...args);
}

export function subscribeAuthenticatedSyncError(...args: Parameters<typeof syncClient.subscribeAuthenticatedSyncError>) {
  return syncClient.subscribeAuthenticatedSyncError(...args);
}

// Workspace sync and snapshots
export function listWorkspaceSnapshots(...args: Parameters<typeof workspaceSync.listWorkspaceSnapshots>) {
  return workspaceSync.listWorkspaceSnapshots(...args);
}

export function restoreWorkspaceSnapshot(...args: Parameters<typeof workspaceSync.restoreWorkspaceSnapshot>) {
  return workspaceSync.restoreWorkspaceSnapshot(...args);
}

export function saveWorkspaceSnapshot(...args: Parameters<typeof workspaceSync.saveWorkspaceSnapshot>) {
  return workspaceSync.saveWorkspaceSnapshot(...args);
}

export function syncWorkspace(...args: Parameters<typeof workspaceSync.syncWorkspace>) {
  return workspaceSync.syncWorkspace(...args);
}

export function waitForWorkspaceSyncIdle(...args: Parameters<typeof workspaceSync.waitForWorkspaceSyncIdle>) {
  return workspaceSync.waitForWorkspaceSyncIdle(...args);
}

export async function ensureWorkspaceSynced(...args: Parameters<typeof workspaceSync.ensureWorkspaceSynced>) {
  const mod = await import('../sync/workspaceSync');
  return mod.ensureWorkspaceSynced(...args);
}

export async function workspaceDownloadState(...args: Parameters<typeof workspaceSync.workspaceDownloadState>) {
  const mod = await import('../sync/workspaceSync');
  return mod.workspaceDownloadState(...args);
}

export async function readAccountSyncOperations(...args: Parameters<typeof workspaceSync.readAccountSyncOperations>) {
  const mod = await import('../sync/workspaceSync');
  return mod.readAccountSyncOperations(...args);
}

export async function countPendingAccountSyncOps(...args: Parameters<typeof workspaceSync.countPendingAccountSyncOps>) {
  const mod = await import('../sync/workspaceSync');
  return mod.countPendingAccountSyncOps(...args);
}

export async function pushPendingOpsForShare(...args: Parameters<typeof workspaceSync.pushPendingOpsForShare>) {
  const mod = await import('../sync/workspaceSync');
  return mod.pushPendingOpsForShare(...args);
}

export async function abortAccountWorkspaceSync(...args: Parameters<typeof workspaceSync.abortAccountWorkspaceSync>) {
  const mod = await import('../sync/workspaceSync');
  return mod.abortAccountWorkspaceSync(...args);
}

export async function downloadDocumentBlob(...args: Parameters<typeof workspaceSync.downloadDocumentBlob>) {
  const mod = await import('../sync/workspaceSync');
  return mod.downloadDocumentBlob(...args);
}

export async function convertPptxToPdf(...args: Parameters<typeof import('../sync/pptxConverter').convertPptxToPdf>) {
  const mod = await import('../sync/pptxConverter');
  return mod.convertPptxToPdf(...args);
}

export async function openPdfSourceWithWaterfall(...args: Parameters<typeof import('../sync/pdfBlobSource').openPdfSourceWithWaterfall>) {
  const mod = await import('../sync/pdfBlobSource');
  return mod.openPdfSourceWithWaterfall(...args);
}

// Workspace cloud state & blob references
export function configuredCloudSync(...args: Parameters<typeof workspaceCloudState.configuredCloudSync>) {
  return workspaceCloudState.configuredCloudSync(...args);
}

export function evictWorkspaceLocalBlobs(...args: Parameters<typeof workspaceCloudState.evictWorkspaceLocalBlobs>) {
  return workspaceCloudState.evictWorkspaceLocalBlobs(...args);
}

export function pinWorkspaceOffline(...args: Parameters<typeof workspaceCloudState.pinWorkspaceOffline>) {
  return workspaceCloudState.pinWorkspaceOffline(...args);
}

export function setWorkspaceLocalOnly(...args: Parameters<typeof workspaceCloudState.setWorkspaceLocalOnly>) {
  return workspaceCloudState.setWorkspaceLocalOnly(...args);
}

export function uploadWorkspaceToCloud(...args: Parameters<typeof workspaceCloudState.uploadWorkspaceToCloud>) {
  return workspaceCloudState.uploadWorkspaceToCloud(...args);
}

export function documentBlobHashes(...args: Parameters<typeof workspaceBlobReferences.documentBlobHashes>) {
  return workspaceBlobReferences.documentBlobHashes(...args);
}

export const isCoverBlobHash = workspaceBlobReferences.isCoverBlobHash;

// Sync progress, display, auto-sync, pending ops
export function formatSyncStage(...args: Parameters<typeof syncProgress.formatSyncStage>) {
  return syncProgress.formatSyncStage(...args);
}

export function createSyncDisplay(...args: Parameters<typeof syncDisplay.createSyncDisplay>) {
  return syncDisplay.createSyncDisplay(...args);
}

export function useSyncDisplay(...args: Parameters<typeof syncDisplay.useSyncDisplay>) {
  return syncDisplay.useSyncDisplay(...args);
}

export function installAutoSync(...args: Parameters<typeof autoSync.installAutoSync>) {
  return autoSync.installAutoSync(...args);
}

export function compactPendingSyncOps(...args: Parameters<typeof pendingSyncOps.compactPendingSyncOps>) {
  return pendingSyncOps.compactPendingSyncOps(...args);
}

// Notices
export function emitCloudQuotaNotice(...args: Parameters<typeof cloudQuotaNotice.emitCloudQuotaNotice>) {
  return cloudQuotaNotice.emitCloudQuotaNotice(...args);
}

export const useCloudQuotaNotice = cloudQuotaNotice.useCloudQuotaNotice;

export function clearCloudAccessNotice(...args: Parameters<typeof cloudAccessNotice.clearCloudAccessNotice>) {
  return cloudAccessNotice.clearCloudAccessNotice(...args);
}

export function emitCloudAccessNotice(...args: Parameters<typeof cloudAccessNotice.emitCloudAccessNotice>) {
  return cloudAccessNotice.emitCloudAccessNotice(...args);
}

export const useCloudAccessNotice = cloudAccessNotice.useCloudAccessNotice;

// On-demand cache
export function clearOnDemandCache(...args: Parameters<typeof onDemandCache.clearOnDemandCache>) {
  return onDemandCache.clearOnDemandCache(...args);
}

export function evictOnDemandCacheLru(...args: Parameters<typeof onDemandCache.evictOnDemandCacheLru>) {
  return onDemandCache.evictOnDemandCacheLru(...args);
}

export function getOnDemandCacheStats(...args: Parameters<typeof onDemandCache.getOnDemandCacheStats>) {
  return onDemandCache.getOnDemandCacheStats(...args);
}

export function recordOnDemandCacheAccess(...args: Parameters<typeof onDemandCache.recordOnDemandCacheAccess>) {
  return onDemandCache.recordOnDemandCacheAccess(...args);
}

export function touchWorkspaceOnDemandCache(...args: Parameters<typeof onDemandCache.touchWorkspaceOnDemandCache>) {
  return onDemandCache.touchWorkspaceOnDemandCache(...args);
}

// Share sync, diagnostics, app exit, device sync
export function waitForShareSync(...args: Parameters<typeof syncForShare.waitForShareSync>) {
  return syncForShare.waitForShareSync(...args);
}

export function emitWorkspaceDiagnostic(...args: Parameters<typeof workspaceDiagnostic.emitWorkspaceDiagnostic>) {
  return workspaceDiagnostic.emitWorkspaceDiagnostic(...args);
}

export const desktopExit = appExit.desktopExit;

export function installWebExitGuard(...args: Parameters<typeof appExit.installWebExitGuard>) {
  return appExit.installWebExitGuard(...args);
}

export function createExitSyncGuard(...args: Parameters<typeof exitSyncGuard.createExitSyncGuard>) {
  return exitSyncGuard.createExitSyncGuard(...args);
}

export function buildDiagnosticPackage(...args: Parameters<typeof deviceSyncState.buildDiagnosticPackage>) {
  return deviceSyncState.buildDiagnosticPackage(...args);
}

export function diagnosticFileName(...args: Parameters<typeof deviceSyncState.diagnosticFileName>) {
  return deviceSyncState.diagnosticFileName(...args);
}

export function listDeviceRecords(...args: Parameters<typeof deviceSyncState.listDeviceRecords>) {
  return deviceSyncState.listDeviceRecords(...args);
}

export function registerLocalDevice(...args: Parameters<typeof deviceSyncState.registerLocalDevice>) {
  return deviceSyncState.registerLocalDevice(...args);
}

export function subscribeDeviceRecords(...args: Parameters<typeof deviceSyncState.subscribeDeviceRecords>) {
  return deviceSyncState.subscribeDeviceRecords(...args);
}

// Workspace UI sync state & session handoff
export function registerWorkspacePreview(...args: Parameters<typeof workspaceSyncUiState.registerWorkspacePreview>) {
  return workspaceSyncUiState.registerWorkspacePreview(...args);
}

export function strokeFadeOpacity(...args: Parameters<typeof workspaceSyncUiState.strokeFadeOpacity>) {
  return workspaceSyncUiState.strokeFadeOpacity(...args);
}

export function applyRemoteSessionState(...args: Parameters<typeof sessionHandoff.applyRemoteSessionState>) {
  return sessionHandoff.applyRemoteSessionState(...args);
}
