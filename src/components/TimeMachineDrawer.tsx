import { ChevronRight, History, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useInkStore } from '../store/useInkStore';
import { AUTO_SNAPSHOT_MAX_COUNT, captureWorkspaceSnapshot, deleteWorkspaceSnapshot, formatSnapshotSummary } from '../store/timeMachine';
import type { RestoreProgress } from '../store/timeMachine';
import type { InkDocument, WorkspaceSnapshotEntry } from '../types/ink';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { useNativeDialogFocus } from '../ui/glass/useNativeDialogFocus';
import { useNativeWebPaneOverlayFreeze } from '../web/nativePaneOverlayFreeze';
import './timeMachine.css';

interface TimeMachineDrawerProps {
  doc: InkDocument;
  onClose(): void;
  onRestore(snapshotId: string): void;
  restoring: boolean;
  restoreStatus?: TimeMachineRestoreStatus | null;
  onCancelRestore?(): void;
}

export type TimeMachineRestoreStatus =
  | { kind: 'running'; progress?: RestoreProgress; cancelling: boolean }
  | { kind: 'success' | 'cancelled' | 'failed'; message: string };

const restoreCategories: Record<RestoreProgress['collection'], string> = {
  documents: '文档', strokes: '笔迹', notes: '笔记', clips: '摘录', images: '图片', docRefs: '文献卡', pageFrames: 'PDF 页框', spatialLinks: '关联',
};

export function TimeMachineRestoreFeedback({ status, onCancel }: {
  status?: TimeMachineRestoreStatus | null;
  onCancel?(): void;
}) {
  if (!status) return null;
  if (status.kind !== 'running') {
    return <p className="tm-restore-feedback" role={status.kind === 'failed' ? 'alert' : 'status'}>{status.message}</p>;
  }
  const progress = status.progress;
  return <div className="tm-restore-feedback">
    <span role="status">
      {status.cancelling ? '正在取消恢复…' : progress ? '正在恢复' : '正在准备恢复…'}
      {progress && ` · ${restoreCategories[progress.collection]} ${progress.processed}/${progress.total}`}
    </span>
    <LiquidPillButton variant="subtle" size="sm" onClick={onCancel} disabled={status.cancelling}>取消恢复</LiquidPillButton>
  </div>;
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function formatHHMM(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function TimeMachineDrawer({ doc, onClose, onRestore, restoring, restoreStatus, onCancelRestore }: TimeMachineDrawerProps) {
  useNativeWebPaneOverlayFreeze(true);
  const allSnapshots = useInkStore((s) => s.workspaceSnapshots);
  const snapshots = useMemo(() => allSnapshots
    .filter((snap) => snap.workspaceId === doc.id)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)), [allSnapshots, doc.id]);
  const manualSnapshots = snapshots.filter((snap) => snap.kind === 'manual');
  const autoSnapshots = snapshots.filter((snap) => snap.kind !== 'manual');
  const preview = useInkStore((s) => s.timeMachinePreview?.workspaceId === doc.id ? s.timeMachinePreview : null);
  const { enterTimeMachinePreview, refreshWorkspaceSnapshots } = useInkStore.getState();
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [autoExpandedOverride, setAutoExpandedOverride] = useState<boolean>();
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const drawerTitleId = useId();
  const milestoneTitleId = useId();
  const autoListId = useId();
  const autoExpanded = autoExpandedOverride ?? (manualSnapshots.length === 0 || autoSnapshots.length <= 3);
  const showTeaser = autoExpandedOverride === undefined && !autoExpanded;

  useNativeDialogFocus(dialogRef, {
    onFallbackEscape: () => {
      if (!restoring) onClose();
    },
  });

  useEffect(() => {
    void refreshWorkspaceSnapshots(doc.id).catch(() => setError('无法加载快照'));
  }, [doc.id, refreshWorkspaceSnapshots]);

  async function handleSave() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      await captureWorkspaceSnapshot(doc.id, 'manual', label.trim() || undefined);
      await refreshWorkspaceSnapshots(doc.id);
      setLabel('');
    } catch {
      setError('无法保存命名快照');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(snapshotId: string) {
    setError('');
    try {
      await deleteWorkspaceSnapshot(snapshotId);
      if (useInkStore.getState().timeMachinePreview?.snapshot.id === snapshotId) {
        useInkStore.getState().exitTimeMachinePreview();
      }
      await refreshWorkspaceSnapshots(doc.id);
    } catch {
      setError('无法删除快照');
    }
  }

  async function handlePreview(snapshot: WorkspaceSnapshotEntry) {
    setError('');
    try {
      await enterTimeMachinePreview(snapshot);
    } catch (problem) {
      setError(problem instanceof Error ? `无法预览快照 · ${problem.message}` : '无法预览快照');
    }
  }

  function renderSnapshot(snap: WorkspaceSnapshotEntry) {
    const isActive = preview?.snapshot.id === snap.id;
    const delta = snap.summary && formatSnapshotSummary(snap.summary);
    const changes = delta && delta !== '无变化' ? delta.split(' · ') : [];
    const manual = snap.kind === 'manual';
    return <li key={snap.id} className={manual ? 'tm-milestone-card' : 'tm-auto-row'} data-active={isActive}>
      <button type="button" className="tm-snapshot-preview" aria-label={`预览 ${snap.label}`} aria-pressed={isActive} disabled={restoring}
        onClick={() => void handlePreview(snap)}>
        <span className="tm-snapshot-marker" data-kind={snap.kind} aria-hidden="true" />
        <span className="tm-snapshot-body">
          <span className="tm-snapshot-top">
            <span className="tm-snapshot-label" title={snap.label}>{snap.label}</span>
            {!manual && <span className="tm-kind-pill" data-kind={snap.kind}>{snap.kind === 'safety' ? '安全保底' : '自动'}</span>}
          </span>
          <span className="tm-snapshot-meta">
            <span>{relativeTime(snap.createdAt)}</span><span>·</span><span>{formatHHMM(snap.createdAt)}</span>
          </span>
          {changes.length > 0 && <span className="tm-snapshot-delta" title={delta}>
            {changes.map((change) => <span key={change} data-tone={change.startsWith('+') ? 'added' : 'removed'}>{change}</span>)}
          </span>}
        </span>
      </button>
      <div className="tm-snapshot-actions">
        {manual && <>
          {isActive && <span className="tm-active-preview">预览中</span>}
          <LiquidPillButton variant="subtle" size="sm" disabled={restoring} aria-label={`恢复整个工作区到 ${snap.label}`}
            onClick={() => onRestore(snap.id)}>恢复</LiquidPillButton>
        </>}
        <button type="button" className="tm-snapshot-delete" aria-label={`删除 ${snap.label}`} disabled={restoring} onClick={() => void handleDelete(snap.id)}>
          <X size={12} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
    </li>;
  }

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      className="tm-drawer lg-modal"
      data-dial-zone="time-machine"
      aria-label="版本时光机"
      aria-labelledby={drawerTitleId}
      aria-modal="true"
      onCancel={(event) => {
        event.preventDefault();
        if (!restoring) onClose();
      }}
      onClick={(event) => {
        if (restoring || event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left
          || event.clientX > rect.right
          || event.clientY < rect.top
          || event.clientY > rect.bottom
        ) {
          onClose();
        }
      }}
    >
      <span className="lg-refract-backdrop" data-refract-bucket="sidebar" aria-hidden="true" />
      <div className="tm-drawer-header">
        <History size={16} strokeWidth={1.5} aria-hidden="true" className="tm-header-icon" />
        <div className="tm-drawer-title">
          <h2 id={drawerTitleId} className="tm-drawer-title-main">版本时光机</h2>
          <span className="tm-drawer-title-sub">{doc.title}</span>
        </div>
        <button type="button" className="ink-dialog-close-btn" aria-label="关闭时光机" disabled={restoring} onClick={onClose}>
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>

        <form className="tm-save-bar" onSubmit={(e) => { e.preventDefault(); void handleSave(); }}>
          <input className="tm-save-input ink-glass-input" aria-label="里程碑名称" placeholder="输入里程碑名称，如「推完麦克斯韦速率分布」…"
            value={label} onChange={(e) => setLabel(e.currentTarget.value)} />
          <LiquidPillButton type="submit" variant="prominent" size="sm" disabled={saving || restoring}>保存命名快照</LiquidPillButton>
        </form>
        {error && <p className="tm-drawer-error" role="alert">{error}</p>}

        <div className="tm-timeline">
          <section className="tm-milestones" aria-labelledby={milestoneTitleId}>
            <div className="tm-section-heading">
              <h2 className="apple-group-caption" id={milestoneTitleId}>命名里程碑</h2>
              <span className="tm-permanent-pill">云端硬盘永久保留</span>
              {manualSnapshots.length > 0 && <span className="tm-count-badge">{manualSnapshots.length}</span>}
            </div>
            <TimeMachineRestoreFeedback status={restoreStatus} onCancel={onCancelRestore} />
            {manualSnapshots.length === 0
              ? <p className="tm-milestone-empty apple-inset-card">尚无命名里程碑，可在重要节点手动保存</p>
              : <ul className="tm-milestone-list" role="list">{manualSnapshots.map(renderSnapshot)}</ul>}
          </section>

          <section className="tm-auto-section" aria-label="自动备份">
            <button type="button" className="tm-auto-heading" aria-expanded={autoExpanded} aria-controls={autoListId}
              onClick={() => setAutoExpandedOverride(!autoExpanded)}>
              <ChevronRight className="tm-auto-chevron" size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>{`自动备份 · ${autoSnapshots.length} / ${AUTO_SNAPSHOT_MAX_COUNT}`}</span>
            </button>
            <div className="tm-auto-content" id={autoListId} hidden={!autoExpanded}>
              {autoExpanded && (autoSnapshots.length > 0
                ? <ul className="tm-auto-list" role="list">{autoSnapshots.map(renderSnapshot)}</ul>
                : <p className="tm-auto-empty">还没有自动备份</p>)}
            </div>
            {showTeaser && <div className="tm-auto-content">
              <ul className="tm-auto-list" role="list">{autoSnapshots.slice(0, 3).map(renderSnapshot)}</ul>
              <button type="button" className="tm-show-all-btn" onClick={() => setAutoExpandedOverride(true)}>
                {`展开全部 ${autoSnapshots.length} 条自动备份`}
              </button>
            </div>}
          </section>
        </div>
        <footer className="tm-drawer-footer">{`自动快照仅存本机 · 滚动保留最近 ${AUTO_SNAPSHOT_MAX_COUNT} 版`}</footer>
    </dialog>
  );
}
