import type { DockTab } from '../store/dockLayout';

export interface PopoutParams {
  workspaceId: string;
  tabId: string;
  winId: string;
  tab?: DockTab;
  sourceGroupId?: string | null;
  workspaceTitle?: string;
}

const prefix = 'popout-';
const maxLabelLength = 60;
const webFeatures = 'popup=yes,width=1160,height=820,resizable=yes,scrollbars=yes';
const webWindows = new Map<string, Window>();
const tabKinds = new Set(['pdf', 'docx', 'companion-notes', 'canvas', 'video', 'image', 'web', 'blockdoc']);
let closingProgrammatically = false;

function safeSlug(value: string) {
  return value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'tab';
}

export function sanitizePopoutWindowId(value: string): string {
  const slug = safeSlug(value.startsWith(prefix) ? value.slice(prefix.length) : value);
  return `${prefix}${slug.slice(0, maxLabelLength - prefix.length).replace(/-+$/, '')}`;
}

export function createPopoutWindowId(tabId: string): string {
  const suffix = globalThis.crypto?.randomUUID?.().slice(0, 12) ?? Math.random().toString(36).slice(2);
  const slug = safeSlug(tabId).slice(0, maxLabelLength - prefix.length - suffix.length - 1);
  return `${prefix}${slug}-${suffix}`;
}

export function buildPopoutUrl({ workspaceId, tabId, winId, tab, sourceGroupId, workspaceTitle }: PopoutParams): string {
  const query = new URLSearchParams({ popout: '1', workspaceId, tabId, winId: sanitizePopoutWindowId(winId) });
  if (tab) query.set('tab', JSON.stringify(tab));
  if (sourceGroupId != null) query.set('sourceGroupId', sourceGroupId);
  if (workspaceTitle) query.set('workspaceTitle', workspaceTitle);
  return `?${query}`;
}

function readTab(value: string | null, tabId: string): DockTab | undefined {
  if (!value) return;
  try {
    const tab = JSON.parse(value) as Partial<DockTab> | null;
    if (tab?.id === tabId && typeof tab.kind === 'string' && tabKinds.has(tab.kind)) return tab as DockTab;
  } catch { /* The workspace can resolve the descriptor from its dock. */ }
}

export function parsePopoutParams(search: string): PopoutParams | null {
  const query = new URLSearchParams(search);
  const workspaceId = query.get('workspaceId');
  const tabId = query.get('tabId');
  const winId = query.get('winId');
  if (query.get('popout') !== '1' || !workspaceId || !tabId || !winId) return null;
  const params: PopoutParams = { workspaceId, tabId, winId: sanitizePopoutWindowId(winId) };
  const tab = readTab(query.get('tab'), tabId);
  const sourceGroupId = query.get('sourceGroupId');
  const workspaceTitle = query.get('workspaceTitle');
  if (tab) params.tab = tab;
  if (sourceGroupId) params.sourceGroupId = sourceGroupId;
  if (workspaceTitle) params.workspaceTitle = workspaceTitle;
  return params;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean((window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
}

export function isTauriDesktopRuntime(): boolean {
  if (!isTauriRuntime()) return false;
  const { userAgent, platform, maxTouchPoints } = window.navigator;
  const iPadDesktopMode = platform === 'MacIntel' && maxTouchPoints > 1;
  return !iPadDesktopMode && !/Android|iPhone|iPad|iPod/i.test(userAgent);
}

export function isWindowsTauriDesktopRuntime(): boolean {
  if (!isTauriDesktopRuntime()) return false;
  const { platform, userAgent } = window.navigator;
  return /^Win/i.test(platform) || /\bWindows\b/i.test(userAgent);
}

async function showNativeWindow(window: Pick<import('@tauri-apps/api/webviewWindow').WebviewWindow, 'show' | 'unminimize' | 'setFocus'>) {
  await window.show();
  await window.unminimize();
  await window.setFocus();
}

export async function openPopoutWindow(params: PopoutParams, title: string): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const winId = sanitizePopoutWindowId(params.winId);
  const url = buildPopoutUrl(params);
  if (!isTauriRuntime()) {
    const existing = webWindows.get(winId);
    if (existing && !existing.closed) {
      existing.focus();
      return true;
    }
    const opened = window.open(url, winId, webFeatures);
    if (!opened) return false;
    webWindows.set(winId, opened);
    opened.focus();
    return true;
  }

  const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  const existing = await WebviewWindow.getByLabel(winId);
  if (existing) {
    await showNativeWindow(existing);
    return true;
  }
  const popout = new WebviewWindow(winId, {
    url: `index.html${url}`, title, width: 1160, height: 820, minWidth: 640, minHeight: 480, resizable: true, focus: true,
  });
  return new Promise<boolean>((resolve, reject) => {
    void popout.once('tauri://created', () => resolve(true)).catch(reject);
    void popout.once('tauri://error', ({ payload }) => reject(new Error(String(payload)))).catch(reject);
  });
}

export async function focusPopoutWindow(winId: string): Promise<boolean> {
  const label = sanitizePopoutWindowId(winId);
  if (isTauriRuntime()) {
    const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
    const popout = await WebviewWindow.getByLabel(label);
    if (!popout) return false;
    await showNativeWindow(popout);
    return true;
  }
  const popout = webWindows.get(label);
  if (!popout || popout.closed) return false;
  popout.focus();
  return true;
}

export function forgetPopoutWindow(winId: string): void {
  const label = sanitizePopoutWindowId(winId);
  const popout = webWindows.get(label);
  if (!popout) return;
  if (popout.closed) webWindows.delete(label);
  else window.setTimeout(() => {
    if (webWindows.get(label) === popout && popout.closed) webWindows.delete(label);
  }, 500);
}

export async function focusMainWindow(): Promise<void> {
  if (isTauriRuntime()) {
    const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
    const main = await WebviewWindow.getByLabel('main');
    if (main) await showNativeWindow(main);
  } else if (typeof window !== 'undefined') {
    window.opener?.focus();
  }
}

export async function closeCurrentPopoutWindow(): Promise<void> {
  if (isTauriRuntime()) {
    const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
    closingProgrammatically = true;
    try {
      await getCurrentWebviewWindow().close();
    } catch (error) {
      closingProgrammatically = false;
      throw error;
    }
  } else if (typeof window !== 'undefined') {
    window.close();
  }
}

export async function onPopoutCloseRequested(handler: () => Promise<void>): Promise<() => void> {
  if (!isTauriRuntime()) return () => undefined;
  const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  return getCurrentWebviewWindow().onCloseRequested(async (event) => {
    if (closingProgrammatically) return;
    event.preventDefault();
    await handler();
  });
}
