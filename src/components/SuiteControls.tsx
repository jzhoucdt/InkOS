import { invoke } from '@tauri-apps/api/core';
import { AppWindow, Check, ChevronDown, CircleUserRound, LogOut, RefreshCw, Settings } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { defaultDaySuiteApp, suiteAppDestination, suiteConfig } from '../config/suiteConfig';
import { useI18n } from '../i18n';
import { isTauriRuntime } from '../runtime/windowManager';
import { useInkStore } from '../store/useInkStore';
import { fetchLifeosIdConfig, isAccountAvatar, isInternalAccountId, lifeosIdPageUrl, refreshActiveSuiteProfile, useActiveSuiteProfile } from '../sync/ssoClient';
import { useSyncDisplay } from '../sync/syncDisplay';
import { BrandMark } from './BrandMark';
import { requestAccountLogout } from './LogoutConfirmModals';
import { Popover } from './Popover';
import { resolveLibraryWelcomeState } from './libraryWelcomeState';
import './suiteControls.css';

const triggerClass = 'inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-full px-1.5 text-[12px] font-medium whitespace-nowrap text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--lg-well-hover)] hover:text-[var(--ink-text-primary)] aria-expanded:bg-[var(--lg-well-hover)] aria-expanded:text-[var(--ink-text-primary)]';
const menuItemClass = 'flex min-h-8 items-center gap-2 rounded-full px-3 py-1.5 text-left text-[12px] text-[var(--ink-text-primary)] transition-colors hover:bg-[var(--lg-well-hover)] focus-visible:bg-[var(--lg-well-hover)]';
const menuButtonClass = `${menuItemClass} disabled:opacity-40 disabled:hover:bg-transparent`;

/** Open the sync settings from every standalone and suite entry point. */
export function openFolvenAccountSettings() {
  window.dispatchEvent(new CustomEvent('folven-open-sync-settings'));
}

export function AppSwitcher({ align = 'start', onSettings }: { align?: 'start' | 'end'; onSettings?(): void }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 12, top: 48 });
  const [launchFailed, setLaunchFailed] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const settings = useInkStore((state) => state.workspaceSettings);
  const { syncEnabled, authToken } = settings;
  const connection = resolveLibraryWelcomeState({ ...settings, officialServerUrl: suiteConfig.cloud?.defaultServerUrl,
    origin: window.location.origin });
  const accountSubtitle = !syncEnabled || !authToken
    ? t('suite.accountSubtitleLocal')
    : connection === 'cloud'
      ? t('suite.accountSubtitleCloud')
      : t('suite.accountSubtitleSelfHosted');
  const day = suiteConfig.apps.find((app) => /^(day|dailyos|folven-day)$/i.test(app.id) || /Folven Day|行板/.test(app.label));
  const additionalApps = suiteConfig.apps.filter((app) => app !== day && !/^(canvas|inkos|folven-canvas)$/i.test(app.id));
  const desktop = isTauriRuntime();
  const localizedDay = {
    ...defaultDaySuiteApp,
    ...day,
    id: 'day',
    label: t('suite.dayName'),
    subtitle: day?.subtitle ?? t('suite.daySubtitle'),
  };
  const apps = [localizedDay, ...additionalApps].flatMap((app) => {
    const destination = suiteAppDestination(app, desktop, locale);
    return destination ? [{ ...app, destination }] : [];
  });
  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) button.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = button.current?.getBoundingClientRect();
      if (!rect) return;
      const width = menu.current?.offsetWidth || Math.min(292, window.innerWidth - 24);
      const left = align === 'end' ? rect.right - width : rect.left;
      setPosition({ left: Math.max(12, Math.min(left, window.innerWidth - width - 12)), top: Math.min(rect.bottom + 8, window.innerHeight - 24) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !button.current?.contains(event.target) && !menu.current?.contains(event.target)) close();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? []);
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', keyboard, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', keyboard, true);
    };
  }, [open]);

  function account() {
    close();
    openFolvenAccountSettings();
    onSettings?.();
  }

  async function launchDesktop(url: string) {
    setLaunchFailed(false);
    try {
      await invoke('open_suite_desktop_url', { url });
      close(true);
    } catch {
      setLaunchFailed(true);
    }
  }

  return <div className="fv-suite-switcher">
    <button ref={button} type="button" className="fv-suite-trigger" aria-label={t('suite.switcherAria')} aria-haspopup="menu"
      aria-controls={open ? id : undefined} aria-expanded={open} onClick={() => { setLaunchFailed(false); setOpen(!open); }}>
      <BrandMark variant="canvas" size={26} />
      <span>{t('app.shortName')}</span><ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
    </button>
    {open && createPortal(<div ref={menu} id={id} role="menu" aria-label={t('suite.menuAria')} className="fv-suite-menu" style={position}>
      <div className="fv-suite-eyebrow">{t('suite.eyebrow')}</div>
      <div className={`fv-suite-apps${apps.length >= 4 ? ' is-grid' : ''}`}>
        <button type="button" role="menuitem" aria-current="page" className="fv-suite-item is-active" onClick={() => close(true)}>
          <span className="fv-suite-app-icon"><BrandMark variant="canvas" size={32} /></span>
          <span className="fv-suite-copy"><span className="fv-suite-label">{t('suite.canvasName')}</span><span className="fv-suite-subtitle">{t('suite.canvasSubtitle')}</span></span>
          <Check className="fv-suite-check" size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
        {apps.map((app) => {
          const isDay = app.id === 'day' || /folven-day-(ceramic|glyph|symbol)/i.test(app.icon ?? '');
          const isFolven = /folven-mark-(ceramic|glyph|symbol)/i.test(app.icon ?? '');
          const iconNode = isDay
            ? <BrandMark variant="day" size={32} />
            : isFolven
              ? <BrandMark variant="folven" size={32} />
              : app.icon
                ? <img src={app.icon} width={34} height={34} alt="" />
                : <AppWindow size={26} strokeWidth={1.5} />;
          const content = <><span className="fv-suite-app-icon">{iconNode}</span>
            <span className="fv-suite-copy"><span className="fv-suite-label">{app.label}</span>{app.subtitle && <span className="fv-suite-subtitle">{app.subtitle}</span>}</span>
            <span className="fv-suite-action">{app.destination.label}</span></>;
          if (app.destination.kind === 'desktop') return <button key={app.id} type="button" role="menuitem" className="fv-suite-item"
            onClick={() => void launchDesktop(app.destination.url)}>{content}</button>;
          return <a key={app.id} role="menuitem" href={app.destination.url} target="_blank" rel="noopener noreferrer"
            className="fv-suite-item" onClick={() => close()}>{content}</a>;
        })}
      </div>
      {launchFailed && <p className="fv-suite-message" role="status">{t('suite.desktopLaunchFailed')}</p>}
      <div className="fv-suite-divider" role="separator" />
      <button type="button" role="menuitem" className="fv-suite-item fv-suite-account" onClick={account}>
        <BrandMark variant="folven" size={28} />
        <span className="fv-suite-copy"><span className="fv-suite-label">{t('suite.idName')}</span>
          <span className="fv-suite-subtitle">{accountSubtitle}</span></span>
      </button>
    </div>, document.body)}
  </div>;
}

export function LifeosAccountLink({ className = menuItemClass }: { className?: string }) {
  const { t } = useI18n();
  const { serverUrl, syncEnabled, authToken, syncMode } = useInkStore((state) => state.workspaceSettings);
  const [href, setHref] = useState<string>();
  useEffect(() => {
    const base = serverUrl.trim();
    if (!base || !syncEnabled || !authToken || syncMode === 'self-hosted') { setHref(undefined); return; }
    const controller = new AbortController();
    setHref(undefined);
    void fetch(`${base.replace(/\/+$/, '')}/api/id/config`, { credentials: 'omit', cache: 'no-store', signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error('Folven ID config unavailable');
      return fetchLifeosIdConfig(base, controller.signal);
    }).then((config) => {
      if (!controller.signal.aborted) setHref(lifeosIdPageUrl(base, config, 'account'));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [serverUrl, syncEnabled, authToken, syncMode]);
  if (syncMode === 'self-hosted') return null;
  if (!href) return null;
  return <a data-menu-item className={className} href={href} target="_blank" rel="noopener noreferrer">
    {t('suite.manageFolvenId')}
  </a>;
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
  return <span aria-hidden="true" className="flex size-[22px] shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--ink-subtle)] text-[10px] font-semibold text-[var(--ink-text-primary)]">
    {src && !failed ? <img src={src} alt="" className="h-full w-full object-cover" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : initials}
  </span>;
}

export function AccountBadge({ onCloudAuth, onSettings, onSync, syncStatus }: {
  onCloudAuth(): void; onSettings?(): void; onSync?(): void; syncStatus?: string;
}) {
  const { t } = useI18n();
  const { authToken, syncEnabled, serverUrl, accountId, syncMode, refreshToken } = useInkStore((state) => state.workspaceSettings);
  const profile = useActiveSuiteProfile();
  const display = useSyncDisplay();
  syncStatus ??= display.status;
  const safeName = !isInternalAccountId(profile?.name) ? profile?.name?.trim() : undefined;
  const safeUsername = !isInternalAccountId(profile?.username) ? profile?.username?.trim() : undefined;
  const name = safeName || safeUsername || profile?.phone?.trim() || (syncMode === 'self-hosted' ? t('suite.serverAccount') : t('suite.folvenAccount'));
  useEffect(() => {
    if (!syncEnabled || !authToken || !(accountId?.startsWith('dailyos:') || refreshToken?.trim() || syncMode === 'cloud') || !serverUrl.trim()) return;
    if (safeName || safeUsername) return;
    void refreshActiveSuiteProfile(suiteConfig, authToken);
  }, [accountId, authToken, refreshToken, safeName, safeUsername, serverUrl, syncEnabled, syncMode]);
  if (!syncEnabled) return null;

  const accountLabel = syncMode === 'self-hosted' ? t('suite.signInServer') : t('suite.signInFolvenId');
  if (!authToken) return <button type="button" className={triggerClass} title={accountLabel} aria-label={accountLabel} onClick={onCloudAuth}>
    <CircleUserRound size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
    <span className="hidden sm:inline">{accountLabel}</span>
  </button>;
  return <Popover label={name} triggerClassName={triggerClass} align="end" closeOnSelect trigger={<>
    <Avatar key={`${accountId}:${profile?.avatarUrl}`} name={name} url={profile?.avatarUrl} serverUrl={serverUrl} token={authToken} />
    <span className="hidden max-w-[92px] truncate lg:inline">{name}</span>
  </>}>
    <div className="grid w-44 max-w-[calc(100vw-40px)] gap-0.5">
      <div className="mb-1 grid gap-0.5 border-b-[0.5px] border-[var(--set-divider)] px-3 pt-1 pb-2">
        <span className="break-words text-[12px] font-semibold">{name}</span>
        <span className="break-words text-[11px] text-[var(--ink-text-secondary)]" role="status">{syncEnabled ? syncStatus || t('suite.notSynced') : t('suite.syncOff')}</span>
      </div>
      <button type="button" data-menu-item className={menuButtonClass} onClick={onSync} disabled={!onSync || !syncEnabled || !serverUrl.trim()}>
        <RefreshCw size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />{t('suite.syncNow')}
      </button>
      {onSettings && <button type="button" data-menu-item className={menuButtonClass} onClick={onSettings}>
        <Settings size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />{t('suite.settings')}
      </button>}
      <LifeosAccountLink />
      <div role="separator" className="mx-3 my-1 border-t-[0.5px] border-[var(--set-divider)]" />
      <button type="button" data-menu-item className={menuButtonClass} onClick={requestAccountLogout}>
        <LogOut size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />{t('suite.signOut')}
      </button>
    </div>
  </Popover>;
}
