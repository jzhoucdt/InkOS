import type { SyncProgressState } from '../sync/syncProgress';
import type { WorkspaceSettings } from '../types/ink';

type WelcomeSyncSettings = Pick<WorkspaceSettings, 'syncEnabled'> & {
  syncMode?: WorkspaceSettings['syncMode'];
  serverUrl?: string;
  officialServerUrl?: string;
  origin?: string;
  isInitialCloudHydrating?: boolean;
  syncStatus?: string;
};

function comparableServerUrl(value: string, origin?: string): string {
  try { return new URL(value.trim(), origin).href.replace(/\/+$/, ''); }
  catch { return value.trim().replace(/\/+$/, ''); }
}

export function resolveLibraryWelcomeState({ syncEnabled, syncMode, isInitialCloudHydrating,
  serverUrl, officialServerUrl, origin, syncStatus }: WelcomeSyncSettings) {
  if (!syncEnabled) return 'local';
  if (isInitialCloudHydrating) return 'hydrating';
  if (syncMode === 'self-hosted') return 'self-hosted';
  if (/^正在同步(?:\s|·|$)/.test(syncStatus ?? '') || /^syncing(?:\s|·|$)/i.test(syncStatus ?? '')) return 'hydrating';
  if (officialServerUrl?.trim() && serverUrl?.trim()) {
    return comparableServerUrl(serverUrl, origin) === comparableServerUrl(officialServerUrl, origin) ? 'cloud' : 'self-hosted';
  }
  return syncMode === 'cloud' ? 'cloud' : 'self-hosted';
}

export function resolveLibraryWelcomeLocale(language: string): 'zh' | 'en' {
  return /^en\b/i.test(language.trim()) ? 'en' : 'zh';
}

export const libraryWelcomeCopy = {
  zh: {
    discovery: '需要多端同步、多人实时协作，或连接 AI 助手？', discoveryAction: '配置同步与 AI →',
    label: '欢迎', dismiss: '关闭欢迎', create: '新建工作区', import: '导入 PDF / 文件',
    local: '欢迎。你的数据存在本地，第一天就是这样，之后也是。先建一个工作区，或者拖入一份 PDF 随手写点什么——随你。',
    cloud: '欢迎。这里已经接上织野云服务，但画布仍会先落在本机——随时可导出，也能随时退回离线。先建一个工作区，或者拖入一份 PDF 随手写点什么——随你。',
    'self-hosted': '欢迎。你已经连上自己的服务器，画布和资料全归你自己掌控。先建一个工作区，或者拖入一份 PDF 随手写点什么——随你。',
    hydrating: '正在把云端的工作区拉回这台设备，稍等片刻就好……',
  },
  en: {
    discovery: 'Need multi-device sync, live collaboration, or AI assistant integration?', discoveryAction: 'Set up sync & AI →',
    label: 'Welcome', dismiss: 'Dismiss welcome', create: 'New workspace', import: 'Import PDF / files',
    local: "Welcome. Your data lives locally on your device — day one, and every day after. Create a workspace or drop in a PDF whenever you're ready.",
    cloud: 'Welcome. Folven Cloud is connected, and your canvases still land on this device first—export anytime, or step back offline whenever you like. Start a workspace or drop in a PDF.',
    'self-hosted': "Welcome. You're connected to your own server—your canvases and files stay entirely in your hands. Start a workspace or drop in a PDF.",
    hydrating: 'Bringing your workspaces down from the cloud—just a moment…',
  },
};

export function resolveLibrarySidebarStatus(settings: WelcomeSyncSettings & {
  authToken?: string;
  syncProgress?: SyncProgressState;
}, locale: 'zh' | 'en') {
  const english = locale === 'en';
  if (!settings.syncEnabled) return {
    state: 'local', primary: english ? 'Local-only' : '仅本机运行',
    secondary: english ? 'Sync · Collab · AI Assistant →' : '开启同步 · 协作 · AI 助手 →',
  };
  const mode = resolveLibraryWelcomeState({ ...settings, syncStatus: undefined, isInitialCloudHydrating: false });
  const cloud = mode === 'cloud';
  const label = cloud ? english ? 'Folven Cloud' : '织野云' : english ? 'Self-hosted' : '自托管';
  const failed = settings.syncProgress?.stage === 'failed' || /失败|异常|error|failed/i.test(settings.syncStatus ?? '');
  const attention = !settings.authToken?.trim() || settings.syncProgress?.conflictBlocked || settings.syncProgress?.aborted
    || /过期|取消|请输入|attention|expired|cancel/i.test(settings.syncStatus ?? '');
  if (failed || attention) return {
    state: 'attention', primary: english ? `${label} ${failed ? 'sync error' : 'needs attention'}`
      : `${label}${failed ? '同步异常' : '待处理'}`, secondary: undefined,
  };
  const syncing = /^正在同步|^syncing/i.test(settings.syncStatus ?? '') || Boolean(settings.syncProgress
    && !['idle', 'done', 'pending', 'aborted', 'failed'].includes(settings.syncProgress.stage));
  if (syncing) return { state: 'syncing', primary: english ? `Syncing ${label}…` : `${label}同步中…`, secondary: undefined };
  return { state: 'ready', primary: english ? `${label} synced${cloud ? ' · AI ready' : ''}`
    : `${label}已同步${cloud ? ' · AI 助手就绪' : ''}`, secondary: undefined };
}
