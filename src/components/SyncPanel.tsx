import { AlertCircle, Check, Download, GitMerge, LogOut, RefreshCw, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { getLocalDb } from '../services/localDataService';
import { useInkStore } from '../store/useInkStore';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import {
  buildDiagnosticPackage,
  diagnosticFileName,
  listDeviceRecords,
  registerLocalDevice,
  subscribeDeviceRecords,
  type DeviceSyncRecord,
  type DeviceSyncStatus,
  type DiagnosticPackage,
} from '../services/syncService';
import './transferStatusPill.css';
import { requestAccountLogout } from './LogoutConfirmModals';
import { LifeosAccountLink } from './SuiteControls';

const statusLabels: Record<DeviceSyncStatus, string> = {
  idle: '空闲',
  syncing: '同步中',
  offline: '离线',
  error: '失败',
  conflict: '冲突',
};

const statusIcons = {
  idle: Check,
  syncing: RefreshCw,
  offline: WifiOff,
  error: AlertCircle,
  conflict: GitMerge,
} satisfies Record<DeviceSyncStatus, typeof Check>;

interface SyncPanelProps {
  /** 手动重同步：绕过退避立即 flush（由既有同步流程执行实际推送） */
  onResync?: () => void;
  /** 导出诊断包；缺省时走浏览器默认下载。可注入以便单测断言 */
  onExportDiagnostics?: (pkg: DiagnosticPackage, fileName: string) => void;
}

function shortId(deviceId: string): string {
  return deviceId.length > 8 ? `${deviceId.slice(0, 8)}…` : deviceId;
}

function formatTime(timestamp: number | null): string {
  if (timestamp === null) return '从未成功';
  return new Date(timestamp).toLocaleString();
}

function DeviceRow({ record }: { record: DeviceSyncRecord }) {
  const StatusIcon = statusIcons[record.status];
  const statusLabel = record.status === 'idle' && record.lastSuccessAt !== null ? '已同步' : statusLabels[record.status];
  return <li className="sync-panel-row" data-device-status={record.status} data-device-local={record.isLocal}>
    <div className="sync-panel-row-heading">
      <span className="sync-panel-device">
        <span className="sync-panel-platform">{record.platform}</span>
        <span className="sync-panel-id font-mono-tabular" title={record.deviceId}>{shortId(record.deviceId)}</span>
        {record.isLocal && <span className="sync-panel-local-badge">本机</span>}
      </span>
      <span className="sync-panel-status" data-status={record.status} role="status">
        <StatusIcon size={12} strokeWidth={1.5} aria-hidden="true" />
        <span>{statusLabel}</span>
      </span>
    </div>
    <div className="sync-panel-meta font-mono-tabular">
      <span>上次成功：{formatTime(record.lastSuccessAt)}</span>
      <span>待推 {record.pendingCount} 条 · 重试 {record.retries} 次</span>
    </div>
    {record.failureReason && <div className="sync-panel-reason" role="alert">
      <span>失败原因：{record.failureReason}</span>
    </div>}
  </li>;
}

function defaultDownload(pkg: DiagnosticPackage, fileName: string): void {
  const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function SyncPanel({ onResync, onExportDiagnostics }: SyncPanelProps) {
  const [records, setRecords] = useState<DeviceSyncRecord[]>([]);
  const signedIn = useInkStore((state) => Boolean(state.workspaceSettings.authToken));

  useEffect(() => {
    let mounted = true;
    const unsubscribe = subscribeDeviceRecords(() => setRecords(listDeviceRecords()));
    setRecords(listDeviceRecords());
    void registerLocalDevice(getLocalDb().kv)
      .then(() => { if (mounted) setRecords(listDeviceRecords()); })
      .catch(() => { /* 持久化不可用时静默退化为仅内存记录 */ });
    return () => { mounted = false; unsubscribe(); };
  }, []);

  const exportDiagnostics = () => {
    const pkg = buildDiagnosticPackage({ records: listDeviceRecords() });
    const fileName = diagnosticFileName(pkg.generatedAt);
    if (onExportDiagnostics) onExportDiagnostics(pkg, fileName);
    else defaultDownload(pkg, fileName);
  };

  return <section className="sync-panel" aria-label="设备同步状态">
    <div className="sync-panel-header">
      <h3>设备同步</h3>
      <span className="sync-panel-count font-mono-tabular">{records.length} 台设备</span>
    </div>
    <ul className="sync-panel-list">
      {records.map((record) => <DeviceRow key={record.deviceId} record={record} />)}
    </ul>
    <div className="sync-panel-actions">
      <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" disabled={!onResync} onClick={onResync}>
        <RefreshCw size={12} strokeWidth={1.5} aria-hidden="true" />重同步
      </LiquidPillButton>
      <LiquidPillButton size="sm" variant="subtle" bucket="lg-refract-pill-sm" onClick={exportDiagnostics}>
        <Download size={12} strokeWidth={1.5} aria-hidden="true" />导出诊断包
      </LiquidPillButton>
      <LifeosAccountLink className="sync-panel-account-link" />
      {signedIn && <LiquidPillButton size="sm" variant="danger" onClick={requestAccountLogout}>
        <LogOut size={12} strokeWidth={1.5} aria-hidden="true" />退出登录
      </LiquidPillButton>}
    </div>
  </section>;
}
