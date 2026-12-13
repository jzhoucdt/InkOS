import type { SyncProgress, SyncStage } from './syncClient';

export interface SyncProgressState extends SyncProgress {
  stageLabel: string;
  elapsedSeconds?: number;
  reason?: string;
  retries: number;
  conflictBlocked: boolean;
  aborted: boolean;
}

export const syncStageLabels: Record<SyncStage, string> = {
  idle: '空闲', flush: '刷新本地数据', lock: '等待其他标签页',
  push: '推送', pull: '拉取', apply: '应用',
  snapshot: '上传快照',
  workspace: '正在下载工作区内容', pending: '待上传',
  done: '已完成', failed: '失败', aborted: '已取消',
};

export function formatSyncStage(progress: SyncProgress): string {
  const label = syncStageLabels[progress.stage];
  switch (progress.stage) {
    case 'push': return `${label} ${progress.batchIndex ?? 0}/${progress.batchCount ?? 0} 批 · ${progress.opsProcessed ?? 0}/${progress.opsTotal ?? 0} 条`;
    case 'pull': return `${label}第 ${progress.page ?? 0} 页 · ${progress.pageOps ?? 0} 条`;
    case 'apply': return `${label}第 ${progress.page ?? 0} 页`;
    default: return label;
  }
}
