import { Cloud, Database, Download, HardDrive, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { inkDb } from '../db/inkDb';
import { getTrashCountdown, purgeTrashWorkspaces } from '../store/trashRetention';
import { formatTransferBytes } from '../store/transferStore';
import { useInkStore } from '../store/useInkStore';
import { clearOnDemandCache, evictOnDemandCacheLru, getOnDemandCacheStats } from '../sync/onDemandCache';
import { createSyncClient, type StorageSummary, type SyncConfig } from '../sync/syncClient';
import { formatCanvasError } from '../sync/formatCanvasError';
import { evictWorkspaceLocalBlobs, setWorkspaceLocalOnly } from '../sync/workspaceCloudState';
import { documentBlobHashes } from '../sync/workspaceBlobReferences';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { Dialog } from './Dialog';
import './cloudStorageManager.css';

const GIB = 1024 ** 3;

export async function getLocalStorageSummary(): Promise<StorageSummary> {
  const [documents, blobs] = await Promise.all([inkDb.documents.toArray(), inkDb.blobs.toArray()]);
  const sizes = new Map(blobs.map(({ sha256, blob }) => [sha256, blob.size]));
  const workspaces = documents.filter((doc) => !doc.parentWorkspaceId).map((doc) => {
    const members = documents.filter((item) => item.id === doc.id || item.parentWorkspaceId === doc.id);
    const hashes = new Set(members.flatMap(documentBlobHashes));
    return { workspace_id: doc.id, title: doc.title, bytes: [...hashes].reduce((sum, hash) => sum + (sizes.get(hash) ?? 0), 0),
      blob_count: [...hashes].filter((hash) => sizes.has(hash)).length, trashed_at: doc.trashedAt,
      expires_at: doc.trashedAt === null ? null : doc.trashedAt + 30 * 86_400_000 };
  });
  const used = blobs.reduce((sum, { blob }) => sum + blob.size, 0);
  return { quota_bytes: 50 * GIB, unlimited: false, used_bytes: used, inkos_used_bytes: used, dailyos_used_bytes: 0,
    trash_bytes: workspaces.filter(({ trashed_at }) => trashed_at !== null).reduce((sum, item) => sum + item.bytes, 0),
    max_file_bytes: 500 * 1024 ** 2, workspaces };
}

export function CloudStorageManager() {
  const settings = useInkStore((state) => state.workspaceSettings);
  const changeSettings = useInkStore((state) => state.setWorkspaceSettings);
  const activeWorkspaceId = useInkStore((state) => state.activeTabId);
  const documents = useInkStore((state) => state.documents);
  const [summary, setSummary] = useState<StorageSummary>();
  const [localView, setLocalView] = useState(true);
  const [cacheBytes, setCacheBytes] = useState(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [purgeId, setPurgeId] = useState<string>();
  const maxBytes = settings.onDemandCacheMaxBytes ?? 2 * GIB;
  const ttlDays = settings.onDemandCacheTtlDays ?? 14;
  const config: SyncConfig | undefined = settings.syncEnabled && settings.serverUrl.trim()
    ? { serverUrl: settings.serverUrl, authToken: settings.authToken || undefined, accountId: settings.accountId } : undefined;

  const refresh = useCallback(async () => {
    const cache = await getOnDemandCacheStats();
    setCacheBytes(cache.totalBytes);
    if (settings.syncEnabled && settings.serverUrl.trim() && navigator.onLine !== false) {
      try {
        setSummary(await createSyncClient({ serverUrl: settings.serverUrl, authToken: settings.authToken || undefined,
          accountId: settings.accountId }).getStorageSummary());
        setLocalView(false);
        return;
      } catch { /* The local inventory remains available while the cloud is unreachable. */ }
    }
    setSummary(await getLocalStorageSummary());
    setLocalView(true);
  }, [settings.syncEnabled, settings.serverUrl, settings.authToken, settings.accountId]);

  useEffect(() => {
    let active = true;
    void refresh().catch((error: unknown) => { if (active) setFeedback(formatCanvasError(error, '无法加载存储空间信息，请稍后重试')); });
    const online = () => void refresh().catch(() => undefined);
    window.addEventListener('online', online);
    return () => { active = false; window.removeEventListener('online', online); };
  }, [refresh, documents]);

  async function run(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setFeedback('');
    try { await action(); await refresh(); setFeedback(message); }
    catch (error) { setFeedback(formatCanvasError(error, '存储操作失败，请稍后重试')); }
    finally { setBusy(false); }
  }

  async function purgeWorkspace(id: string) {
    await purgeTrashWorkspaces([id], config);
    setSummary((previous) => previous && { ...previous, workspaces: previous.workspaces.filter((item) => item.workspace_id !== id) });
    setPurgeId(undefined);
  }

  function changeCache(max: number, ttl: number) {
    changeSettings({ onDemandCacheMaxBytes: max, onDemandCacheTtlDays: ttl });
    void run(() => evictOnDemandCacheLru({ maxBytes: max, ttlDays: ttl, now: Date.now(), activeWorkspaceId: activeWorkspaceId ?? undefined }), '缓存设置已保存');
  }

  const quota = summary?.quota_bytes ?? 50 * GIB;
  const utilization = summary && quota > 0 ? summary.used_bytes / quota : 0;
  const inkosPercent = Math.min(100, (summary?.inkos_used_bytes ?? 0) / Math.max(1, quota) * 100);
  const dailyosPercent = Math.min(100 - inkosPercent, (summary?.dailyos_used_bytes ?? 0) / Math.max(1, quota) * 100);
  const rows = [...(summary?.workspaces ?? [])].sort((a, b) => b.bytes - a.bytes);
  return <section className="ink-settings-section cloud-storage-manager" aria-label="云存储空间管理">
    <div className="apple-group-caption cloud-storage-heading">
      <h3>云存储空间管理</h3>
      <div className="cloud-storage-heading-tools">
        <span className="cloud-storage-view-badge"><Database size={11} />{localView ? '本地 / 离线视图' : '云端空间'}</span>
        <LiquidPillButton size="sm" iconOnly aria-label="刷新存储空间" disabled={busy} onClick={() => void run(refresh, '空间信息已更新')}><RefreshCw size={13} /></LiquidPillButton>
      </div>
    </div>
    <div className="apple-inset-card cloud-storage-card">
      <div className="cloud-storage-meter" data-level={!localView && utilization >= .95 ? 'critical' : !localView && utilization >= .8 ? 'warning' : 'normal'}>
        <div className="cloud-storage-meter-heading"><span><Cloud size={14} />{localView ? '本机资料占用' : '跨产品云存储'}</span>
          {localView ? <span className="font-mono-tabular">{formatTransferBytes(summary?.used_bytes ?? 0)} · 本机不限额</span>
            : summary?.unlimited ? <span className="cloud-storage-view-badge">无限额（Owner）</span>
            : <span className="font-mono-tabular">{formatTransferBytes(summary?.used_bytes ?? 0)} / {formatTransferBytes(quota)}</span>}</div>
        <div className="cloud-storage-track" role="progressbar" aria-label={localView ? '本机资料占用' : '跨产品云存储配额'}
          aria-valuemin={0} aria-valuemax={localView || summary?.unlimited ? undefined : quota} aria-valuenow={summary?.used_bytes ?? 0}>
          <span className="cloud-storage-inkos" style={{ width: `${localView ? (summary?.used_bytes ? 100 : 0) : summary?.unlimited ? 65 : inkosPercent}%` }} />
          <span className="cloud-storage-dailyos" style={{ width: `${summary?.unlimited ? 0 : dailyosPercent}%` }} />
        </div>
        <div className="cloud-storage-legend"><span><i />素幅 {formatTransferBytes(summary?.inkos_used_bytes ?? 0)}</span>
          {!localView && <span><i className="is-dailyos" />行板 {formatTransferBytes(summary?.dailyos_used_bytes ?? 0)}</span>}</div>
        <div className="cloud-storage-detail">回收站 {formatTransferBytes(summary?.trash_bytes ?? 0)} · 单文件上限 {formatTransferBytes(summary?.max_file_bytes ?? 500 * 1024 ** 2)}</div>
      </div>
      <div className="cloud-storage-meter">
        <div className="cloud-storage-meter-heading"><span><HardDrive size={14} />本地按需缓存</span>
          <span className="font-mono-tabular">{formatTransferBytes(cacheBytes)} / {formatTransferBytes(maxBytes)}</span></div>
        <div className="cloud-storage-track" role="progressbar" aria-label="本地按需缓存" aria-valuemin={0} aria-valuemax={maxBytes} aria-valuenow={cacheBytes}>
          <span className="cloud-storage-inkos" style={{ width: `${Math.min(100, cacheBytes / Math.max(1, maxBytes) * 100)}%` }} />
        </div>
        <div className="cloud-storage-cache-controls">
          <LiquidSelect size="sm" ariaLabel="按需缓存容量上限" value={String(maxBytes)} disabled={busy}
            onChange={(value) => changeCache(Number(value), ttlDays)} options={[.5, 1, 2, 4, 8].map((size) => ({ value: String(size * GIB), label: size === .5 ? '512 MB' : `${size} GB` }))} />
          <LiquidSelect size="sm" ariaLabel="按需缓存保留天数" value={String(ttlDays)} disabled={busy}
            onChange={(value) => changeCache(maxBytes, Number(value))} options={[7, 14, 30].map((days) => ({ value: String(days), label: `${days} 天` }))} />
          <LiquidPillButton size="sm" disabled={busy} onClick={() => void run(() => clearOnDemandCache(activeWorkspaceId ?? undefined), '按需缓存已清理')}>
            <Trash2 size={12} />清空按需缓存</LiquidPillButton>
        </div>
      </div>
      <div className="cloud-storage-workspaces" aria-label="按占用大小排序的工作区">
        {rows.map((item) => {
          const doc = documents.find(({ id }) => id === item.workspace_id);
          const countdown = item.trashed_at == null ? undefined : getTrashCountdown(item.trashed_at);
          const state = doc?.pinnedOffline || doc?.syncState === 'pinned-offline' ? '固定离线' : doc?.syncState === 'local-only' ? '仅存本地'
            : doc?.syncState === 'cloud-only' ? '仅留云端' : '已同步';
          return <div key={item.workspace_id} className="cloud-storage-workspace">
            <div className="cloud-storage-workspace-copy"><strong>{item.title}</strong>
              <span>{formatTransferBytes(item.bytes)} · {item.blob_count} 个文件</span>
              <span className={`cloud-storage-state${countdown?.urgent ? ' is-urgent' : ''}`}>{countdown?.label ?? state}</span></div>
            <div className="cloud-storage-row-actions">
              {item.trashed_at == null ? <>
                <LiquidPillButton size="sm" disabled={busy || !doc || doc.syncState === 'local-only'} onClick={() => void run(() => setWorkspaceLocalOnly(item.workspace_id, config), '工作区已改存仅本地')}>
                  <HardDrive size={12} />撤回云端（仅存本地）</LiquidPillButton>
                <LiquidPillButton size="sm" disabled={busy || !doc || !['synced', 'pinned-offline'].includes(doc.syncState)}
                  onClick={() => void run(() => evictWorkspaceLocalBlobs(item.workspace_id), '本机缓存已释放')}><Download size={12} />释放本机缓存</LiquidPillButton>
              </> : <LiquidPillButton size="sm" variant="danger" disabled={busy} onClick={() => setPurgeId(item.workspace_id)}><Trash2 size={12} />永久删除</LiquidPillButton>}
            </div>
          </div>;
        })}
        {!rows.length && <p className="cloud-storage-empty">暂无工作区占用</p>}
      </div>
      {feedback && <p className="cloud-storage-feedback" role="status">{feedback}</p>}
    </div>
    {purgeId && <Dialog title="永久删除" onClose={() => setPurgeId(undefined)} className="ink-compact-dialog">
      <div className="cloud-storage-confirm"><p>永久删除此工作区及其批注？此操作无法撤销。</p>
        <div><LiquidPillButton size="sm" onClick={() => setPurgeId(undefined)}>取消</LiquidPillButton>
          <LiquidPillButton size="sm" variant="danger" disabled={busy} onClick={() => void run(() => purgeWorkspace(purgeId), '工作区已永久删除')}>永久删除</LiquidPillButton></div>
      </div>
    </Dialog>}
  </section>;
}
