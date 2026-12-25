import { AlertCircle, ArrowDown, ArrowUp, Check, Cloud, RefreshCw } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useCollabStore } from '../store/collabStore';
import { formatTransferBytes, formatTransferSpeed, transferDisplayName, useTransferStore, type PdfOpenError, type TransferItem } from '../store/transferStore';
import { useInkStore } from '../store/useInkStore';
import { formatSyncStage, type SyncProgressState } from '../sync/syncProgress';
import { formatCanvasError } from '../sync/formatCanvasError';
import { useSyncDisplay } from '../sync/syncDisplay';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { SyncPanel } from './SyncPanel';
import { useNativeWebPaneOverlayFreeze } from '../web/nativePaneOverlayFreeze';
import { classifyNetworkError, formatNetworkError } from '../sync/networkGuard';
import './transferStatusPill.css';

interface TransferStatusPillProps {
  pdfOpenError?: PdfOpenError | null;
  syncStatus?: string;
  syncDiagnostic?: string[];
  syncProgress?: SyncProgressState;
  onSync?(): void;
  onCancelSync?(): void;
}

const queueTitle = '传输与同步队列';
const syncErrorPrefixes = ['同步失败', '登录已过期', '请输入', '同步已取消'];
const statusOrder = { active: 0, queued: 0, error: 1, done: 2 };
const channelLabels = {
  edge: '云端加速',
  range: '正在从云端下载 PDF…',
};

function channelLabel(item: TransferItem): string {
  if (item.channel === 'direct') return item.direction === 'upload' ? '云端上传' : '云端下载';
  return channelLabels[item.channel];
}

function readableTransferError(error?: string): string {
  if (error && /failed to fetch/i.test(error)) return '网络连接中断，请检查网络后重试';
  if (error && classifyNetworkError(error)) return formatNetworkError(error);
  if (error && /failed to fetch|network(?: error| failure)?|load failed|offline/i.test(error)) {
    return '网络连接中断，请检查网络后重试';
  }
  return error ? formatCanvasError(error, '传输失败') : '传输失败';
}

const roomSourceVisibleMs = 5000;
const transferRingRadius = 14.25;
const transferRingLength = 2 * Math.PI * transferRingRadius;

function subscribeToNetwork(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

function isOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function RoomTransferStatusPill({ workspaceId }: { workspaceId: string }) {
  const source = useCollabStore((state) => state.workspaceId === workspaceId ? state.lastBlobSource : null);
  const transfers = useTransferStore((state) => state.items);
  const [, setExpiredAt] = useState(0);
  useEffect(() => {
    if (!source) return;
    const expiresAt = source.updatedAt + roomSourceVisibleMs;
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [source]);

  const active = Object.values(transfers).filter((item) => item.workspaceId === workspaceId &&
    item.status === 'active' && item.channel === 'range')
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  const current = active ?? (source && Date.now() < source.updatedAt + roomSourceVisibleMs ? source : null);
  if (current?.channel !== 'range') return null;
  return <span className="transfer-pill-anchor">
    <span className="transfer-pill transfer-pill-compact" role="status" data-transfer-pill
      data-transfer-state={active ? 'active' : 'recent'} data-transfer-tone="cache"
      data-transfer-channel={current.channel} title={transferDisplayName(current.name)}>
      <Cloud size={12} strokeWidth={1.5} aria-hidden="true" />
      <span hidden aria-hidden="true">☁️ </span>
      云端按页加载
    </span>
  </span>;
}

function transferPercent(item: TransferItem) {
  if (item.status === 'done') return 100;
  return item.totalBytes > 0 ? Math.round(Math.min(100, Math.max(0, item.loadedBytes / item.totalBytes * 100))) : 0;
}

function transferBytes(item: TransferItem) {
  const loaded = formatTransferBytes(item.loadedBytes);
  return item.totalBytes > 0 ? `${loaded} / ${formatTransferBytes(item.totalBytes)}` : loaded;
}

function progressText(item: TransferItem, percent: number) {
  const bytes = transferBytes(item);
  return item.totalBytes > 0 ? `${percent}% · ${bytes}` : bytes;
}

function SyncButton({ onSync }: { onSync?: () => void }) {
  return <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" className="transfer-queue-action"
    disabled={!onSync} onClick={onSync}>
    <RefreshCw size={12} strokeWidth={1.5} aria-hidden="true" />立即同步
  </LiquidPillButton>;
}

function TransferRow({ item, pdfOpenError }: { item: TransferItem; pdfOpenError?: PdfOpenError | null }) {
  const [pendingAction, setPendingAction] = useState<'local-only' | 'retry' | null>(null);
  const [actionError, setActionError] = useState('');
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  useEffect(() => {
    setActionError('');
  }, [item.status, item.updatedAt]);
  const percent = transferPercent(item);
  const unreadable = pdfOpenError && item.direction === 'download' && item.status === 'done'
    && (item.documentId === pdfOpenError.documentId || (item.sha256 && item.sha256 === pdfOpenError.sha256));
  const Direction = item.channel === 'range' || item.channel === 'direct' ? Cloud
    : item.direction === 'upload' ? ArrowUp : ArrowDown;
  const telemetry = progressText(item, percent);
  const name = transferDisplayName(item.name);
  const canRetry = !item.terminal || (item.errorCode === 'QUOTA_EXCEEDED' && Boolean(item.retry));
  const makeLocalOnly = item.terminal ? item.makeLocalOnly : undefined;
  const displayError = readableTransferError(item.error);

  async function runRowAction(kind: 'local-only' | 'retry', work: (() => void | Promise<unknown>) | undefined, fallback: string) {
    if (!work || pendingAction) return;
    setPendingAction(kind);
    setActionError('');
    try {
      await work();
    } catch (reason) {
      if (mounted.current) setActionError(formatCanvasError(reason, fallback));
    } finally {
      if (mounted.current) setPendingAction(null);
    }
  }
  return <li className="transfer-queue-row" data-transfer-channel={item.channel} data-transfer-row-status={unreadable ? 'error' : item.status}>
    <div className="transfer-queue-row-heading">
      <Direction className="transfer-queue-direction" size={13} strokeWidth={1.5} aria-hidden="true" />
      <span className="transfer-queue-filename" title={name}>{name}</span>
      <span className="transfer-queue-channel">
        {(item.channel === 'range' || item.channel === 'direct') && <Cloud size={10} strokeWidth={1.5} aria-hidden="true" />}
        <span>{channelLabel(item)}</span>
      </span>
    </div>
    {unreadable ? <span className="transfer-queue-error">PDF 无法打开</span> : <>
      <div className="transfer-queue-track" role="progressbar" aria-label={name} aria-valuetext={telemetry}
        aria-valuenow={item.totalBytes > 0 || item.status === 'done' ? percent : undefined}>
        <span className="transfer-queue-fill" style={{ width: `${percent}%` }} />
      </div>
      <div className="transfer-queue-telemetry font-mono-tabular">
        <span>{telemetry}</span>
        {item.status === 'active' && item.speedBps > 0 && <span>{formatTransferSpeed(item.speedBps)}</span>}
        {item.status === 'queued' && <span>排队中</span>}
        {item.status === 'done' && <span>已完成</span>}
      </div>
      {item.status === 'error' && <div className="transfer-queue-error" data-transfer-error-code={item.errorCode}>
        <span className="transfer-queue-error-message">{displayError}</span>
        {(makeLocalOnly || canRetry) && <div className="transfer-queue-error-actions">
          {makeLocalOnly && <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm"
            className="transfer-queue-action" disabled={pendingAction !== null}
            onClick={() => { void runRowAction('local-only', makeLocalOnly, '切换为仅本地失败，请重试'); }}>
            {pendingAction === 'local-only' ? '处理中…' : '改为仅本地'}
          </LiquidPillButton>}
          {canRetry && <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" className="transfer-queue-action"
            disabled={!item.retry || pendingAction !== null}
            onClick={() => { void runRowAction('retry', item.retry, '重试失败，请稍后再试'); }}>
            {pendingAction === 'retry' ? '重试中…' : '重试'}
          </LiquidPillButton>}
        </div>}
        {actionError && <p className="transfer-queue-action-error" role="alert">{actionError}</p>}
      </div>}
    </>}
  </li>;
}

export function TransferStatusPill({ pdfOpenError, syncStatus, syncDiagnostic, syncProgress, onSync, onCancelSync }: TransferStatusPillProps) {
  const display = useSyncDisplay();
  syncStatus ??= display.status;
  syncDiagnostic ??= display.diagnostic;
  syncProgress ??= display.progress;
  const syncEnabled = useInkStore((state) => state.workspaceSettings.syncEnabled);
  const offline = useSyncExternalStore(subscribeToNetwork, isOffline, () => false);
  const syncingDocument = useInkStore((state) => state.documents.some((doc) => doc.syncState === 'syncing'));
  const items = useTransferStore((state) => state.items);
  const lastSyncedAt = useTransferStore((state) => state.lastSyncedAt);
  const justSyncedUntil = useTransferStore((state) => state.justSyncedUntil);
  const clearJustSynced = useTransferStore((state) => state.clearJustSynced);
  const [open, setOpen] = useState(false);
  const [diagnosticOpen, setDiagnosticOpen] = useState(false);
  useNativeWebPaneOverlayFreeze(open);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const titleId = useId();

  const { queue, activeCount, errorCount, completed, activeItem } = useMemo(() => {
    const queue = Object.values(items).sort((a, b) =>
      statusOrder[a.status] - statusOrder[b.status] || b.startedAt - a.startedAt || b.updatedAt - a.updatedAt);
    const active = queue.filter((item) => statusOrder[item.status] === statusOrder.active);
    const activeItem = active.find((item) => item.direction === 'upload')
      ?? active.find((item) => !item.backgroundCache && item.channel !== 'range')
      ?? active[0];
    return {
      queue,
      activeCount: active.length,
      errorCount: queue.filter((item) => item.status === 'error').length,
      completed: queue.filter((item) => item.status === 'done'),
      activeItem,
    };
  }, [items]);
  const visible = Boolean(pdfOpenError) || syncEnabled || queue.length > 0;

  useEffect(() => {
    if (justSyncedUntil === null) return;
    const timer = window.setTimeout(() => {
      if (useTransferStore.getState().justSyncedUntil === justSyncedUntil) clearJustSynced();
    }, Math.max(0, justSyncedUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [justSyncedUntil, clearJustSynced]);

  useEffect(() => {
    if (!open) return;
    if (!visible) {
      setOpen(false);
      return;
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open, visible]);

  if (!visible) return null;

  const failed = syncProgress?.stage === 'failed' || syncProgress?.aborted
    || syncErrorPrefixes.some((prefix) => syncStatus?.startsWith(prefix));
  const syncing = syncingDocument || syncStatus?.startsWith('正在同步')
    || Boolean(syncProgress && !['idle', 'done', 'pending'].includes(syncProgress.stage) && !failed);
  const conflictBlocked = syncProgress?.conflictBlocked;
  const settled = failed || syncProgress?.stage === 'done';
  const showBatch = settled || syncProgress?.stage === 'push';
  const showPage = settled || syncProgress?.stage === 'pull' || syncProgress?.stage === 'apply';
  const syncEntries = syncProgress && !(pdfOpenError && syncProgress.stage === 'done') ? [
    syncProgress.stageLabel,
    showBatch && syncProgress.batchCount !== undefined ? `批次 ${syncProgress.batchIndex ?? 0}/${syncProgress.batchCount}` : '',
    showBatch && syncProgress.opsTotal !== undefined ? `条 ${syncProgress.opsProcessed ?? 0}/${syncProgress.opsTotal}` : '',
    showPage && syncProgress.page !== undefined ? `第 ${syncProgress.page} 页 · ${syncProgress.pageOps ?? 0} 条` : '',
    syncProgress.reason,
    conflictBlocked ? '409 冲突 · 已阻断推送' : '',
    syncing && syncProgress.elapsedSeconds !== undefined ? `已耗时 ${syncProgress.elapsedSeconds} 秒` : '',
    `重试次数 ${syncProgress.retries}`,
  ].filter(Boolean).join(' · ') : undefined;
  const lastSyncText = lastSyncedAt === null ? '尚未同步' : `上次同步 ${new Date(lastSyncedAt).toLocaleString()}`;
  let state: 'active' | 'error' | 'syncing' | 'synced' | 'idle' = 'idle';
  let tone: 'upload' | 'cache' | undefined;
  let Icon = Cloud;
  let label = '';
  let bytes = '';
  let percent = 0;
  let title = lastSyncedAt === null ? lastSyncText : `云端已最新 · ${lastSyncText}`;
  let summary = !syncEnabled ? '同步已关闭' : lastSyncedAt === null ? '暂无传输' : '云端已最新';

  if (pdfOpenError) {
    state = 'error';
    Icon = AlertCircle;
    label = summary = 'PDF 无法打开';
    title = pdfOpenError.message;
  } else if (activeItem) {
    state = 'active';
    percent = transferPercent(activeItem);
    label = `${percent}%`;
    bytes = transferBytes(activeItem);
    Icon = activeItem.channel === 'range' || activeItem.channel === 'direct' ? Cloud : ArrowDown;
    if (activeItem.direction === 'upload') {
      tone = 'upload';
      Icon = ArrowUp;
    } else if (activeItem.backgroundCache || activeItem.channel === 'range') {
      tone = 'cache';
      label = `缓存中 ${label}`;
      bytes = '';
    }
    title = `${transferDisplayName(activeItem.name)} · ${label}${bytes ? ` · ${bytes}` : ''}`;
    summary = `${activeCount} 项进行中`;
  } else if (errorCount > 0 || failed || (conflictBlocked && !syncing) || (offline && syncEnabled)) {
    state = 'error';
    Icon = AlertCircle;
    label = errorCount > 0 ? '传输失败' : conflictBlocked ? '同步冲突' : failed ? '同步异常' : '离线';
    title = errorCount > 0 || label === '离线' ? label : syncStatus ?? label;
    summary = errorCount > 0 ? `${errorCount} 项失败` : label;
  } else if (syncing) {
    state = 'syncing';
    Icon = ArrowUp;
    const stageText = syncProgress ? formatSyncStage(syncProgress) : syncStatus?.replace(/^正在同步 · /, '') ?? '同步中';
    title = syncStatus ?? stageText;
    label = stageText;
    summary = syncProgress ? '同步中' : stageText;
  } else if (syncStatus?.endsWith('待上传')) {
    Icon = ArrowUp;
    title = summary = syncStatus;
  } else if (justSyncedUntil !== null && Date.now() < justSyncedUntil) {
    state = 'synced';
    Icon = Check;
    title = label = '已同步';
  }
  if (state === 'idle') label = summary;
  if (syncEntries && !pdfOpenError) {
    const isSyncSummary = state === 'syncing' || (state === 'error' && errorCount === 0);
    title = isSyncSummary && label !== '离线' ? syncEntries : `${title} · ${syncEntries}`;
  }
  if (!label) label = summary;

  const syncIssue = failed || conflictBlocked;
  const syncFeedback = syncEntries && <div className="transfer-queue-details transfer-queue-sync-progress" role="status">{syncEntries}</div>;
  const syncIssueActions = syncIssue && <>
    {Boolean(syncDiagnostic?.length) && <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" className="transfer-queue-action"
      aria-expanded={diagnosticOpen} onClick={() => setDiagnosticOpen((value) => !value)}>查看详情</LiquidPillButton>}
    <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" className="transfer-queue-action"
      disabled={!onSync || syncing} onClick={onSync}>重试</LiquidPillButton>
  </>;
  const diagnostic = syncIssue && diagnosticOpen && <div className="transfer-queue-details" aria-label="同步诊断详情">
    {syncDiagnostic?.map((entry) => <span key={entry}>{entry}</span>)}
  </div>;
  const cancel = syncing && onCancelSync && <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm"
    className="transfer-queue-action" onClick={onCancelSync}>取消同步</LiquidPillButton>;
  const syncDetails = <span>{lastSyncText}</span>;

  return <div className="ink-popover transfer-pill-anchor" ref={anchor}>
    <button ref={trigger} type="button" className="lg-control transfer-pill dynamic-status-pill" data-transfer-pill data-transfer-state={state}
      data-transfer-tone={tone} data-transfer-channel={activeItem?.channel} title={title} aria-label={`${queueTitle} · ${title}`}
      aria-expanded={open} aria-controls={open ? popoverId : undefined} onClick={() => setOpen(!open)}>
      <span className="lg-refract-backdrop" data-refract-bucket="pill-sm" aria-hidden="true" />
      {state !== 'idle' && <svg className="transfer-pill-ring" width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <g transform="rotate(-90 16 16)">
          {state === 'active' && <circle cx="16" cy="16" r={transferRingRadius} strokeWidth="1.75" stroke="var(--lg-track-bg)" />}
          <circle className="transfer-pill-ring-value" cx="16" cy="16" r={transferRingRadius}
            stroke="currentColor" strokeWidth={state === 'syncing' ? 1.5 : 1.75} strokeLinecap="round"
            strokeDasharray={state === 'active' ? transferRingLength : state === 'syncing' ? `15 ${transferRingLength - 15}` : undefined}
            strokeDashoffset={state === 'active' ? transferRingLength * (1 - percent / 100) : undefined}
            opacity={state === 'active' && percent === 0 ? 0 : undefined} />
        </g>
      </svg>}
      <Icon className="transfer-pill-icon" size={14} strokeWidth={1.5} aria-hidden="true" />
      {state === 'error' && <span className="transfer-pill-error-dot" aria-hidden="true" />}
      <span className="sr-only">{label}{bytes ? ` · ${bytes}` : ''}{state !== 'active' && title !== label ? ` · ${title}` : ''}</span>
    </button>
    {open && <LiquidSurface tier="control" bucket="lg-refract-card" id={popoverId}
      className="ink-popover-panel ink-popover-end transfer-queue-panel lg-popover-glass"
      role="group" aria-labelledby={titleId} data-transfer-popover>
      <div className="transfer-queue-header">
        <h2 id={titleId}>{queueTitle}</h2>
        <span className="transfer-queue-summary" role="status">{summary}</span>
      </div>
      {pdfOpenError && <p className="transfer-queue-empty-error" role="alert">{pdfOpenError.message}</p>}
      {queue.length > 0 ? <>
        <div className="transfer-queue-actions">
          {completed.length > 0 && <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" className="transfer-queue-action" onClick={() => {
            const { items: currentItems, removeTransfer } = useTransferStore.getState();
            for (const item of completed) {
              if (currentItems[item.id]?.status === 'done') removeTransfer(item.id);
            }
          }}>清除已完成</LiquidPillButton>}
          <SyncButton onSync={onSync} />
          {cancel}
          {syncIssueActions}
        </div>
        {syncFeedback}
        {diagnostic}
        <div className="transfer-queue-details">{!syncProgress && (!pdfOpenError || failed || syncing) && syncStatus && syncStatus !== lastSyncText && !(lastSyncedAt !== null && syncStatus === '尚未同步') && <span>{syncStatus}</span>}{syncDetails}</div>
        <ul className="transfer-queue-list" tabIndex={0} aria-label="传输记录">
          {queue.map((item) => <TransferRow key={item.id} item={item} pdfOpenError={pdfOpenError} />)}
        </ul>
      </> : <div className="transfer-queue-empty">
        {syncFeedback}
        {!syncProgress && (failed || syncing) && <p className="transfer-queue-empty-error">{syncStatus}</p>}
        {diagnostic}
        <div className="transfer-queue-details">{syncDetails}</div>
        <div className="transfer-queue-actions">
          {syncIssueActions}
          {cancel}
          <SyncButton onSync={onSync} />
        </div>
      </div>}
      <SyncPanel onResync={onSync} />
    </LiquidSurface>}
  </div>;
}
