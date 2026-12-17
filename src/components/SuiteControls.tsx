import { AppWindow, CircleUserRound, Grid3X3, LogOut, RefreshCw, Settings } from 'lucide-react';
import { useEffect, useState } from 'react';
import { suiteConfig } from '../config/suiteConfig';
import { useInkStore } from '../store/useInkStore';
import { clearActiveSuiteProfile, isAccountAvatar, useActiveSuiteProfile } from '../sync/ssoClient';
import { createSyncClient, SyncHttpError } from '../sync/syncClient';
import { useSyncDisplay } from '../sync/syncDisplay';
import { Popover } from './Popover';

const triggerClass = 'inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-full px-1.5 text-[12px] font-medium whitespace-nowrap text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--lg-well-hover)] hover:text-[var(--ink-text-primary)] aria-expanded:bg-[var(--lg-well-hover)] aria-expanded:text-[var(--ink-text-primary)]';
const menuItemClass = 'flex min-h-8 items-center gap-2 rounded-full px-3 py-1.5 text-left text-[12px] text-[var(--ink-text-primary)] transition-colors hover:bg-[var(--lg-well-hover)] focus-visible:bg-[var(--lg-well-hover)]';
const menuButtonClass = `${menuItemClass} disabled:opacity-40 disabled:hover:bg-transparent`;

export function AppSwitcher({ align = 'start' }: { align?: 'start' | 'end' }) {
  if (!suiteConfig.enabled) return null;
  return <Popover label={suiteConfig.suiteName ?? '应用切换'} triggerClassName={triggerClass} align={align}
    trigger={<Grid3X3 size={15} strokeWidth={1.5} aria-hidden="true" />}>
    <div className="grid w-48 max-w-[calc(100vw-40px)] gap-0.5">
      {suiteConfig.apps.map((app) => <a key={app.id} href={app.url} className={`${menuItemClass} no-underline`}>
        {app.icon ? <img src={app.icon} width={15} height={15} alt="" className="shrink-0 rounded-[3px]" />
          : <AppWindow size={15} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />}
        <span className="min-w-0 break-words">{app.label}</span>
      </a>)}
      {suiteConfig.apps.length === 0 && <span className="px-3 py-1.5 text-[12px] text-[var(--ink-text-secondary)]">暂无应用</span>}
    </div>
  </Popover>;
}

function Avatar({ name, url, serverUrl, token }: { name: string; url?: string; serverUrl: string; token: string }) {
  const [failed, setFailed] = useState(false);
  const [source, setSource] = useState<string>();
  const authenticated = url && isAccountAvatar(url, suiteConfig, serverUrl);
  useEffect(() => {
    if (!url || !authenticated) return;
    const controller = new AbortController();
    let localUrl: string | undefined;
    void fetch(url, { headers: { Authorization: `Bearer ${token}` }, credentials: 'omit', redirect: 'error',
      referrerPolicy: 'no-referrer', signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error();
      const image = await response.blob();
      if (controller.signal.aborted) return;
      localUrl = URL.createObjectURL(image);
      setSource(localUrl);
    }).catch(() => { if (!controller.signal.aborted) setSource(url); });
    return () => {
      controller.abort();
      if (localUrl) URL.revokeObjectURL(localUrl);
    };
  }, [authenticated, token, url]);
  const src = authenticated ? source : url;
  const initials = Array.from(name)[0].toUpperCase();
  return <span aria-hidden="true" className="flex size-[22px] shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#007AFF]/10 text-[10px] font-semibold text-[#007AFF] dark:bg-[#0A84FF]/15 dark:text-[#0A84FF]">
    {src && !failed ? <img src={src} alt="" className="h-full w-full object-cover" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : initials}
  </span>;
}

export function AccountBadge({ onCloudAuth, onSettings, onSync, syncStatus }: {
  onCloudAuth(): void; onSettings?(): void; onSync?(): void; syncStatus?: string;
}) {
  const { authToken, syncEnabled, serverUrl, accountId } = useInkStore((state) => state.workspaceSettings);
  const profile = useActiveSuiteProfile();
  const display = useSyncDisplay();
  syncStatus ??= display.status;
  const [logoutMessage, setLogoutMessage] = useState('');
  const cloud = suiteConfig.cloud;
  if (!cloud?.enabled && !syncEnabled) return null;

  function logout() {
    clearActiveSuiteProfile();
    useInkStore.getState().setWorkspaceSettings({ authToken: '', accountId: undefined, syncEnabled: Boolean(cloud?.enabled && cloud.requireLogin) });
    // The local session ends even when the server is offline or the token has expired.
    if (serverUrl.trim()) {
      void Promise.resolve().then(() => createSyncClient({ serverUrl, authToken }).logout()).catch((error: unknown) => {
        if (!(error instanceof SyncHttpError) || error.status !== 401) setLogoutMessage('已退出本机，未能注销服务器会话');
      });
    }
  }

  if (!authToken) return <button type="button" className={triggerClass} title={logoutMessage || '登录云端'} aria-label="登录云端" onClick={onCloudAuth}>
    <CircleUserRound size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
    <span className="hidden sm:inline">登录云端</span>
  </button>;

  const name = profile?.name || profile?.username || '我的账户';
  return <Popover label={name} triggerClassName={triggerClass} align="end" closeOnSelect trigger={<>
    <Avatar key={`${accountId}:${profile?.avatarUrl}`} name={name} url={profile?.avatarUrl} serverUrl={serverUrl} token={authToken} />
    <span className="hidden max-w-[92px] truncate lg:inline">{name}</span>
  </>}>
    <div className="grid w-44 max-w-[calc(100vw-40px)] gap-0.5">
      <div className="mb-1 grid gap-0.5 border-b-[0.5px] border-[var(--set-divider)] px-3 pt-1 pb-2">
        <span className="break-words text-[12px] font-semibold">{name}</span>
        <span className="break-words text-[11px] text-[var(--ink-text-secondary)]" role="status">{syncEnabled ? syncStatus || '尚未同步' : '同步已关闭'}</span>
      </div>
      <button type="button" data-menu-item className={menuButtonClass} onClick={onSync} disabled={!onSync || !syncEnabled || !serverUrl.trim()}>
        <RefreshCw size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />立即同步
      </button>
      {onSettings && <button type="button" data-menu-item className={menuButtonClass} onClick={onSettings}>
        <Settings size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />设置
      </button>}
      <div role="separator" className="mx-3 my-1 border-t-[0.5px] border-[var(--set-divider)]" />
      <button type="button" data-menu-item className={menuButtonClass} onClick={logout}>
        <LogOut size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />退出登录
      </button>
    </div>
  </Popover>;
}
