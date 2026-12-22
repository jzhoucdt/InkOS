import * as accountSessionGuard from '../db/accountSessionGuard';
import * as canonicalOrigin from '../sync/canonicalOrigin';
import * as localSafetySnapshot from '../sync/localSafetySnapshot';
import * as safeExternalActionUrl from '../sync/safeExternalActionUrl';
import * as ssoClient from '../sync/ssoClient';
import * as syncClient from '../sync/syncClient';
import * as workspaceSync from '../sync/workspaceSync';

export type { LifeosIdConfig, SuiteProfile } from '../sync/ssoClient';

export interface LifeosIdProbeResult {
  available: boolean;
  missing: boolean;
}

/** Probe whether a sync server exposes the Folven ID `/api/id/config` endpoint. */
export async function probeLifeosIdConfig(serverUrl: string, signal?: AbortSignal): Promise<LifeosIdProbeResult> {
  try {
    const response = await fetch(`${syncClient.normalizeSyncUrl(serverUrl)}/api/id/config`, {
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
    return { available: response.ok, missing: response.status === 404 };
  } catch {
    return { available: false, missing: false };
  }
}

/** Resolve the Folven ID account management page URL when the server supports Folven ID. */
export async function resolveLifeosAccountHref(serverUrl: string, signal?: AbortSignal): Promise<string | undefined> {
  const base = serverUrl.trim();
  if (!base) return undefined;
  const response = await fetch(`${base.replace(/\/+$/, '')}/api/id/config`, {
    credentials: 'omit',
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error('Folven ID config unavailable');
  const config = await ssoClient.fetchLifeosIdConfig(base, signal);
  return ssoClient.lifeosIdPageUrl(base, config, 'account');
}

/** Fetch an authenticated account avatar image blob using a Bearer token. */
export async function fetchAuthenticatedAvatarBlob(url: string, token: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (!response.ok) throw new Error('Could not load authenticated avatar');
  return response.blob();
}

// SSO / Folven ID facade
export const fallbackLifeosIdConfig = ssoClient.fallbackLifeosIdConfig;

export function applyVerifiedAccount(...args: Parameters<typeof ssoClient.applyVerifiedAccount>) {
  return ssoClient.applyVerifiedAccount(...args);
}

export function clearActiveSuiteProfile(...args: Parameters<typeof ssoClient.clearActiveSuiteProfile>) {
  return ssoClient.clearActiveSuiteProfile(...args);
}

export function fetchInkAuthCaptchaConfig(...args: Parameters<typeof ssoClient.fetchInkAuthCaptchaConfig>) {
  return ssoClient.fetchInkAuthCaptchaConfig(...args);
}

export function fetchLifeosIdConfig(...args: Parameters<typeof ssoClient.fetchLifeosIdConfig>) {
  return ssoClient.fetchLifeosIdConfig(...args);
}

export function fetchLifeosMe(...args: Parameters<typeof ssoClient.fetchLifeosMe>) {
  return ssoClient.fetchLifeosMe(...args);
}

export function isAccountAvatar(...args: Parameters<typeof ssoClient.isAccountAvatar>) {
  return ssoClient.isAccountAvatar(...args);
}

export function isInternalAccountId(...args: Parameters<typeof ssoClient.isInternalAccountId>) {
  return ssoClient.isInternalAccountId(...args);
}

export function lifeosIdPageUrl(...args: Parameters<typeof ssoClient.lifeosIdPageUrl>) {
  return ssoClient.lifeosIdPageUrl(...args);
}

export function loginLifeosId(...args: Parameters<typeof ssoClient.loginLifeosId>) {
  return ssoClient.loginLifeosId(...args);
}

export function refreshActiveSuiteProfile(...args: Parameters<typeof ssoClient.refreshActiveSuiteProfile>) {
  return ssoClient.refreshActiveSuiteProfile(...args);
}

export function registerLifeosId(...args: Parameters<typeof ssoClient.registerLifeosId>) {
  return ssoClient.registerLifeosId(...args);
}

export function sendLifeosSmsCode(...args: Parameters<typeof ssoClient.sendLifeosSmsCode>) {
  return ssoClient.sendLifeosSmsCode(...args);
}

export function useActiveSuiteProfile(...args: Parameters<typeof ssoClient.useActiveSuiteProfile>) {
  return ssoClient.useActiveSuiteProfile(...args);
}

export function useSuiteProfile(...args: Parameters<typeof ssoClient.useSuiteProfile>) {
  return ssoClient.useSuiteProfile(...args);
}

export function validateInviteCode(...args: Parameters<typeof ssoClient.validateInviteCode>) {
  return ssoClient.validateInviteCode(...args);
}

// Account session guard facade
export function accountSessionGeneration(...args: Parameters<typeof accountSessionGuard.accountSessionGeneration>) {
  return accountSessionGuard.accountSessionGeneration(...args);
}

export function accountSessionGuardNeedsRestore(...args: Parameters<typeof accountSessionGuard.accountSessionGuardNeedsRestore>) {
  return accountSessionGuard.accountSessionGuardNeedsRestore(...args);
}

export function authenticatedAccountId(...args: Parameters<typeof accountSessionGuard.authenticatedAccountId>) {
  return accountSessionGuard.authenticatedAccountId(...args);
}

export function classifyAuthRevocation(...args: Parameters<typeof accountSessionGuard.classifyAuthRevocation>) {
  return accountSessionGuard.classifyAuthRevocation(...args);
}

export function exitRevokedGateToLocal(...args: Parameters<typeof accountSessionGuard.exitRevokedGateToLocal>) {
  return accountSessionGuard.exitRevokedGateToLocal(...args);
}

export function finishAccountLogin(...args: Parameters<typeof accountSessionGuard.finishAccountLogin>) {
  return accountSessionGuard.finishAccountLogin(...args);
}

export function getAccountGuardState(...args: Parameters<typeof accountSessionGuard.getAccountGuardState>) {
  return accountSessionGuard.getAccountGuardState(...args);
}

export function hasForeignAccountCache(...args: Parameters<typeof accountSessionGuard.hasForeignAccountCache>) {
  return accountSessionGuard.hasForeignAccountCache(...args);
}

export function installAccountSessionGuard(...args: Parameters<typeof accountSessionGuard.installAccountSessionGuard>) {
  return accountSessionGuard.installAccountSessionGuard(...args);
}

export function invalidateAccountWork(...args: Parameters<typeof accountSessionGuard.invalidateAccountWork>) {
  return accountSessionGuard.invalidateAccountWork(...args);
}

export function prepareAccountCache(...args: Parameters<typeof accountSessionGuard.prepareAccountCache>) {
  return accountSessionGuard.prepareAccountCache(...args);
}

export function readPersonalAccountSettings(...args: Parameters<typeof accountSessionGuard.readPersonalAccountSettings>) {
  return accountSessionGuard.readPersonalAccountSettings(...args);
}

export function registerAccountDisconnector(...args: Parameters<typeof accountSessionGuard.registerAccountDisconnector>) {
  return accountSessionGuard.registerAccountDisconnector(...args);
}

export function restoreAccountSessionGuard(...args: Parameters<typeof accountSessionGuard.restoreAccountSessionGuard>) {
  return accountSessionGuard.restoreAccountSessionGuard(...args);
}

export function revokeAccountSession(...args: Parameters<typeof accountSessionGuard.revokeAccountSession>) {
  return accountSessionGuard.revokeAccountSession(...args);
}

export function signOutAccount(...args: Parameters<typeof accountSessionGuard.signOutAccount>) {
  return accountSessionGuard.signOutAccount(...args);
}

export function subscribeAccountGuard(...args: Parameters<typeof accountSessionGuard.subscribeAccountGuard>) {
  return accountSessionGuard.subscribeAccountGuard(...args);
}

// Canonical origin, pre-merge safety snapshot, and safe external URL facade
export function applyCanonicalOriginMigration(...args: Parameters<typeof canonicalOrigin.applyCanonicalOriginMigration>) {
  return canonicalOrigin.applyCanonicalOriginMigration(...args);
}

export function isHostedCloudMode(...args: Parameters<typeof canonicalOrigin.isHostedCloudMode>) {
  return canonicalOrigin.isHostedCloudMode(...args);
}

export function probeCanonicalOrigin(...args: Parameters<typeof canonicalOrigin.probeCanonicalOrigin>) {
  return canonicalOrigin.probeCanonicalOrigin(...args);
}

export function ensurePreCloudMergeSafetySnapshot(...args: Parameters<typeof localSafetySnapshot.ensurePreCloudMergeSafetySnapshot>) {
  return localSafetySnapshot.ensurePreCloudMergeSafetySnapshot(...args);
}

export function assertWorkspaceSyncAccount(...args: Parameters<typeof workspaceSync.assertWorkspaceSyncAccount>) {
  return workspaceSync.assertWorkspaceSyncAccount(...args);
}

export function validateExternalActionUrl(...args: Parameters<typeof safeExternalActionUrl.validateExternalActionUrl>) {
  return safeExternalActionUrl.validateExternalActionUrl(...args);
}
