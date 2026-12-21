import { AlertCircle, Check, ChevronDown, ChevronRight, Cloud, Download, ExternalLink, FileText, Film, Folder, Image, LoaderCircle, Presentation, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildDesktopDeepLinkUrl } from '../runtime/deepLink';
import { openExternalUrl } from '../runtime/externalUrl';
import { addResourceToWorkspace, focusOrOpenDockResource } from '../store/library';
import {
  downloadBaiduFile, downloadWebDavFile, ExternalDriveError, listBaiduFiles, listWebDavFiles, resolveIntegrationsConfig,
  type ExternalDriveItem,
} from '../sync/externalDriveClient';
import { externalOriginMatches, normalizeExternalRemotePath, sortVirtualDriveEntries,
  virtualDriveDirectoryKey } from '../sync/virtualDriveFiles';
import type { ExternalDriveSource, ExternalFileOrigin, ExternalFolderMount, InkDocument, StudyWorkspaceConfig,
  WorkspaceResource } from '../types/ink';
import { randomUuid } from '../utils/randomUuid';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSurface } from '../ui/glass/LiquidSurface';

const directoryCache = new Map<string, ExternalDriveItem[]>();
const directoryRequests = new Map<string, Promise<ExternalDriveItem[]>>();
const directoryEpochs = new Map<string, number>();

function isWithinDirectory(path: string, ancestor: string): boolean {
  const normalizedPath = normalizeExternalRemotePath(path);
  const normalizedAncestor = normalizeExternalRemotePath(ancestor);
  return normalizedPath === normalizedAncestor || normalizedPath.startsWith(`${normalizedAncestor === '/' ? '' : normalizedAncestor}/`);
}

function nextRemotePath(parent: string, child: string): string {
  return normalizeExternalRemotePath(`${parent === '/' ? '' : parent}/${child}`);
}

function fileAppearance(name: string) {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (['mp4', 'mkv', 'mov', 'webm', 'm4v'].includes(extension)) return { icon: Film, kind: 'video' as const };
  if (['pdf'].includes(extension)) return { icon: FileText, kind: 'pdf' as const };
  if (['docx'].includes(extension)) return { icon: FileText, kind: 'docx' as const };
  if (['ppt', 'pptx'].includes(extension)) return { icon: Presentation, kind: 'pptx' as const };
  return { icon: Image, kind: 'image' as const };
}

function externalOrigin(mount: ExternalFolderMount, item: ExternalDriveItem): ExternalFileOrigin {
  return { provider: mount.provider, ...(mount.connectionId ? { connectionId: mount.connectionId } : {}),
    remotePath: normalizeExternalRemotePath(item.path), ...(mount.provider === 'baidu' ? { fsId: item.id } : {}),
    fileName: item.name, size: item.size };
}

function matchingResource(config: StudyWorkspaceConfig, mount: ExternalFolderMount, item: ExternalDriveItem): WorkspaceResource | undefined {
  return config.resources.find((resource) => {
    if (externalOriginMatches(resource.externalOrigin, mount, item)) return true;
    const source = resource.externalSource;
    return source?.provider === mount.provider && (source.connectionId ?? '') === (mount.connectionId ?? '')
      && (mount.provider === 'baidu' && source.fsId !== undefined
        ? String(source.fsId) === item.id : normalizeExternalRemotePath(source?.path ?? '') === normalizeExternalRemotePath(item.path));
  });
}

interface VirtualDriveContentsProps {
  workspaceId: string;
  config: StudyWorkspaceConfig;
  documents: readonly InkDocument[];
  groupId: string;
  mount: ExternalFolderMount;
  expanded: boolean;
  refreshKey?: number;
  readOnly: boolean;
  allowFileMaterialization?: boolean;
  onAttachFiles?: (files: File[], groupId: string | null, origins?: ExternalFileOrigin[]) => Promise<WorkspaceResource[]>;
  onError?(message: string): void;
}

export function invalidateVirtualDriveDirectoryCache(mount: ExternalFolderMount, remotePath: string): void {
  const prefix = `${mount.provider}:${mount.connectionId ?? ''}:`;
  for (const key of [...directoryCache.keys(), ...directoryRequests.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const path = key.slice(prefix.length);
    if (!isWithinDirectory(path, remotePath)) continue;
    directoryCache.delete(key);
    directoryEpochs.set(key, (directoryEpochs.get(key) ?? 0) + 1);
  }
}

export function VirtualDriveContents({ workspaceId, config, documents, groupId, mount, expanded, refreshKey = 0, readOnly,
  allowFileMaterialization = true,
  onAttachFiles, onError }: VirtualDriveContentsProps) {
  const [openPaths, setOpenPaths] = useState<Set<string>>(() => new Set());
  const [entries, setEntries] = useState<Record<string, ExternalDriveItem[]>>({});
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [opening, setOpening] = useState<Set<string>>(() => new Set());
  const [desktopRequired, setDesktopRequired] = useState(false);
  const openingRequests = useRef(new Set<string>());
  const itemOrigins = useMemo(() => documents.filter((doc) => doc.externalOrigin), [documents]);

  const loadDirectory = useCallback(async (remotePath: string, force = false) => {
    const key = virtualDriveDirectoryKey(mount.provider, mount.connectionId, remotePath);
    const cached = !force ? directoryCache.get(key) : undefined;
    if (cached) {
      setEntries((previous) => ({ ...previous, [key]: cached }));
      setErrors((previous) => ({ ...previous, [key]: '' }));
      return cached;
    }
    const existingRequest = directoryRequests.get(key);
    if (existingRequest && !force) {
      try {
        const result = await existingRequest;
        setEntries((previous) => ({ ...previous, [key]: result }));
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : '无法读取云盘目录';
        setErrors((previous) => ({ ...previous, [key]: message }));
        return [];
      }
    }
    setLoading((previous) => new Set(previous).add(key));
    setErrors((previous) => ({ ...previous, [key]: '' }));
    const epoch = directoryEpochs.get(key) ?? 0;
    const request = (mount.provider === 'baidu'
      ? listBaiduFiles(resolveIntegrationsConfig(), { dir: remotePath })
      : listWebDavFiles(resolveIntegrationsConfig(), mount.connectionId ?? '', remotePath)).then(({ items }) => sortVirtualDriveEntries(items));
    directoryRequests.set(key, request);
    try {
      const result = await request;
      if ((directoryEpochs.get(key) ?? 0) === epoch) {
        directoryCache.set(key, result);
        setEntries((previous) => ({ ...previous, [key]: result }));
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法读取云盘目录';
      setErrors((previous) => ({ ...previous, [key]: message }));
      return [];
    } finally {
      if (directoryRequests.get(key) === request) directoryRequests.delete(key);
      setLoading((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  }, [mount.connectionId, mount.provider]);

  useEffect(() => {
    if (expanded) void loadDirectory(mount.remotePath);
  }, [expanded, loadDirectory, mount.remotePath]);

  const refresh = useCallback((remotePath: string) => {
    invalidateVirtualDriveDirectoryCache(mount, remotePath);
    const base = `${mount.provider}:${mount.connectionId ?? ''}:`;
    setEntries((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) =>
      !key.startsWith(base) || !isWithinDirectory(key.slice(base.length), remotePath))));
    setErrors((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) =>
      !key.startsWith(base) || !isWithinDirectory(key.slice(base.length), remotePath))));
    const expandedDescendants = [...openPaths].filter((path) => path !== remotePath && isWithinDirectory(path, remotePath));
    for (const path of [remotePath, ...expandedDescendants]) void loadDirectory(path, true);
  }, [loadDirectory, mount, openPaths]);

  useEffect(() => {
    if (expanded && refreshKey > 0) refresh(mount.remotePath);
  }, [expanded, mount.remotePath, refresh, refreshKey]);

  const toggleDirectory = useCallback((remotePath: string) => {
    setOpenPaths((previous) => {
      const next = new Set(previous);
      if (next.has(remotePath)) next.delete(remotePath);
      else next.add(remotePath);
      return next;
    });
    if (!openPaths.has(remotePath)) void loadDirectory(remotePath);
  }, [loadDirectory, openPaths]);

  async function openFile(item: ExternalDriveItem) {
    const key = virtualDriveDirectoryKey(mount.provider, mount.connectionId, item.path);
    if (openingRequests.current.has(key)) return;
    const existing = matchingResource(config, mount, item);
    const childDocument = itemOrigins.find((doc) => externalOriginMatches(doc.externalOrigin, mount, item));
    if (existing) {
      await focusOrOpenDockResource(workspaceId, existing.id);
      return;
    }
    if (childDocument) {
      await focusOrOpenDockResource(workspaceId, childDocument.id);
      return;
    }
    if (readOnly || !allowFileMaterialization) {
      return;
    }
    openingRequests.current.add(key);
    setOpening((previous) => new Set(previous).add(key));
    try {
      const appearance = fileAppearance(item.name);
      if (appearance.kind === 'video') {
        const remote = { path: item.path, size: item.size, label: mount.label };
        const externalSource: ExternalDriveSource = mount.provider === 'baidu'
          ? { provider: 'baidu', fsId: item.id, ...remote }
          : { provider: 'webdav', connectionId: mount.connectionId, ...remote };
        const resource = await addResourceToWorkspace(workspaceId, { id: randomUuid(), kind: 'video', label: item.name,
          createdAt: Date.now(), groupId, externalSource });
        await focusOrOpenDockResource(workspaceId, resource.id);
        return;
      }
      if (!onAttachFiles) throw new Error('当前工作区无法导入云盘文件');
      const controller = new AbortController();
      const file = mount.provider === 'baidu'
        ? await downloadBaiduFile(resolveIntegrationsConfig(), item.id, item.name, { signal: controller.signal })
        : await downloadWebDavFile(resolveIntegrationsConfig(), mount.connectionId ?? '', item.path, item.name, { signal: controller.signal });
      const [resource] = await onAttachFiles([file], groupId, [externalOrigin(mount, item)]);
      if (!resource) throw new Error('无法导入云盘文件');
      await focusOrOpenDockResource(workspaceId, resource.id);
    } catch (error) {
      if (error instanceof ExternalDriveError && error.code === 'DESKTOP_REQUIRED') {
        setDesktopRequired(true);
        return;
      }
      onError?.(error instanceof Error ? error.message : '无法打开云盘文件');
    } finally {
      openingRequests.current.delete(key);
      setOpening((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  }

  function renderDirectory(remotePath: string, depth: number) {
    const key = virtualDriveDirectoryKey(mount.provider, mount.connectionId, remotePath);
    if (loading.has(key)) return <div className="workspace-explorer-cloud-state" role="status">
      <LoaderCircle className="workspace-explorer-cloud-spinner" aria-hidden="true" />正在读取目录…
    </div>;
    if (errors[key]) return <div className="workspace-explorer-cloud-state is-error" role="alert">
      <AlertCircle aria-hidden="true" /><span className="workspace-explorer-label">{errors[key]}</span>
      <button type="button" className="workspace-explorer-icon" aria-label="重试读取云盘目录" title="重试"
        onClick={() => void loadDirectory(remotePath, true)}><RefreshCw aria-hidden="true" /></button>
    </div>;
    const rows = entries[key];
    if (!rows) return null;
    if (!rows.length) return <div className="workspace-explorer-cloud-state">暂无可解析的文档或视频</div>;
    return <div className="workspace-explorer-cloud-entries" data-depth={Math.min(depth, 5)}>
      {rows.map((item) => {
        const itemKey = virtualDriveDirectoryKey(mount.provider, mount.connectionId, item.path);
        const isOpen = openPaths.has(item.path);
        if (item.is_dir) return <div className="workspace-explorer-cloud-branch" key={itemKey}>
          <div className="workspace-explorer-cloud-row">
            <button type="button" className="workspace-explorer-row-main" aria-expanded={isOpen} title={item.name}
              onClick={() => toggleDirectory(item.path)}>
              {isOpen ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
              <Folder aria-hidden="true" className="workspace-explorer-folder" />
              <span className="workspace-explorer-label">{item.name}</span>
            </button>
            <button type="button" className="workspace-explorer-icon workspace-explorer-cloud-refresh" aria-label={`刷新云盘目录 ${item.name}`}
              title="刷新云盘目录" onClick={() => refresh(item.path)}><RefreshCw aria-hidden="true" /></button>
          </div>
          {isOpen && renderDirectory(item.path, depth + 1)}
        </div>;
        const appearance = fileAppearance(item.name);
        const Icon = appearance.icon;
        const cached = Boolean(matchingResource(config, mount, item) || itemOrigins.some((doc) => externalOriginMatches(doc.externalOrigin, mount, item)));
        const pending = opening.has(itemKey);
        return <div className="workspace-explorer-cloud-row" key={itemKey}>
          <button type="button" className="workspace-explorer-row-main workspace-explorer-cloud-file" title={item.name}
          disabled={pending || ((readOnly || !allowFileMaterialization) && !cached)} onClick={() => void openFile(item)}>
            {pending ? <LoaderCircle className="workspace-explorer-cloud-spinner" aria-hidden="true" /> : <Icon aria-hidden="true" />}
            <span className="workspace-explorer-label">{item.name}</span>
            <span className="workspace-explorer-cloud-origin" data-cached={cached || undefined} title={cached ? '已缓存' : '仅云端'}>
              {cached ? <Check aria-hidden="true" /> : <Cloud aria-hidden="true" />}
            </span>
          </button>
        </div>;
      })}
    </div>;
  }

  if (!expanded) return null;
  return <div className="workspace-explorer-cloud-root">
    {renderDirectory(mount.remotePath, 0)}
    {desktopRequired && <LiquidSurface className="workspace-explorer-cloud-desktop" role="note">
      <strong>请在 素幅 桌面版导入百度网盘文件</strong>
      <span>当前网页无法通过 素幅 服务器下载这些文件。打开桌面版可直接下载并导入。</span>
      <div className="workspace-explorer-cloud-desktop-actions">
        <LiquidPillButton size="sm" variant="prominent" onClick={() => {
          window.location.href = buildDesktopDeepLinkUrl(window.location.href);
        }}><ExternalLink size={13} aria-hidden="true" />在 素幅 桌面版打开</LiquidPillButton>
        <LiquidPillButton size="sm" variant="ghost" onClick={() => void openExternalUrl(
          import.meta.env.VITE_DESKTOP_DOWNLOAD_URL || 'https://github.com/jzhoucdt/folven-canvas/releases/latest',
        ).catch(() => onError?.('无法打开桌面版下载页面，请重试'))}>
          <Download size={13} aria-hidden="true" />下载桌面版</LiquidPillButton>
      </div>
    </LiquidSurface>}
  </div>;
}
