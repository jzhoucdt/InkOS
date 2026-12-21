import { inkDb } from '../db/inkDb';
import { t } from '../i18n';
import { createSyncClient, SyncHttpError, type SyncConfig } from '../sync/syncClient';
import { configuredCloudSync } from '../sync/workspaceCloudState';
import { cancelTrashWorkspaceTransfers, deleteForever, flushLibrary } from './library';

export const TRASH_RETENTION_DAYS = 30;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 86_400_000;

export function getTrashCountdown(trashedAt: number, now = Date.now()) {
  const remainingDays = Math.max(0, Math.ceil((trashedAt + TRASH_RETENTION_MS - now) / 86_400_000));
  return { remainingDays, expired: now - trashedAt >= TRASH_RETENTION_MS, urgent: remainingDays <= 3,
    label: remainingDays <= 0 ? t('trash.purgeToday') : t('trash.purgeDays', { days: remainingDays }) };
}

export async function purgeTrashWorkspaces(workspaceIds: string[], config?: SyncConfig, all = false): Promise<void> {
  if (!workspaceIds.length && !all) return;
  cancelTrashWorkspaceTransfers(workspaceIds);
  await flushLibrary();
  const documents = (await inkDb.documents.bulkGet(workspaceIds)).flatMap((doc) => doc?.trashedAt != null ? [doc] : []);
  const local = documents.filter((doc) => doc.syncState === 'local-only').map(({ id }) => id);
  const remote = documents.filter((doc) => doc.syncState !== 'local-only').map(({ id }) => id);
  if (local.length) await deleteForever(local, true);
  const sync = configuredCloudSync(config);
  if (!sync || !remote.length && !all) {
    if (remote.length) await deleteForever(remote);
    return;
  }
  let purged: string[] = [];
  try {
    const result = await createSyncClient(sync).purgeTrash(all ? { all: true } : { workspace_ids: remote });
    purged = result.purged_workspace_ids ?? [];
  } catch (error) {
    if (!(error instanceof SyncHttpError && error.status === 404)) throw error;
    purged = remote;
  }
  const purgedIds = new Set(purged);
  const acknowledged = remote.filter((id) => purgedIds.has(id));
  const remaining = remote.filter((id) => !purgedIds.has(id));
  if (acknowledged.length) await deleteForever(acknowledged, true);
  if (remaining.length) await deleteForever(remaining);
}

export async function purgeExpiredTrash(config?: SyncConfig, now = Date.now()): Promise<string[]> {
  const expired = (await inkDb.documents.toArray()).filter((doc) => !doc.parentWorkspaceId &&
    doc.trashedAt !== null && now - doc.trashedAt >= TRASH_RETENTION_MS).map((doc) => doc.id);
  await purgeTrashWorkspaces(expired, config);
  return expired;
}
