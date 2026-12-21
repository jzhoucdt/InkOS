import { isTauri } from '@tauri-apps/api/core';
import {
  ChevronLeft, ChevronRight, Cloud, Download, ExternalLink, File, FileText, Film, Folder,
  FolderPlus, Image, Info, LoaderCircle, Plus, Presentation, RefreshCw, Search, Trash2, X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { buildDesktopDeepLinkUrl } from '../runtime/deepLink';
import { openExternalUrl } from '../runtime/externalUrl';
import { isTauriLocalOrigin } from '../config/tauriOrigin';
import { addResourceToWorkspace, focusOrOpenDockResource, mountExternalWorkspaceFolder } from '../store/library';
import { formatTransferBytes } from '../store/transferStore';
import { useInkStore } from '../store/useInkStore';
import {
  createWebDavConnection, deleteWebDavConnection, disconnectBaidu, downloadBaiduFile, downloadWebDavFile,
  ExternalDriveError, getBaiduAuthUrl, getIntegrationsStatus, integrationsServerUrl, listBaiduFiles,
  listWebDavFiles, resolveIntegrationsConfig, type ExternalDriveItem,
  type IntegrationsConfig, type IntegrationsStatus, type WebDavConnectionInput,
} from '../sync/externalDriveClient';
import type { ExternalDriveSource, ExternalFileOrigin, WorkspaceResource } from '../types/ink';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { randomUuid } from '../utils/randomUuid';
import { Dialog } from './Dialog';
import './externalDriveModal.css';

type DriveProvider = ExternalDriveSource['provider'];
type Drive = { provider: 'baidu'; label: string } | { provider: 'webdav'; id: string; label: string };

export interface ExternalDriveWorkspace {
  workspaceId?: string;
  targetGroupId?: string | null;
  onAttachFiles?: (files: File[], groupId?: string | null, origins?: ExternalFileOrigin[]) => Promise<WorkspaceResource[]>;
  onMounted?: (resource: WorkspaceResource) => void | Promise<void>;
  onFolderMounted?: (groupId: string) => void;
  onToast?: (message: string) => void;
}

const PAGE_SIZE = 100;
const PREVIEW_ONLY = '可浏览云盘文件。打开工作区后即可挂载视频或导入资料。';
const SELECTION_HELP = '支持勾选视频流式挂载（零占用）及 PDF / DOCX / PPTX / 图片按需导入';
const EMPTY_CONNECTION: WebDavConnectionInput = { label: '', base_url: '', username: '', password: '' };
const FILE_APPEARANCE = {
  video: { icon: Film, label: '视频 · 流式' },
  pdf: { icon: FileText, label: 'PDF' },
  docx: { icon: FileText, label: 'DOCX' },
  pptx: { icon: Presentation, label: 'PPTX' },
  image: { icon: Image, label: '图片' },
};

function DriveBreadcrumbs({ dir, busy, navigate }: { dir: string; busy: boolean; navigate(path: string): void }) {
  const [expanded, setExpanded] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLElement>(null);
  const popoverId = useId();
  const names = dir.split('/').filter(Boolean);
  const segments = names.map((name, index) => ({ name, path: `/${names.slice(0, index + 1).join('/')}` }));
  const collapsedCount = segments.length > 4 ? segments.length - 2 : 0;
  const hidden = segments.slice(0, collapsedCount);
  const visible = segments.slice(collapsedCount);

  useEffect(() => {
    if (!expanded) return;
    popover.current?.querySelector('button')?.focus();
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setExpanded(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [expanded]);

  function jump(path: string) {
    setExpanded(false);
    navigate(path);
  }

  return <div className="external-drive-breadcrumb-wrap" ref={wrapper} onKeyDown={(event) => {
    if (event.key !== 'Escape' || !expanded) return;
    event.preventDefault();
    event.stopPropagation();
    setExpanded(false);
    wrapper.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus();
  }}>
    <nav className="external-drive-breadcrumbs" aria-label="云盘目录">
      <LiquidPillButton className="external-drive-breadcrumb-root" size="sm" variant="ghost" title="根目录 /" disabled={busy}
        aria-current={dir === '/' ? 'location' : undefined} onClick={() => jump('/')}>根目录</LiquidPillButton>
      {!!hidden.length && <span className="external-drive-breadcrumb-more">
        <ChevronRight size={12} aria-hidden="true" />
        <LiquidPillButton size="sm" variant="ghost" iconOnly aria-label="展开上级文件夹" title="展开上级文件夹"
          disabled={busy} aria-expanded={expanded} aria-controls={expanded ? popoverId : undefined}
          onClick={() => setExpanded(!expanded)}>…</LiquidPillButton>
      </span>}
      {visible.map(({ name, path }, index) => <span key={path}>
        <ChevronRight size={12} aria-hidden="true" />
        <LiquidPillButton size="sm" variant="ghost" disabled={busy} title={path}
          aria-current={index === visible.length - 1 ? 'location' : undefined} onClick={() => jump(path)}>
          <span className="external-drive-ellipsis">{name}</span>
        </LiquidPillButton>
      </span>)}
    </nav>
    {expanded && hidden.length > 0 && <LiquidSurface ref={popover} tier="modal" bucket="lg-refract-card" id={popoverId}
      className="ink-popover-panel lg-popover-glass external-drive-breadcrumb-popover" role="group" aria-label="上级文件夹">
      {hidden.map(({ name, path }) => <LiquidPillButton key={path} size="sm" variant="ghost" title={path}
        disabled={busy} onClick={() => jump(path)}>
        <Folder size={14} aria-hidden="true" /><span className="external-drive-ellipsis">{name}</span>
      </LiquidPillButton>)}
    </LiquidSurface>}
  </div>;
}

function driveError(error: unknown, fallback: string) {
  if (error instanceof ExternalDriveError) {
    if (error.code === 'DESKTOP_REQUIRED') return '请在 素幅 桌面版直接下载并导入百度网盘文件。';
    if (error.status === 401) return '请先登录 素幅 云端，然后重试。';
    if (error.code === 'BAIDU_OWNER_ONLY') return '当前账号无法连接百度网盘。';
    if (/blocked|link-local|metadata/i.test(error.message)) return '该地址被服务器安全策略拦截，请检查 WebDAV 地址。';
    if (/authentication was rejected/i.test(error.message)) return 'WebDAV 验证失败，请检查用户名和密码。';
    if (/unable to (connect|resolve)|connectivity check failed/i.test(error.message)) {
      return '无法连接 WebDAV 服务器，请检查服务器地址、网络及服务状态。';
    }
    if (error.status === 404 || error.status === 502) return fallback;
  }
  return error instanceof Error && error.message ? `${fallback} ${error.message}` : fallback;
}

function useDriveStatus(enabled = true) {
  const serverUrl = useInkStore((state) => state.workspaceSettings.serverUrl);
  const authToken = useInkStore((state) => state.workspaceSettings.authToken);
  const syncEnabled = useInkStore((state) => state.workspaceSettings.syncEnabled);
  const config = useMemo(() => resolveIntegrationsConfig(), [serverUrl, authToken, syncEnabled]);
  const [snapshot, setSnapshot] = useState<{ config: IntegrationsConfig; status?: IntegrationsStatus; error?: string }>();
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!enabled || !config.syncEnabled || !config.serverUrl.trim() || !config.authToken?.trim()) return;
    const controller = new AbortController();
    void getIntegrationsStatus(config, controller.signal).then((status) => {
      if (!controller.signal.aborted) setSnapshot({ config, status });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setSnapshot({ config, error: driveError(error, '无法读取云盘连接。') });
    });
    return () => controller.abort();
  }, [config, enabled, revision]);

  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const setStatus = useCallback((status: IntegrationsStatus) => setSnapshot({ config, status }), [config]);
  const current = snapshot?.config === config ? snapshot : undefined;
  return { config, status: current?.status, error: current?.error, refresh, setStatus };
}

function DriveConnectionForm({ canCancel, onCancel, onSave }: {
  canCancel: boolean;
  onCancel: () => void;
  onSave: (input: WebDavConnectionInput) => Promise<void>;
}) {
  const [draft, setDraft] = useState(EMPTY_CONNECTION);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const input = { ...draft, label: draft.label.trim(), base_url: draft.base_url.trim(), username: draft.username.trim() };
    if (!input.label || !input.base_url) { setError('请输入名称及服务器地址。'); return; }
    setBusy(true);
    setError('');
    try { await onSave(input); }
    catch (error) { setError(driveError(error, '无法保存 WebDAV 连接。')); }
    finally { setBusy(false); }
  }

  return <form className="external-drive-form" onSubmit={(event) => void submit(event)}>
    <LiquidSurface className="apple-group external-drive-fields">
      <label className="apple-row">
        <span className="apple-row-title">名称</span>
        <input className="ink-glass-input" placeholder="家庭 NAS / OpenList" required maxLength={120} disabled={busy}
          value={draft.label} onChange={(event) => setDraft({ ...draft, label: event.target.value })} />
      </label>
      <label className="apple-row">
        <span className="apple-row-title">服务器地址</span>
        <input className="ink-glass-input" type="url" placeholder="https://alist.example.com/dav" required maxLength={2048} disabled={busy}
          value={draft.base_url} onChange={(event) => setDraft({ ...draft, base_url: event.target.value })} />
      </label>
      <label className="apple-row">
        <span className="apple-row-title">用户名</span>
        <input className="ink-glass-input" autoComplete="off" maxLength={512} disabled={busy}
          value={draft.username} onChange={(event) => setDraft({ ...draft, username: event.target.value })} />
      </label>
      <label className="apple-row">
        <span className="apple-row-title">密码</span>
        <input className="ink-glass-input" type="password" autoComplete="new-password" maxLength={2048} disabled={busy}
          value={draft.password} onChange={(event) => setDraft({ ...draft, password: event.target.value })} />
      </label>
    </LiquidSurface>
    {error && <p className="external-drive-error" role="alert">{error}</p>}
    <div className="external-drive-actions">
      {canCancel && <LiquidPillButton disabled={busy} onClick={onCancel}>取消</LiquidPillButton>}
      <LiquidPillButton type="submit" variant="prominent" disabled={busy}>
        {busy && <LoaderCircle size={15} className="external-drive-spinner" />}{busy ? '测试连接中…' : '测试并保存'}
      </LiquidPillButton>
    </div>
  </form>;
}

function DriveBrowser({ config, drive, destination, refresh, disabled, baiduDownloadBlocked = false, onClose, onBusyChange }: {
  config: IntegrationsConfig;
  drive: Drive;
  destination: ExternalDriveWorkspace;
  refresh: number;
  disabled: boolean;
  baiduDownloadBlocked?: boolean;
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const { workspaceId, targetGroupId, onAttachFiles, onMounted, onFolderMounted, onToast } = destination;
  const connectionId = drive.provider === 'webdav' ? drive.id : undefined;
  const [dir, setDir] = useState('/');
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [revision, setRevision] = useState(0);
  const [listing, setListing] = useState<{ items?: ExternalDriveItem[]; error?: string }>({});
  const [selected, setSelected] = useState(new Map<string, ExternalDriveItem>());
  const [feedback, setFeedback] = useState('');
  const [progress, setProgress] = useState<{ text: string; value?: number }>();
  const action = useRef<AbortController | null>(null);
  const busy = progress !== undefined || disabled;

  useEffect(() => {
    const controller = new AbortController();
    setListing({});
    const request = connectionId === undefined
      ? listBaiduFiles(config, { dir, page, limit: PAGE_SIZE, search }, controller.signal)
      : listWebDavFiles(config, connectionId, dir, controller.signal);
    void request.then(({ items }) => {
      if (!controller.signal.aborted) setListing({ items });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setListing({ error: driveError(error, '无法读取云盘目录，请检查连接后重试。') });
    });
    return () => controller.abort();
  }, [config, connectionId, dir, page, search, refresh, revision]);

  useEffect(() => () => action.current?.abort(), []);

  function applySearch(value: string) {
    const next = value.trim();
    if (next === search) return;
    setListing({});
    setSelected(new Map());
    setPage(1);
    setSearch(next);
  }

  useEffect(() => {
    if (query.trim() === search) return;
    const timer = window.setTimeout(() => applySearch(query), 300);
    return () => window.clearTimeout(timer);
  }, [query, search]);

  function navigate(path: string) {
    if (path === dir && !search && !query && page === 1) return;
    setListing({});
    setDir(path);
    setPage(1);
    setQuery('');
    setSearch('');
    setSelected(new Map());
    setFeedback('');
  }

  const videos = [...selected.values()].filter((item) => item.supported_kind === 'video');
  const imports = [...selected.values()].filter((item) => item.supported_kind !== 'video');
  function originFor(item: ExternalDriveItem): ExternalFileOrigin {
    return { provider: drive.provider, ...(drive.provider === 'webdav' ? { connectionId: drive.id } : { fsId: item.id }),
      remotePath: item.path, fileName: item.name, size: item.size };
  }

  function toggle(item: ExternalDriveItem) {
    setSelected((previous) => {
      const next = new Map(previous);
      if (next.has(item.id)) next.delete(item.id);
      else next.set(item.id, item);
      return next;
    });
  }

  function removeSelection(items: ExternalDriveItem[]) {
    setSelected((previous) => {
      const next = new Map(previous);
      for (const item of items) next.delete(item.id);
      return next;
    });
  }

  function mountVideo(workspaceId: string, item: ExternalDriveItem, groupId?: string | null) {
    const remote = { path: item.path, size: item.size, label: drive.label };
    const externalSource: ExternalDriveSource = drive.provider === 'baidu'
      ? { provider: 'baidu', fsId: item.id, ...remote }
      : { provider: 'webdav', connectionId: drive.id, ...remote };
    return addResourceToWorkspace(workspaceId, {
      id: randomUuid(), kind: 'video', label: item.name, groupId, createdAt: Date.now(), externalSource,
    });
  }

  function downloadItem(item: ExternalDriveItem, signal: AbortSignal, position: number, totalItems: number) {
    const text = `正在下载 ${position} / ${totalItems} · ${item.name}`;
    setProgress({ text });
    const options = { signal, onProgress: (loaded: number, total?: number) => {
      if (!signal.aborted) setProgress({ text, value: total ? Math.min(1, loaded / total) : undefined });
    } };
    return drive.provider === 'baidu'
      ? downloadBaiduFile(config, item.id, item.name, options)
      : downloadWebDavFile(config, drive.id, item.path, item.name, options);
  }

  async function revealResource(workspaceId: string, resource: WorkspaceResource) {
    if (onMounted) await onMounted(resource);
    else await focusOrOpenDockResource(workspaceId, resource.id);
  }

  async function transfer(kind: 'mount' | 'import') {
    if (kind === 'import' && drive.provider === 'baidu' && baiduDownloadBlocked) return;
    if (!workspaceId || busy || action.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    action.current = controller;
    onBusyChange(true);
    setFeedback('');
    let first: WorkspaceResource | undefined;
    const completed: ExternalDriveItem[] = [];
    let close = false;
    let failed = false;
    try {
      if (kind === 'mount') {
        setProgress({ text: '正在挂载视频…' });
        for (const item of videos) {
          if (signal.aborted) return;
          const mounted = await mountVideo(workspaceId, item, targetGroupId);
          first ??= mounted;
          completed.push(item);
          setProgress({ text: `正在挂载视频 · ${completed.length} / ${videos.length}`, value: completed.length / videos.length });
        }
        close = !imports.length;
      } else if (onAttachFiles) {
        const files: File[] = [];
        for (const item of imports) {
          files.push(await downloadItem(item, signal, files.length + 1, imports.length));
        }
        if (signal.aborted) return;
        setProgress({ text: '正在导入资料…' });
        const added = await onAttachFiles(files, targetGroupId, imports.map(originFor));
        first = added[0];
        if (added.length) completed.push(...imports);
        if (added.length < imports.length) setFeedback(`已导入 ${added.length} / ${imports.length} 份资料，请查看导入提示。`);
        close = !videos.length && added.length === imports.length;
      }
    } catch (error) {
      failed = true;
      if (!signal.aborted) setFeedback(driveError(error, kind === 'mount' ? '无法挂载选中的视频。' : '无法导入选中的资料。'));
    } finally {
      if (!signal.aborted) {
        removeSelection(completed);
        try {
          if (first) await revealResource(workspaceId, first);
        } catch (error) {
          failed = true;
          setFeedback(driveError(error, '资料已添加，打开失败。'));
        }
        if (!signal.aborted) {
          setProgress(undefined);
          onBusyChange(false);
          if (close && !failed) onClose();
        }
      }
      action.current = null;
    }
  }

  async function mountFolder(path: string, folderName?: string) {
    if (!workspaceId || busy || action.current) return;
    onBusyChange(true);
    setFeedback('');
    try {
      const name = folderName || path.split('/').filter(Boolean).at(-1) || drive.label;
      const mount = { provider: drive.provider, ...(drive.provider === 'webdav' ? { connectionId: drive.id } : {}),
        remotePath: path, label: drive.label } as const;
      const group = await mountExternalWorkspaceFolder(workspaceId, mount, name, targetGroupId ?? null);
      if (!group) throw new Error('无法挂载云盘目录');
      onFolderMounted?.(group.id);
      onToast?.(`已挂载云盘目录：${name} · 展开时按需加载`);
      onClose();
    } catch (error) {
      setFeedback(driveError(error, '无法挂载云盘目录'));
    } finally {
      onBusyChange(false);
    }
  }
  function changePage(next: number) {
    setListing({});
    setPage(next);
  }

  return <section className="external-drive-browser" aria-label={`${drive.label}文件浏览`}>
    <div className="external-drive-browser-tools">
      <DriveBreadcrumbs dir={dir} busy={busy} navigate={navigate} />
      {(workspaceId || drive.provider === 'baidu') && <div className="external-drive-folder-tools">
        {workspaceId && <LiquidPillButton size="sm" disabled={busy} onClick={() => void mountFolder(dir)}>
          <FolderPlus size={15} aria-hidden="true" />挂载此文件夹
        </LiquidPillButton>}
        {drive.provider === 'baidu' && <form className="external-drive-search" role="search" onSubmit={(event) => { event.preventDefault(); applySearch(query); }}>
          <Search size={14} aria-hidden="true" />
          <input type="search" className="ink-glass-input" aria-label="搜索百度网盘文件" placeholder="搜索百度网盘文件…"
            disabled={busy} value={query} onChange={(event) => setQuery(event.target.value)} />
          {query && <LiquidPillButton size="sm" variant="ghost" iconOnly aria-label="清除搜索" disabled={busy}
            onClick={() => { setQuery(''); applySearch(''); }}><X size={14} /></LiquidPillButton>}
        </form>}
      </div>}
    </div>
    <LiquidSurface className="external-drive-list" aria-label="云盘文件">
      {listing.error ? <div className="external-drive-list-state">
        <p className="external-drive-error" role="alert">{listing.error}</p>
        <LiquidPillButton size="sm" onClick={() => setRevision((value) => value + 1)}>重新读取目录</LiquidPillButton>
      </div> : !listing.items ? <div className="external-drive-list-state" role="status">
        <LoaderCircle size={15} className="external-drive-spinner" />正在读取目录…
      </div> : !listing.items.length ? <div className="external-drive-list-state">{search ? '未找到匹配的文件' : '此目录没有文件'}</div> :
        <ul className="external-drive-file-rows">
          {listing.items.map((item) => {
            const appearance = item.supported_kind ? FILE_APPEARANCE[item.supported_kind] : undefined;
            const Icon = appearance?.icon ?? File;
            const selectable = Boolean(workspaceId && appearance && (item.supported_kind === 'video' || onAttachFiles));
            const details = <><Icon size={17} className="external-drive-file-icon" aria-hidden="true" />
              <span className="external-drive-ellipsis" title={item.name}>{item.name}</span>
              <span className="external-drive-kind">{appearance?.label}</span>
              <span className="external-drive-size">{formatTransferBytes(item.size)}</span></>;
            return <li key={item.id} className={item.is_dir ? 'external-drive-folder-row' : undefined}>
              {item.is_dir ? <button className="external-drive-file-row is-folder" type="button" disabled={busy} onClick={() => navigate(item.path)}>
                <Folder size={17} className="external-drive-file-icon" aria-hidden="true" />
                <span className="external-drive-ellipsis" title={item.name}>{item.name}</span><ChevronRight size={14} aria-hidden="true" />
              </button> : selectable ? <label className={`external-drive-file-row is-selectable${!busy ? ' is-enabled' : ''}${selected.has(item.id) ? ' is-checked' : ''}`}>
                <input className="external-drive-checkbox" type="checkbox" aria-label={`选择 ${item.name}`} disabled={busy}
                  checked={selected.has(item.id)} onChange={() => toggle(item)} />{details}
              </label> : <div className="external-drive-file-row">{details}</div>}
              {item.is_dir && workspaceId && <LiquidPillButton size="sm" variant="ghost" iconOnly className="external-drive-folder-mount"
                aria-label={`挂载此文件夹：${item.name}`} title="挂载此文件夹" disabled={busy}
                onClick={() => void mountFolder(item.path, item.name)}><FolderPlus size={16} aria-hidden="true" /></LiquidPillButton>}
            </li>;
          })}
        </ul>}
    </LiquidSurface>
    {drive.provider === 'baidu' && (page > 1 || listing.items?.length === PAGE_SIZE) && <div className="external-drive-pagination" aria-label="文件分页">
      <LiquidPillButton size="sm" iconOnly aria-label="上一页" disabled={busy || page === 1} onClick={() => changePage(page - 1)}>
        <ChevronLeft size={15} />
      </LiquidPillButton>
      <span>第 {page} 页</span>
      <LiquidPillButton size="sm" iconOnly aria-label="下一页" disabled={busy || listing.items?.length !== PAGE_SIZE} onClick={() => changePage(page + 1)}>
        <ChevronRight size={15} />
      </LiquidPillButton>
    </div>}
    <LiquidSurface as="footer" className="external-drive-footer">
      {feedback && <p className="external-drive-error" role="alert">{feedback}</p>}
      {progress && <div className="external-drive-progress" role="status">
        <span className="external-drive-ellipsis"><LoaderCircle size={14} className="external-drive-spinner" />{progress.text}</span>
        <progress max={1} value={progress.value} aria-label="云盘传输进度" />
      </div>}
      <div className="external-drive-footer-row">
        <p aria-live="polite">{!workspaceId ? PREVIEW_ONLY : selected.size
          ? `已选 ${selected.size} 项（${videos.length} 个流式视频 · ${imports.length} 份按需导入资料）`
          : onAttachFiles ? SELECTION_HELP : '勾选视频即可流式挂载（零占用）。'}</p>
        {selected.size > 0 && <div className="external-drive-actions">
          {!!videos.length && <LiquidPillButton variant="prominent" disabled={busy} onClick={() => void transfer('mount')}>
            <Cloud size={15} />{imports.length ? `流式挂载 (${videos.length})` : '流式挂载（零占用）'}
          </LiquidPillButton>}
          {!!imports.length && <LiquidPillButton variant={videos.length ? 'subtle' : 'prominent'} disabled={busy || (drive.provider === 'baidu' && baiduDownloadBlocked)} onClick={() => void transfer('import')}>
            <Download size={15} />{videos.length ? `按需导入 (${imports.length})` : '按需导入'}
          </LiquidPillButton>}
        </div>}
      </div>
    </LiquidSurface>
  </section>;
}

export function ExternalDriveModal({ onClose, ...destination }: ExternalDriveWorkspace & { onClose: () => void }) {
  const { config, status, error, refresh, setStatus } = useDriveStatus();
  const [tab, setTab] = useState<DriveProvider>();
  const [connectionId, setConnectionId] = useState<string>();
  const [addingConnection, setAddingConnection] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [operation, setOperation] = useState<'authorize' | 'disconnect' | 'save' | 'delete'>();
  const [transferBusy, setTransferBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [fallbackUrl, setFallbackUrl] = useState('');
  const [awaitingAuthorization, setAwaitingAuthorization] = useState(false);
  const [fileRefresh, setFileRefresh] = useState(0);
  const pendingAuthorization = useRef<symbol | null>(null);

  const baidu = status?.baidu;
  const connections = status?.webdav ?? [];
  const activeTab = baidu?.allowed_for_user && tab !== 'webdav' ? 'baidu' : 'webdav';
  const activeConnection = connections.find(({ id }) => id === connectionId) ?? connections[0];
  const busy = Boolean(operation || transferBusy);
  const desktop = typeof window !== 'undefined' && (isTauri() || isTauriLocalOrigin(window.location.href));
  const baiduDownloadBlocked = !desktop && !baidu?.web_video_proxy_allowed;

  function openDesktopForBaidu() {
    window.location.href = buildDesktopDeepLinkUrl(window.location.href);
  }

  function downloadDesktop() {
    const url = import.meta.env.VITE_DESKTOP_DOWNLOAD_URL || 'https://github.com/jzhoucdt/folven-canvas/releases/latest';
    void openExternalUrl(url).catch(() => setFeedback('无法打开桌面版下载页面，请重试'));
  }

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.data?.type !== 'inkos:baidu-connected') return;
      let permitted = event.origin === window.location.origin;
      try { permitted ||= event.origin === new URL(integrationsServerUrl(config)).origin; }
      catch { /* The same-origin check still applies if the server URL is unavailable. */ }
      if (permitted) {
        setFeedback('');
        setFallbackUrl('');
        setAwaitingAuthorization(false);
        refresh();
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [config, refresh]);

  useEffect(() => () => { pendingAuthorization.current = null; }, []);

  useEffect(() => {
    if (!awaitingAuthorization || baidu?.connected) return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [awaitingAuthorization, baidu?.connected, refresh]);

  async function authorize() {
    if (pendingAuthorization.current) return;
    const attempt = Symbol();
    pendingAuthorization.current = attempt;
    setOperation('authorize');
    setFeedback('');
    setFallbackUrl('');
    try {
      const { auth_url: authUrl } = await getBaiduAuthUrl(config);
      if (pendingAuthorization.current !== attempt) return;
      await openExternalUrl(authUrl);
      if (pendingAuthorization.current !== attempt) return;
      setAwaitingAuthorization(true);
      if (!isTauri()) setFallbackUrl(authUrl);
    } catch (error) {
      if (pendingAuthorization.current !== attempt) return;
      setFeedback(driveError(error, '无法打开百度网盘授权。'));
    } finally {
      if (pendingAuthorization.current === attempt) {
        pendingAuthorization.current = null;
        setOperation(undefined);
      }
    }
  }

  async function reopenAuthorization() {
    try { await openExternalUrl(fallbackUrl); }
    catch (error) { setFeedback(driveError(error, '无法打开百度网盘授权。')); }
  }

  async function disconnect() {
    if (!status || !baidu) return;
    setOperation('disconnect');
    setFeedback('');
    try {
      await disconnectBaidu(config);
      setStatus({ ...status, baidu: { ...baidu, connected: false, account: null } });
      setAwaitingAuthorization(false);
      setFallbackUrl('');
      refresh();
    } catch (error) { setFeedback(driveError(error, '无法断开百度网盘。')); }
    finally { setOperation(undefined); }
  }

  async function saveConnection(input: WebDavConnectionInput) {
    if (!status) return;
    setOperation('save');
    try {
      const connection = await createWebDavConnection(config, input);
      setStatus({ ...status, webdav: [...connections, connection] });
      setConnectionId(connection.id);
      setAddingConnection(false);
    } finally { setOperation(undefined); }
  }

  async function deleteConnection(id: string) {
    if (!status) return;
    setOperation('delete');
    setFeedback('');
    try {
      await deleteWebDavConnection(config, id);
      setStatus({ ...status, webdav: connections.filter((connection) => connection.id !== id) });
      setConfirmDelete(undefined);
      setConnectionId(undefined);
    } catch (error) { setFeedback(driveError(error, '无法删除 WebDAV 连接。')); }
    finally { setOperation(undefined); }
  }

  const providerOptions: { value: DriveProvider; label: string; disabled: boolean }[] = [
    ...(baidu?.allowed_for_user ? [{ value: 'baidu' as const, label: '百度网盘', disabled: busy }] : []),
    { value: 'webdav', label: 'WebDAV / OpenList', disabled: busy },
  ];

  return <Dialog className="external-drive-dialog" title="外部云盘" onClose={onClose}>
    <div className="external-drive-content">
      {error ? <LiquidSurface className="external-drive-notice">
        <p className="external-drive-error" role="alert">{error}</p>
        <LiquidPillButton size="sm" onClick={refresh}>重新读取连接</LiquidPillButton>
      </LiquidSurface> : !status ? <div className="external-drive-list-state" role="status">
        <LoaderCircle size={15} className="external-drive-spinner" />正在读取云盘连接…
      </div> : <>
        <LiquidSegmented<DriveProvider> className="external-drive-tabs" ariaLabel="云盘服务" value={activeTab} options={providerOptions}
          onChange={(next) => { setTab(next); setFeedback(''); setConfirmDelete(undefined); }} />
        {feedback && <p className="external-drive-error" role="alert">{feedback}</p>}
        {activeTab === 'baidu' && baidu ? !baidu.configured ? <LiquidSurface className="external-drive-notice">
          <Info size={17} aria-hidden="true" /> 当前 素幅 服务器尚未配置百度网盘授权。
        </LiquidSurface> : !baidu.connected ? <LiquidSurface className="external-drive-hero">
          <span className="external-drive-provider-icon"><Cloud size={24} /></span>
          <div>
            <h3>连接百度网盘</h3>
            <p>视频可直接流式播放，零占用 素幅 存储。PDF、DOCX、PPTX 与图片可按需导入工作区。</p>
            <div className="external-drive-actions">
              <LiquidPillButton variant="prominent" disabled={busy} onClick={() => void authorize()}>
                {operation === 'authorize' ? <LoaderCircle size={15} className="external-drive-spinner" /> : <ExternalLink size={15} />}
                前往百度网盘授权
              </LiquidPillButton>
              <LiquidPillButton variant="ghost" disabled={busy} onClick={refresh}>已完成授权？刷新状态</LiquidPillButton>
            </div>
            {fallbackUrl && <LiquidPillButton size="sm" variant="ghost" className="external-drive-popup-link" disabled={busy}
              onClick={() => void reopenAuthorization()}>在新窗口打开授权</LiquidPillButton>}
          </div>
        </LiquidSurface> : <>
          <LiquidSurface as="header" className="external-drive-account">
            <div className="external-drive-account-info">
              {baidu.account?.avatar_url ? <img className="external-drive-avatar" src={baidu.account.avatar_url} alt="" referrerPolicy="no-referrer" />
                : <span className="external-drive-avatar" aria-hidden="true">{(baidu.account?.nickname || '百').slice(0, 1)}</span>}
              <strong className="external-drive-ellipsis" title={baidu.account?.nickname}>{baidu.account?.nickname || '百度网盘'}</strong>
              <span className="external-drive-kind">{(baidu.account?.vip_type ?? 0) >= 2 ? 'SVIP' : baidu.account?.vip_type === 1 ? 'VIP' : '普通会员'}</span>
            </div>
            <div className="external-drive-actions">
              <LiquidPillButton size="sm" iconOnly aria-label="刷新百度网盘" title="刷新百度网盘" disabled={busy}
                onClick={() => { refresh(); setFileRefresh((value) => value + 1); }}><RefreshCw size={14} /></LiquidPillButton>
              <LiquidPillButton size="sm" variant="ghost" disabled={busy} onClick={() => void disconnect()}>断开连接</LiquidPillButton>
            </div>
          </LiquidSurface>
          {baiduDownloadBlocked && <LiquidSurface className="external-drive-notice" role="note">
            <div>
              <strong>请使用 素幅 桌面版导入百度网盘文件</strong>
              <p>当前网页无法通过 素幅 服务器下载这些文件。打开桌面版可直接从百度网盘下载并导入。</p>
            </div>
            <div className="external-drive-actions">
              <LiquidPillButton size="sm" variant="prominent" onClick={openDesktopForBaidu}>在 素幅 桌面版打开</LiquidPillButton>
              <LiquidPillButton size="sm" variant="ghost" onClick={downloadDesktop}>下载桌面版</LiquidPillButton>
            </div>
          </LiquidSurface>}
          <DriveBrowser key="baidu" drive={{ provider: 'baidu', label: baidu.account?.nickname || '百度网盘' }}
            config={config} destination={destination} refresh={fileRefresh} disabled={Boolean(operation)}
            baiduDownloadBlocked={baiduDownloadBlocked} onClose={onClose} onBusyChange={setTransferBusy} />
        </> : <>
          <div className="external-drive-connections" aria-label="WebDAV 连接">
            {connections.map((connection) => <LiquidPillButton key={connection.id} size="sm" className="has-ellipsis" title={connection.label} disabled={busy}
              active={!addingConnection && activeConnection?.id === connection.id}
              onClick={() => { setConnectionId(connection.id); setAddingConnection(false); setConfirmDelete(undefined); setFeedback(''); }}>
                <span className="external-drive-ellipsis">{connection.label}</span>
              </LiquidPillButton>)}
            <LiquidPillButton size="sm" disabled={busy} onClick={() => { setAddingConnection(true); setConfirmDelete(undefined); setFeedback(''); }}>
              <Plus size={14} />添加连接
            </LiquidPillButton>
            {activeConnection && !addingConnection && <LiquidPillButton size="sm" variant="ghost" iconOnly disabled={busy}
              aria-label={`删除连接 ${activeConnection.label}`} title="删除当前连接" onClick={() => setConfirmDelete(activeConnection.id)}><Trash2 size={14} /></LiquidPillButton>}
          </div>
          {confirmDelete && activeConnection?.id === confirmDelete && <LiquidSurface className="external-drive-notice">
            <p>删除「{activeConnection.label}」连接？已挂载的视频将无法播放。</p>
            <div className="external-drive-actions">
              <LiquidPillButton size="sm" disabled={busy} onClick={() => setConfirmDelete(undefined)}>取消</LiquidPillButton>
              <LiquidPillButton size="sm" variant="danger" disabled={busy} onClick={() => void deleteConnection(confirmDelete)}>删除连接</LiquidPillButton>
            </div>
          </LiquidSurface>}
          {addingConnection || !activeConnection ? <DriveConnectionForm canCancel={Boolean(activeConnection)}
            onCancel={() => setAddingConnection(false)} onSave={saveConnection} /> :
            <DriveBrowser key={`webdav:${activeConnection.id}`} drive={{ provider: 'webdav', id: activeConnection.id, label: activeConnection.label }}
              config={config} destination={destination} refresh={fileRefresh} disabled={Boolean(operation)} onClose={onClose} onBusyChange={setTransferBusy} />}
        </>}
      </>}
    </div>
  </Dialog>;
}

export function ExternalDriveSettingsSection(destination: ExternalDriveWorkspace) {
  const [open, setOpen] = useState(false);
  const { status, error } = useDriveStatus(!open);
  const baidu = status?.baidu;
  const connections = status?.webdav ?? [];

  return <section className="ink-settings-section external-drive-settings" aria-label="外部云盘">
    <h3 className="apple-group-caption">外部云盘</h3>
    <div className="apple-inset-card">
      <div className="apple-row external-drive-settings-row">
        <div className="external-drive-settings-summary">
          {baidu?.allowed_for_user && <p className="apple-row-desc">百度网盘 · {baidu.connected ? `已连接${baidu.account?.nickname ? ` · ${baidu.account.nickname}` : ''}` : baidu.configured ? '未连接' : '服务器尚未配置'}</p>}
          <p className="apple-row-desc">{error || (status ? `WebDAV / OpenList · ${connections.length} 个连接` : '正在读取云盘连接…')}</p>
          {!!connections.length && <ul className="external-drive-settings-connections" aria-label="已连接的 WebDAV 云盘">
            {connections.map(({ id, label }) => <li key={id} className="external-drive-kind" title={label}>{label}</li>)}
          </ul>}
        </div>
        <LiquidPillButton size="sm" onClick={() => setOpen(true)}><Cloud size={14} />管理 / 添加云盘</LiquidPillButton>
      </div>
    </div>
    {open && <ExternalDriveModal {...destination} onClose={() => setOpen(false)} />}
  </section>;
}
