import { Check, CloudDownload, HardDrive, LoaderCircle } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { liveQuery } from 'dexie';
import { auditOfflineDetachReadiness, executeSafeOfflineDetach, type OfflineDetachAudit, type OfflineDetachProgress } from '../services/offlineDetachAudit';
import { createSyncClient, type SharedWorkspaceItem } from '../sync/syncClient';
import { formatCanvasError } from '../sync/formatCanvasError';
import { useInkStore } from '../store/useInkStore';
import { suiteConfig } from '../config/suiteConfig';
import { Dialog } from './Dialog';
import { resolveLibraryWelcomeState } from './libraryWelcomeState';
import './offlineDetachWizard.css';

const offlineDetachEvent = 'inkos:request-offline-detach';

export function requestOfflineDetachWizard(): void {
  window.dispatchEvent(new Event(offlineDetachEvent));
}

function formatBytes(bytes: number) {
  if (bytes <= 0) return '0 MB';
  return `${(bytes / 1024 / 1024).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} MB`;
}

interface OfflineDetachWizardModalProps {
  onClose(): void;
  onComplete?(): void;
  beforeDetach?(): Promise<void>;
}

/** The connection stays intact until the chosen local-data preparation succeeds. */
export function OfflineDetachWizardModal({ onClose, onComplete, beforeDetach }: OfflineDetachWizardModalProps) {
  const [audit, setAudit] = useState<OfflineDetachAudit>();
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'download-all' | 'keep-local-only'>('download-all');
  const [wipe, setWipe] = useState(false);
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState<OfflineDetachProgress>();
  const [auditVersion, setAuditVersion] = useState(0);
  const [sharedWorkspaces, setSharedWorkspaces] = useState<SharedWorkspaceItem[]>([]);
  const [estimatedWorkspaceBytes, setEstimatedWorkspaceBytes] = useState<Record<string, number>>({});
  const [remoteInventoryReady, setRemoteInventoryReady] = useState(false);
  const [remoteInventoryError, setRemoteInventoryError] = useState('');
  const [remoteInventoryVersion, setRemoteInventoryVersion] = useState(0);
  const operation = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const wipeHint = useId();
  const settings = useInkStore((state) => state.workspaceSettings);
  const cloud = resolveLibraryWelcomeState({ ...settings, syncEnabled: true,
    officialServerUrl: suiteConfig.cloud?.defaultServerUrl, origin: window.location.origin }) === 'cloud';

  useEffect(() => {
    let active = true;
    async function loadRemoteInventory() {
      setRemoteInventoryError('');
      if (!settings.syncEnabled || !settings.authToken?.trim() || !settings.serverUrl.trim()) {
        setSharedWorkspaces([]);
        setEstimatedWorkspaceBytes({});
        setRemoteInventoryReady(true);
        return;
      }
      setRemoteInventoryReady(false);
      const client = createSyncClient({ serverUrl: settings.serverUrl, authToken: settings.authToken, accountId: settings.accountId });
      const [sharedResult, storageResult] = await Promise.allSettled([
        client.listSharedWithMe(), client.getStorageSummary(),
      ]);
      if (!active) return;
      if (sharedResult.status === 'rejected') {
        setRemoteInventoryError('无法读取共享工作区清单。请检查连接后重试，或取消返回。');
        setRemoteInventoryReady(true);
        return;
      }
      setSharedWorkspaces(sharedResult.value);
      setEstimatedWorkspaceBytes(storageResult.status === 'fulfilled'
        ? Object.fromEntries(storageResult.value.workspaces.map(({ workspace_id, bytes }) => [workspace_id, bytes])) : {});
      setRemoteInventoryReady(true);
    }
    void loadRemoteInventory();
    return () => { active = false; };
  }, [remoteInventoryVersion, settings.accountId, settings.authToken, settings.serverUrl, settings.syncEnabled]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; operation.current?.abort(); };
  }, []);

  useEffect(() => {
    if (working) return;
    if (!remoteInventoryReady || remoteInventoryError) return;
    const options = { sharedWorkspaces, estimatedWorkspaceBytes };
    const subscription = liveQuery(() => auditOfflineDetachReadiness(options)).subscribe({
      next: setAudit,
      error: (reason: unknown) => setError(reason instanceof Error ? reason.message : '暂时无法检查本机数据，请重试。'),
    });
    return () => subscription.unsubscribe();
  }, [working, auditVersion, remoteInventoryReady, remoteInventoryError, sharedWorkspaces, estimatedWorkspaceBytes]);

  function cancel() {
    operation.current?.abort();
    onClose();
  }

  async function confirm() {
    if (!audit || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setWorking(true);
    setError('');
    setProgress(undefined);
    try {
      await beforeDetach?.();
      controller.signal.throwIfAborted();
      await executeSafeOfflineDetach({ mode: wipe ? 'keep-local-only' : mode, wipeLocalDevice: wipe,
        sharedWorkspaces, estimatedWorkspaceBytes, signal: controller.signal, onProgress: (next) => {
          if (!controller.signal.aborted && mounted.current) setProgress(next);
        } });
      if (!controller.signal.aborted && mounted.current) { onComplete?.(); onClose(); }
    } catch (reason) {
      if (!controller.signal.aborted && mounted.current) {
        setError(formatCanvasError(reason, '下载未完成，请检查网络后重试。'));
      }
    } finally {
      if (operation.current === controller) operation.current = null;
      if (mounted.current) setWorking(false);
    }
  }

  const incomplete = Boolean(audit && (audit.cloudOnlyCount > 0 || audit.missingBlobCount > 0));
  const percent = progress ? Math.min(100, progress.totalBytes > 0
    ? progress.downloadedBytes / progress.totalBytes * 100
    : progress.total > 0 ? progress.completed / progress.total * 100 : 0) : 0;
  return <Dialog title="退回仅本机离线" headless className="fv-offline-detach-dialog" onClose={cancel}>
    <div className="fv-offline-detach-heading">
      <span className="fv-offline-detach-icon"><HardDrive size={22} strokeWidth={1.5} aria-hidden="true" /></span>
      <h2>退回仅本机离线</h2>
      <p>云端原件将继续安全保存在{cloud ? '织野云服务' : '你的服务器'}，下次登录后可继续使用。</p>
    </div>
    {remoteInventoryError && <p className="fv-offline-detach-error" role="alert">{remoteInventoryError}</p>}
    {audit ? <>
      <div className="fv-offline-detach-audit" aria-label="本机数据检查">
        <div><span>本机已完整保存</span><strong>{audit.localCompleteCount} 个工作区</strong></div>
        <div><span>仅在云端 / 待补全附件</span><strong>{incomplete
          ? `${audit.cloudOnlyCount} 个工作区 · ${audit.missingBlobCount} 个附件（${formatBytes(audit.estimatedMissingBytes)}）`
          : '全部已就绪'}</strong></div>
      </div>
      {audit.pendingUploadCount > 0 && <p className="fv-offline-detach-note">{wipe
        ? `${audit.pendingUploadCount} 项本地更改尚未上传。清空本机数据会一并移除这些更改。`
        : `${audit.pendingUploadCount} 项未同步的本地更改仍安全保存在这台设备上。`}</p>}
      {audit.sharedWithMeCount > 0 && <p className="fv-offline-detach-note">{audit.sharedWithMeCount} 个共享协作工作区将在这台设备上暂停实时协作，云端原件仍保存在所属账号中。</p>}
      {incomplete && !wipe ? <div className="fv-offline-detach-choices" role="radiogroup" aria-label="离线内容保留方式">
        <label className={`fv-offline-detach-choice${mode === 'download-all' ? ' is-selected' : ''}`}>
          <input type="radio" name="offline-detach-mode" value="download-all" checked={mode === 'download-all'} disabled={working} onChange={() => setMode('download-all')} />
          <span><strong>先全部下载到本机，再退回离线 <small>推荐</small></strong><span>完整下载所有工作区与附件，并保存本机安全备份。</span></span>
        </label>
        <label className={`fv-offline-detach-choice${mode === 'keep-local-only' ? ' is-selected' : ''}`}>
          <input type="radio" name="offline-detach-mode" value="keep-local-only" checked={mode === 'keep-local-only'} disabled={working} onChange={() => setMode('keep-local-only')} />
          <span><strong>直接断开，只留本机已有内容</strong><span>未下载完整的云端工作区会从这台设备移除。云端原件安全保留，下次登录可重新下载。</span></span>
        </label>
      </div> : !wipe && <p className="fv-offline-detach-ready"><Check size={15} strokeWidth={1.7} aria-hidden="true" />所有工作区均已完整保存在本机</p>}
    </> : <p className="fv-offline-detach-note" role="status"><LoaderCircle size={14} className="fv-offline-detach-spinner" aria-hidden="true" />正在检查本机工作区与附件…</p>}
    <label className="fv-offline-detach-wipe">
      <input type="checkbox" checked={wipe} disabled={working} aria-describedby={wipeHint} onChange={(event) => setWipe(event.target.checked)} />
      <span>同时清空这台设备上的本地数据<small id={wipeHint}>适合公用电脑。此操作会一并清除本机安全快照（inkDb.kv），云端原件仍保存在服务器上。</small></span>
    </label>
    {working && <div className="fv-offline-detach-download" role="status">
      <span><CloudDownload size={15} strokeWidth={1.5} aria-hidden="true" />{progress
        ? `正在下载 ${progress.completed} / ${progress.total} · ${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`
        : wipe ? '正在清空这台设备上的本地数据…' : '正在准备本机数据…'}</span>
      <progress aria-label="离线下载进度" max={100} value={percent} />
      {progress?.currentLabel && <small>{progress.currentLabel}</small>}
    </div>}
    {error && <p className="fv-offline-detach-error" role="alert">{error}</p>}
    <div className="fv-offline-detach-actions">
      <button type="button" className="fv-offline-detach-cancel" onClick={cancel}>取消</button>
      {remoteInventoryError && !working && <button type="button" className="fv-offline-detach-confirm" onClick={() => {
        setRemoteInventoryError(''); setRemoteInventoryReady(false); setRemoteInventoryVersion((value) => value + 1);
      }}>重试检查</button>}
      {error && !audit && <button type="button" className="fv-offline-detach-confirm" onClick={() => { setError(''); setAuditVersion((value) => value + 1); }}>重试检查</button>}
      {!working && <button type="button" className="fv-offline-detach-confirm" disabled={!audit} onClick={() => void confirm()}>
        {error && audit ? '重试' : wipe ? '清空本机数据并退回离线' : incomplete && mode === 'download-all' ? '全部下载并退回离线' : '确认退回仅本机离线'}
      </button>}
    </div>
  </Dialog>;
}

export function OfflineDetachWizardHost({ beforeDetach, onComplete }: Omit<OfflineDetachWizardModalProps, 'onClose'>) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const request = () => setOpen(true);
    window.addEventListener(offlineDetachEvent, request);
    return () => window.removeEventListener(offlineDetachEvent, request);
  }, []);
  return open ? <OfflineDetachWizardModal onClose={() => setOpen(false)} beforeDetach={beforeDetach} onComplete={onComplete} /> : null;
}
