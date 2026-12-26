import {
  liveQuery } from 'dexie';
import {
  AlertCircle, ArrowDownToLine, ArrowRight, ArrowUp, BookOpen, Check, CheckSquare, ChevronDown, ChevronRight, CircleHelp, Clock, CloudDownload, Copy, Download,
  FilePlus2, FileText, Folder as FolderIcon, FolderInput, FolderPlus, Hash, LayoutGrid, Layers, Link2, List, Menu, Moon, MoreHorizontal,
  Pencil, Pin, Plus, RotateCcw, Search, Settings, Sparkles, Star, Sun, Tag, Trash2, X, Cloud, CloudCheck, HardDrive, Users, Upload, type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useCanvasInteraction } from '../canvas/canvasInteraction';
import { suiteConfig } from '../config/suiteConfig';
import { inkDb } from '../db/inkDb';
import { cacheCoverDataUrl, coverSyncConnection, fetchCoverThumbnail, readLocalCoverThumbnail } from '../services/coverThumbnailSync';
import { DOC_REF_MIME } from '../store/docRefCards';
import { useInkStore } from '../store/useInkStore';
import { closeTab, deleteFolder, documentOrder, duplicateWorkspace, openTab,
  removeRecent, reorderTabs, saveFolder, showLibrary, updateDocument } from '../store/library';
import { formatTransferBytes, selectActiveUploadForWorkspace, useTransferStore } from '../store/transferStore';
import { isDocumentResource, resolveStudyWorkspace } from '../store/workspaceModel';
import { listAllGroups } from '../store/dockLayout';
import { getTrashCountdown, purgeTrashWorkspaces } from '../store/trashRetention';
import { type DetachedPrivateDraft, type SharedWorkspaceItem, type SyncConfig } from '../sync/syncClient';
import { exportDetachedPrivateDraft, fetchDetachedPrivateDrafts, fetchSharedWithMeWorkspaces } from '../sync/aclClient';
import { evictWorkspaceLocalBlobs, pinWorkspaceOffline, setWorkspaceLocalOnly, uploadWorkspaceToCloud } from '../sync/workspaceCloudState';
import { isCoverBlobHash } from '../sync/workspaceBlobReferences';
import type { SyncProgressState } from '../sync/syncProgress';
import type { Folder, InkDocument } from '../types/ink';
import { captureFolderDrop, extractFolderDrop, type FolderDropExtraction } from '../utils/folderDropImport';
import { mountSpringLens } from '../ui/glass/glassEngine';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { BrandMark } from './BrandMark';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { Dialog } from './Dialog';
import { DocRefDestinationDialog, insertDocRefOnWorkspaceCanvas } from './DocRefDestinationDialog';
import { DocumentBacklinksDialog } from './DocumentBacklinksDialog';
import { BetaBadge } from './BetaBadge';
import { FolderImportInput, FolderImportPicker, type ImportFolders } from './FolderImportPicker';
import { libraryWelcomeCopy, resolveLibrarySidebarStatus, resolveLibraryWelcomeLocale, resolveLibraryWelcomeState } from './libraryWelcomeState';
import { MarginControl } from './MarginControl';
import { Popover } from './Popover';
import { AccountBadge, AppSwitcher, openFolvenAccountSettings } from './SuiteControls';
import { TransferStatusPill } from './TransferStatusPill';
import { WindowControls, WindowDragRegion } from './WindowControls';
import { getWorkspaceDropFiles, hasWorkspaceFileDrag } from './WorkspaceExplorer';
import { WorkspaceInitMorphCard } from './WorkspaceInitMorphCard';
import { triggerWorkspaceExpandTransition, type RectLike } from './workspaceTransitionMotion';
import './libraryView.css';
import './libraryWelcome.css';

export type LibraryFilter =
  | { kind: 'all' | 'recent' | 'starred' | 'trash' | 'shared' }
  | { kind: 'folder' | 'tag'; value: string };

export type LibrarySort = 'recent' | 'updated' | 'created' | 'title';
const sortOptions = [
  { value: 'recent', label: '最近打开' }, { value: 'updated', label: '最近修改' },
  { value: 'created', label: '创建时间' }, { value: 'title', label: '名称' },
] as const;
const viewOptions = [
  { value: 'grid', label: '网格', icon: LayoutGrid }, { value: 'list', label: '列表', icon: List },
] as const;
const workspaceFilters = [
  { id: 'all', label: '全部' },
  { id: 'workspace', label: '工作区' },
  { id: 'boards', label: '纯画布' },
  { id: 'pdf', label: 'PDF' },
] as const;
type WorkspaceFilter = typeof workspaceFilters[number]['id'];

function describeWorkspace(doc: InkDocument, children: InkDocument[]) {
  const config = resolveStudyWorkspace(doc, children);
  const sources = config.resources.filter(isDocumentResource);
  const canvases = config.resources.filter(({ kind }) => kind === 'canvas');
  const groupCount = config.groups?.length ?? 0;
  const legacyPdf = !doc.workspace && doc.kind === 'pdf' && sources.length === 1 && !children.length;
  const standalone = config.mode === 'quick-pdf' || legacyPdf;
  const category = standalone ? 'pdf' : !sources.length && canvases.length && !groupCount ? 'boards' : 'workspace';
  const members = [doc, ...children.filter(({ trashedAt }) => trashedAt === null)];
  const reader = standalone ? members.find(({ id }) => id === (sources[0]?.docId ?? sources[0]?.id)) : undefined;
  const hasCover = (member: InkDocument) => !!member.coverDataUrl || isCoverBlobHash(member.coverBlobSha256);
  const badge = [sources.length && `${sources.length} 资料`, groupCount && `${groupCount} 分组`,
    canvases.length && `${canvases.length} 画布`].filter(Boolean).join(' · ');
  return { category, sources, reader, badge, paneCount: listAllGroups(config.dockRoot).length,
    artboard: canvases[0]?.artboard ?? doc.artboard, relatedDocIds: members.map(({ id }) => id),
    hashes: members.flatMap(({ sourceSha256 }) => sourceSha256 ? [sourceSha256] : []),
    cover: reader && hasCover(reader) ? reader : members.find(hasCover) ?? reader ?? doc };
}

type ShelfSummary = ReturnType<typeof describeWorkspace>;

function shelfSummaries(documents: InkDocument[], ids?: string[]) {
  const children = new Map<string, InkDocument[]>();
  const roots: InkDocument[] = [];
  for (const doc of documents) {
    if (!doc.parentWorkspaceId) {
      if (!ids || ids.includes(doc.id)) roots.push(doc);
      continue;
    }
    const list = children.get(doc.parentWorkspaceId) ?? [];
    list.push(doc);
    children.set(doc.parentWorkspaceId, list);
  }
  return new Map(roots.map((root) => [root.id, describeWorkspace(root, children.get(root.id) ?? [])]));
}

const documentDragType = 'application/x-inkos-documents';
const folderPalette = ['#007AFF', '#0D9488', '#D97706', '#DC2626', '#2563EB', '#9E4873', '#367144', '#64748B'];

function idPaletteIndex(id: string, size: number): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return Math.abs(hash) % size;
}

/** Stable folder colour derived from its id, so folders get a colour dot without a schema change. */
export function folderColor(id: string): string {
  return folderPalette[idPaletteIndex(id, folderPalette.length)];
}

export function recentDocuments(documents: InkDocument[], ids: string[]): InkDocument[] {
  const positions = new Map(ids.map((id, index) => [id, index]));
  return documents.filter((doc) => doc.trashedAt === null && positions.has(doc.id))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || positions.get(a.id)! - positions.get(b.id)!);
}

export function sortDocuments(documents: InkDocument[], sort: LibrarySort): InkDocument[] {
  const pinned = (a: InkDocument, b: InkDocument) => Number(b.pinned) - Number(a.pinned);
  const compare: Record<LibrarySort, (a: InkDocument, b: InkDocument) => number> = {
    recent: documentOrder,
    updated: (a, b) => pinned(a, b) || b.updatedAt - a.updatedAt,
    created: (a, b) => pinned(a, b) || b.createdAt - a.createdAt,
    title: (a, b) => pinned(a, b) || a.title.localeCompare(b.title, 'zh-CN'),
  };
  return [...documents].sort(compare[sort]);
}

const relativeTime = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
export function formatRelative(time: number, now = Date.now()): string {
  if (!Number.isFinite(time) || time <= 0) return '—';
  const seconds = Math.round((time - now) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [['second', 60], ['minute', 60], ['hour', 24], ['day', 7], ['week', 4.35], ['month', 12]];
  let value = seconds;
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) return unit === 'second' ? '刚刚' : relativeTime.format(Math.round(value), unit);
    value /= size;
  }
  return relativeTime.format(Math.round(value), 'year');
}

export function RecentDropdown({ menuRow = false }: { menuRow?: boolean } = {}) {
  const documents = useInkStore((state) => state.documents);
  const ids = useInkStore((state) => state.recentIds);
  const recent = recentDocuments(documents, ids);
  const trigger = menuRow
    ? <span className="flex min-w-0 items-center gap-2"><Clock className="h-3.5 w-3.5 shrink-0 text-[var(--ink-text-muted)]" strokeWidth={1.5} /><span className="truncate">最近打开</span></span>
    : <Clock className="h-[15px] w-[15px]" strokeWidth={1.5} />;
  return <Popover label="最近打开" trigger={trigger} align="end"
    triggerClassName={menuRow ? 'flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]' : undefined}>
    <div className="grid w-[260px] gap-0.5">
      <div className="px-2 pb-1 text-[11px] font-medium text-[var(--ink-text-muted)]">最近打开</div>
      {recent.map((doc) => <div key={doc.id} className="group flex items-center gap-0.5 rounded-[7px] hover:bg-[var(--ink-subtle)]">
        <button type="button" onClick={() => openTab(doc.id)}
          className="min-w-0 flex-1 truncate px-2 py-1.5 text-left text-[12.5px] text-[var(--ink-text-primary)]">{doc.title}</button>
        <MiniIcon label={doc.pinned ? '取消固定' : '固定'} pressed={doc.pinned} onClick={() => void updateDocument(doc.id, { pinned: !doc.pinned })}>
          <Pin className="h-3 w-3" strokeWidth={1.5} /></MiniIcon>
        <MiniIcon label="移出最近打开" onClick={() => removeRecent(doc.id)}><X className="h-3 w-3" strokeWidth={1.5} /></MiniIcon>
      </div>)}
      {!recent.length && <p className="m-0 px-2 py-3 text-[12px] text-[var(--ink-text-muted)]">暂无最近打开的文档</p>}
      {recent.some((doc) => !doc.pinned) && <button type="button" onClick={() => removeRecent()}
        className="mt-1 rounded-[7px] border-t border-[var(--ink-border)] px-2 pt-2 pb-1 text-left text-[11.5px] text-[var(--ink-text-secondary)] hover:text-[var(--ink-text-primary)]">
        清除未固定历史</button>}
    </div>
  </Popover>;
}

function MiniIcon({ label, pressed, onClick, children }: { label: string; pressed?: boolean; onClick(): void; children: ReactNode }) {
  return <button type="button" aria-label={label} title={label} aria-pressed={pressed} onClick={onClick}
    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] transition-colors ${pressed
      ? 'text-[var(--accent)]' : 'text-[var(--ink-text-muted)] hover:bg-[var(--ink-surface)] hover:text-[var(--ink-text-primary)]'}`}>
    {children}
  </button>;
}

/** Document tabs for the editor top bar; drag to reorder. */
export function WorkspaceTabs() {
  const openIds = useInkStore((state) => state.openTabIds);
  const active = useInkStore((state) => state.activeTabId);
  const documents = useInkStore((state) => state.documents);
  const summaries = useMemo(() => shelfSummaries(documents, openIds), [documents, openIds]);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = strip.current;
    const selected = list?.querySelector('[aria-selected="true"]');
    if (!list || !selected) return;
    const revealSelected = () => selected.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    revealSelected();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(revealSelected);
    observer.observe(list);
    return () => observer.disconnect();
  }, [active, openIds]);
  return <div ref={strip} className="ink-workspace-tabs flex min-w-0 items-center gap-1 overflow-x-auto" role="tablist" aria-label="工作区标签页">
    {openIds.map((id) => {
      const doc = documents.find((item) => item.id === id);
      if (!doc) return null;
      const selected = id === active;
      const category = summaries.get(id)?.category;
      const Icon = category === 'boards' ? Sparkles : category === 'pdf' ? FileText : Layers;
      return <div key={id} role="tab" aria-selected={selected} draggable
        onDragStart={(event) => { event.dataTransfer.setData('application/x-inkos-tab', id); event.dataTransfer.effectAllowed = 'move'; }}
        onDragOver={(event) => { if (event.dataTransfer.types.includes('application/x-inkos-tab')) event.preventDefault(); }}
        onDrop={(event) => {
          const tab = event.dataTransfer.getData('application/x-inkos-tab');
          if (tab) { event.preventDefault(); event.stopPropagation(); reorderTabs(tab, id); }
        }}
        className={`ink-workspace-tab group flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-[12px] transition-colors ${selected
          ? 'bg-[var(--ink-subtle)] font-medium text-[var(--ink-text-primary)]'
          : 'text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)]/60 hover:text-[var(--ink-text-primary)]'}`}>
        <button type="button" title={doc.title} aria-current={selected ? 'page' : undefined} onClick={() => openTab(id)}
          className="flex min-w-0 items-center gap-1.5 truncate text-left">
          <Icon className="h-3 w-3 shrink-0 text-[var(--accent)]" strokeWidth={1.5} />
          <span className="ink-workspace-tab-title min-w-0 truncate">{doc.title}</span>
        </button>
        <button type="button" onClick={() => closeTab(id)} aria-label={`关闭 ${doc.title}`} title="关闭标签页"
          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--ink-text-muted)] transition-opacity hover:bg-black/5 hover:text-[var(--ink-text-primary)] focus-visible:opacity-100 dark:hover:bg-white/10 ${selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
          <X className="h-2.5 w-2.5" strokeWidth={1.5} />
        </button>
      </div>;
    })}
  </div>;
}

type Edit = { kind: 'rename' | 'move' | 'tags'; doc: InkDocument }
  | { kind: 'folder'; folder?: Folder; parentId: string | null }
  | { kind: 'delete'; ids: string[]; all?: boolean } | { kind: 'delete-folder'; folder: Folder };

const fieldClass = 'h-9 w-full rounded-[8px] border border-[var(--ink-border)] bg-[var(--ink-canvas)] px-2.5 text-[12.5px] text-[var(--ink-text-primary)]';
const GLASS_BTN_STYLE = { boxShadow: 'inset 0 0.5px 0 var(--lg-rim-top), var(--lg-shadow-sm)' } as const;
export const primaryButtonClass = 'lg-control lg-pill-button lg-btn-prominent is-prominent is-md lib-glass-primary-btn';
export const secondaryButtonClass = 'lg-control lg-pill-button is-subtle is-md lib-glass-pill-btn';

type GlassActionProps = Omit<ComponentProps<typeof LiquidPillButton>, 'variant'> & { variant?: 'subtle' | 'danger' };

function GlassAction({ variant = 'subtle', size = 'sm', style, ...props }: GlassActionProps) {
  return <LiquidPillButton {...props} size={size} variant={variant}
    style={{ ...GLASS_BTN_STYLE, ...(variant === 'danger' && { background: 'var(--lg-control-bg)' }), ...style }} />;
}

function EditLibrary({ edit, folders, close, onFolderDeleted }: {
  edit: Edit; folders: Folder[]; close(): void; onFolderDeleted(folder: Folder): void;
}) {
  const [value, setValue] = useState(() => {
    if (edit.kind === 'rename') return edit.doc.title;
    if (edit.kind === 'tags') return edit.doc.tags.join(', ');
    if (edit.kind === 'move') return edit.doc.folderId ?? '';
    if (edit.kind === 'folder') return edit.folder?.name ?? '';
    return '';
  });
  const labels = {
    rename: '重命名文档', tags: '编辑标签', move: '移动到文件夹', folder: edit.kind === 'folder' && edit.folder ? '重命名文件夹' : '新建文件夹',
    delete: '永久删除', 'delete-folder': '删除文件夹',
  };
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const destructive = edit.kind.startsWith('delete');
  async function submit() {
    setSaving(true);
    try {
      if (edit.kind === 'rename' && value.trim()) await updateDocument(edit.doc.id, { title: value.trim() });
      if (edit.kind === 'tags') await updateDocument(edit.doc.id, { tags: [...new Set(value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))] });
      if (edit.kind === 'move') await updateDocument(edit.doc.id, { folderId: value || null });
      if (edit.kind === 'folder' && value.trim()) await saveFolder(value.trim(), edit.parentId, edit.folder?.id);
      if (edit.kind === 'delete') {
        await purgeTrashWorkspaces(edit.ids, undefined, edit.all);
      }
      if (edit.kind === 'delete-folder') {
        await deleteFolder(edit.folder.id);
        onFolderDeleted(edit.folder);
      }
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setSaving(false);
    }
  }
  return <Dialog title={labels[edit.kind]} onClose={close} className="ink-compact-dialog">
    <form className="grid gap-3 py-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      {(edit.kind === 'rename' || edit.kind === 'tags' || edit.kind === 'folder') && <label className="block">
        <span className="mb-1 block text-[11.5px] text-[var(--ink-text-secondary)]">{edit.kind === 'tags' ? '标签（以逗号分隔）' : '名称'}</span>
        <input className={fieldClass} autoFocus required={edit.kind !== 'tags'} value={value} onChange={(event) => setValue(event.currentTarget.value)} />
      </label>}
      {edit.kind === 'move' && <div className="block">
        <span className="mb-1 block text-[11.5px] text-[var(--ink-text-secondary)]">文件夹</span>
        <LiquidSelect fullWidth ariaLabel="文件夹" value={value} onChange={setValue} options={[
          { value: '', label: '书架根目录' },
          ...folderRows(folders).map(({ folder, depth }) => ({ value: folder.id, label: `${'　'.repeat(depth)}${folder.name}` })),
        ]} />
      </div>}
      {edit.kind === 'delete' && <p className="m-0 text-[13px] text-[var(--ink-text-secondary)]">永久删除 {edit.ids.length} 份文档及其批注？此操作无法撤销。</p>}
      {edit.kind === 'delete-folder' && <p className="m-0 text-[13px] text-[var(--ink-text-secondary)]">删除「{edit.folder.name}」？文档和子文件夹会移到上一级。</p>}
      {error && <p role="alert" className="m-0 text-[12px] text-red-600 dark:text-red-400">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <GlassAction onClick={close}>取消</GlassAction>
        {destructive ? <GlassAction variant="danger" type="submit" disabled={saving}>删除</GlassAction>
          : <LiquidPillButton variant="prominent" size="sm" type="submit" disabled={saving}>保存</LiquidPillButton>}
      </div>
    </form>
  </Dialog>;
}
function folderRows(folders: Folder[]) {
  const seen = new Set<string>();
  const known = new Set(folders.map((folder) => folder.id));
  const ordered = [...folders].sort((a, b) => a.name.localeCompare(b.name));
  const children = new Map<string | null, Folder[]>();
  for (const folder of ordered) {
    const parent = folder.parentId && known.has(folder.parentId) ? folder.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(folder);
    children.set(parent, list);
  }
  const rows: { folder: Folder; depth: number }[] = [];
  function visit(folder: Folder, depth: number) {
    if (seen.has(folder.id)) return;
    seen.add(folder.id);
    rows.push({ folder, depth });
    for (const child of children.get(folder.id) ?? []) visit(child, depth + 1);
  }
  for (const folder of children.get(null) ?? []) visit(folder, 0);
  for (const folder of ordered) visit(folder, 0);
  return rows;
}

const collapsedFoldersStorageKey = 'inkos.library.collapsedFolders.v1';

function readCollapsedFolders(): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(collapsedFoldersStorageKey) ?? '[]');
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
  } catch { return new Set(); }
}

function folderAncestorIds(folderId: string, folders: Folder[]): string[] {
  const ancestors: string[] = [];
  const seen = new Set([folderId]);
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  let parentId = byId.get(folderId)?.parentId;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    ancestors.push(parentId);
    parentId = byId.get(parentId)?.parentId;
  }
  return ancestors;
}

function collectFolderDocuments(folder: Folder | undefined, folders: Folder[], documents: InkDocument[]) {
  if (!folder) return [];
  const ids = new Set([folder.id]);
  for (const id of ids) for (const child of folders) if (child.parentId === id) ids.add(child.id);
  return documents.filter((doc) => doc.folderId && ids.has(doc.folderId)).sort(documentOrder);
}

const stationeryCovers = [
  {
    ruling: 'grid',
    sketch: 'M177 143h100m-88 10V62m-1 69c18 4 26-5 34-19s11-33 38-37',
    notes: 'M53 65q8-12 12-1t13-3m7 0q7 6 13-2m7 0q8-7 12 0m-63 21h15m5 0q5-8 9 0t10-2m8 2h14m-61 23q6-7 10-1t12-3m7-5h15m-15 11h14m6-4 4 4 6-12h18m-77 31h66',
    accent: 'M232 102q14-1 25 4',
  },
  {
    ruling: 'lines',
    sketch: 'M215 87h24v29h-24zm24 14h27m-3-3 3 3-3 3m-37 12v15h34m-11-47 7-7h18',
    notes: 'M53 61c7-12 14-10 10-3s1 8 7 0q7-6 11 0t13-2m6 0q9-9 12-1t16-3m9 2q8 9 17-2m-100 22q6-10 9-2t14-2m7 1q8-7 12 0t13-2m9 1q7-4 13 0m-77 25q8-9 13-1t13-3m7 1h38m-71 17q7-7 13-1t12-2m10 1q7-8 12-2t14-2m-59 27h76',
    accent: 'M30 91q-5 5 0 8m2-4h13',
  },
  {
    ruling: 'dots',
    sketch: 'M164 115h27l26-38h37m-63 38 26 29h37m-4-3 4 3-4 3m-33-70 37 37m-6-1 6 1-1-6M161 115a3 3 0 1 0-6 0 3 3 0 1 0 6 0m33 0a3 3 0 1 0-6 0 3 3 0 1 0 6 0m26-38a3 3 0 1 0-6 0 3 3 0 1 0 6 0m37 0a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
    notes: 'M54 64h17m6 0q6-8 11-1t13-2m7 0h20m-74 23q7-11 13-2t14-1m9 1h12m-49 23h51m-51 17q8-8 13-1t13-2m8 2q7-7 16-2',
    accent: 'M239 91q0 7-7 9',
  },
  {
    ruling: 'grid',
    sketch: 'M159 137h122m-9-4 9 4-9 4m-97 10V60m-4 8 4-8 4 8m5 62c40 0 64-14 81-57m-67 64v-4m21 4v-4m22 4v-4m-66-22h4m-4-19h4',
    notes: 'M53 65q8-10 12-2t15-3m5 0h16m8 0q8-5 15 1m-71 22h34m7 0q6-8 12-2t14-2m-65 21q5-5 11 0t13-2m11 3h11m5-2 5 7 8-16h17m-82 36h62',
    accent: 'M211 125l49-32',
  },
] as const;

function DocumentCover({ doc }: { doc: InkDocument }) {
  const rulingId = useId();
  const placeholder = useRef<SVGSVGElement>(null);
  const settings = useInkStore((state) => state.workspaceSettings);
  const connection = coverSyncConnection(settings);
  const { id, coverDataUrl, coverBlobSha256: hash, syncState } = doc;
  const { serverUrl, authToken, accountId } = connection ?? {};
  useEffect(() => {
    if (coverDataUrl || !isCoverBlobHash(hash)) return;
    let active = true;
    let observer: IntersectionObserver | undefined;
    const cache = (url: string) => cacheCoverDataUrl(id, hash, url);
    const download = async () => {
      if (!active) return;
      const url = await fetchCoverThumbnail(hash);
      if (active && url) await cache(url);
    };
    void readLocalCoverThumbnail(hash).then(async (url) => {
      if (!active) return;
      if (url) { await cache(url); return; }
      if (!serverUrl || !authToken || syncState === 'local-only') return;
      if (typeof IntersectionObserver !== 'function' || !placeholder.current) { await download(); return; }
      observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer?.disconnect();
        void download().catch(() => undefined);
      }, { rootMargin: '160px' });
      observer.observe(placeholder.current);
    }).catch(() => undefined);
    return () => { active = false; observer?.disconnect(); };
  }, [id, hash, coverDataUrl, syncState, serverUrl, authToken, accountId]);
  if (doc.coverDataUrl) {
    return <img className="lib-captured-cover" src={doc.coverDataUrl} alt="" loading="lazy" decoding="async" draggable={false} />;
  }
  const { ruling, sketch, notes, accent } = stationeryCovers[idPaletteIndex(doc.id, stationeryCovers.length)];
  return <svg ref={placeholder} className="lib-notebook-cover" viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <pattern id={rulingId} width="12" height={ruling === 'lines' ? 18 : 12} patternUnits="userSpaceOnUse">
        {ruling === 'dots' ? <circle cx="6" cy="6" r="0.7" fill="var(--lib-ink-muted)" />
          : <path d={ruling === 'lines' ? 'M0 .5h12' : 'M.5 12V.5H12'} fill="none" stroke="var(--lib-ink-muted)" strokeWidth="0.65" />}
      </pattern>
    </defs>
    <rect width="320" height="200" fill={`url(#${rulingId})`} opacity="0.22" />
    <path d="M38 0v200" stroke="var(--lib-ink-muted)" strokeWidth="0.7" opacity="0.52" />
    <g fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path d={notes} stroke="var(--lib-ink-primary)" strokeWidth="1.05" />
      <path d={sketch} stroke="var(--lib-ink-muted)" strokeWidth="0.95" />
      <path d={accent} stroke="var(--accent)" strokeWidth="1.15" opacity="0.68" />
    </g>
  </svg>;
}

function FolderPreview({ covers, folders }: { covers: InkDocument[]; folders: Folder[] }) {
  if (!covers.length && !folders.length) {
    return <span className="lib-folder-preview is-empty" aria-hidden="true">
      <FolderIcon size={40} strokeWidth={1.25} fill="currentColor" fillOpacity={0.14} />
    </span>;
  }
  const tiles = [
    ...covers.map((doc) => <DocumentCover key={doc.id} doc={doc} />),
    ...folders.slice(0, 4 - covers.length).map((folder) =>
      <FolderIcon key={folder.id} size={22} strokeWidth={1.5} color={folderColor(folder.id)} />),
  ];
  return <span className="lib-folder-preview" aria-hidden="true">
    {Array.from({ length: 4 }, (_, index) =>
      <span key={index} className="lib-folder-preview-tile">{tiles[index]}</span>)}
  </span>;
}

interface MenuItem { label: string; icon: LucideIcon; run(): void; danger?: boolean; disabled?: boolean }

function CardMenu({ label, items, contextPoint, closeContext }: { label: string; items: MenuItem[];
  contextPoint?: { x: number; y: number }; closeContext?(): void }) {
  const [expanded, setExpanded] = useState(false);
  const open = expanded || Boolean(contextPoint);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useCallback(() => { setExpanded(false); closeContext?.(); }, [closeContext]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) close(); };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open, close]);
  const actions = open && <LiquidSurface ref={menu} tier="modal" bucket="lg-refract-card" role="menu" aria-label={label}
    className={`lib-card-menu${contextPoint ? ' lib-document-context-menu' : ''}`} style={contextPoint ? {
      left: Math.max(8, Math.min(contextPoint.x, window.innerWidth - 310)),
      top: Math.max(8, Math.min(contextPoint.y, window.innerHeight - 420)),
    } : undefined}>
    <div className="lib-card-menu-items">
      {items.map(({ label: text, icon: Icon, run, danger, disabled }) => <GlassAction key={text} role="menuitem"
        disabled={disabled} variant={danger ? 'danger' : 'subtle'} onClick={() => { close(); run(); }}>
        <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} /><span>{text}</span>
      </GlassAction>)}
    </div>
  </LiquidSurface>;
  return <div className="relative" ref={root}>
    <GlassAction iconOnly aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open}
      className="lib-card-menu-trigger" onClick={() => setExpanded((value) => !value)}>
      <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.5} />
    </GlassAction>
    {contextPoint ? createPortal(actions, document.body) : actions}
  </div>;
}
type AttachFolders = (workspaceId: string, extraction: Promise<FolderDropExtraction>) => Promise<void>;

function DocumentCard({ doc, view, selecting, selected, syncEnabled, cloudOnly, toggle, retry, edit, exportDocument, reportError, startDrag, endDrag,
  summary, attach, onAttachFiles, onAttachFolders, onInsertDocRef, onDocRefDrop, onViewBacklinks }: {
  doc: InkDocument; view: 'grid' | 'list'; selecting: boolean; selected: boolean; syncEnabled: boolean; cloudOnly: boolean;
  toggle(): void; retry(): void; edit(edit: Edit): void; exportDocument(): void; reportError(error: unknown): void;
  startDrag(event: DragEvent<HTMLElement>): void; endDrag(): void; summary: ShelfSummary;
  /** `+ 添加资料`: attach a PDF / PPTX / DOCX, upgrading a single-doc card into a multi-resource workspace. */
  attach?(): void;
  onAttachFiles?(workspaceId: string, files: File[]): Promise<void>;
  onAttachFolders?: AttachFolders;
  onInsertDocRef(): void;
  onDocRefDrop(docId: string): void;
  onViewBacklinks(): void;
}) {
  const trashed = doc.trashedAt !== null;
  const settings = useInkStore((state) => state.workspaceSettings);
  const [cloudActionBusy, setCloudActionBusy] = useState(false);
  const [contextPoint, setContextPoint] = useState<{ x: number; y: number }>();
  const config: SyncConfig | undefined = settings.syncEnabled && settings.serverUrl.trim()
    ? { serverUrl: settings.serverUrl, authToken: settings.authToken || undefined, accountId: settings.accountId } : undefined;
  const closeContext = useCallback(() => setContextPoint(undefined), []);
  const contextProps = { onContextMenu(event: MouseEvent<HTMLElement>) {
    if (selecting) return;
    event.preventDefault();
    setContextPoint({ x: event.clientX, y: event.clientY });
  } };
  async function runCloudAction(action: () => Promise<unknown>) {
    setCloudActionBusy(true);
    try { await action(); } catch (error) { reportError(error); }
    finally { setCloudActionBusy(false); }
  }
  const [dropKind, setDropKind] = useState<'files' | 'doc-ref' | null>(null);
  const dropProps = !trashed ? {
    'data-file-drop-active': dropKind === 'files' ? 'true' : undefined,
    'data-doc-ref-drop-active': dropKind === 'doc-ref' ? 'true' : undefined,
    onDragOver(event: DragEvent<HTMLElement>) {
      const docRef = !selecting && event.dataTransfer.types.includes(DOC_REF_MIME);
      if (!docRef && (!(onAttachFiles || onAttachFolders) || !hasWorkspaceFileDrag(event.dataTransfer))) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
      setDropKind(docRef ? 'doc-ref' : 'files');
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      setDropKind(null);
    },
    onDrop(event: DragEvent<HTMLElement>) {
      setDropKind(null);
      if (event.dataTransfer.types.includes(DOC_REF_MIME)) {
        if (selecting) return;
        const docId = event.dataTransfer.getData(DOC_REF_MIME);
        event.preventDefault();
        event.stopPropagation();
        if (docId && docId !== doc.id) onDocRefDrop(docId);
        return;
      }
      if (!(onAttachFiles || onAttachFolders) || !hasWorkspaceFileDrag(event.dataTransfer)) return;
      const captured = onAttachFolders && captureFolderDrop(event.dataTransfer);
      const files = getWorkspaceDropFiles(event.dataTransfer);
      if (!captured?.hasFolders && !files.length) return;
      event.preventDefault();
      event.stopPropagation();
      if (captured?.hasFolders && onAttachFolders) void onAttachFolders(doc.id, extractFolderDrop(captured)).catch(reportError);
      else if (files.length) void onAttachFiles?.(doc.id, files).catch(reportError);
    },
  } : {};
  const dropBadge = dropKind && <span className="ink-library-file-drop-badge">
    {dropKind === 'doc-ref' ? '松手插入文档引用卡' : '松手追加资料到此专题'}
  </span>;
  const previews = trashed || summary.category === 'pdf' ? [] : summary.sources;
  const resourcePreview = previews.length > 0 && <div className="ink-library-resource-preview" aria-label="附加资料">
    {previews.slice(0, 3).map((resource) => <span key={resource.id} title={resource.label}>
      <FileText size={11} aria-hidden="true" strokeWidth={1.5} /><span>{resource.label}</span>
    </span>)}
    {previews.length > 3 && <span className="font-mono-tabular">+{previews.length - 3}</span>}
  </div>;
  const { relatedDocIds, reader, artboard } = summary;
  const transferItems = useTransferStore((state) => state.items);
  const uploadProgress = useMemo(() => selectActiveUploadForWorkspace(transferItems, doc.id, relatedDocIds),
    [transferItems, doc.id, relatedDocIds]);
  const workspaceBadge = trashed || summary.category === 'pdf' ? null : summary.badge;
  const duplicate = async () => {
    const copy = await duplicateWorkspace(doc, { title: `${doc.title} 副本`, folderId: doc.folderId });
    openTab(copy.id);
  };
  const activate = (event: MouseEvent<HTMLButtonElement>) => {
    if (selecting) { toggle(); return; }
    if (trashed) return;
    const rect = event.currentTarget.closest('.ink-library-workspace-card')?.getBoundingClientRect();
    if (rect) triggerWorkspaceExpandTransition({ rect, title: doc.title, coverDataUrl: summary.cover.coverDataUrl,
      borderRadius: view === 'list' ? 16 : 20, sourceKind: 'card' });
    openTab(doc.id);
  };
  const items: MenuItem[] = trashed ? [
    { label: '还原', icon: RotateCcw, run: () => void updateDocument(doc.id, { trashedAt: null }).catch(reportError) },
    { label: '导出', icon: Download, run: exportDocument },
    { label: '永久删除', icon: Trash2, danger: true, run: () => edit({ kind: 'delete', ids: [doc.id] }) },
  ] : [
    { label: '打开', icon: BookOpen, run: () => openTab(doc.id) },
    ...(attach && !doc.parentWorkspaceId ? [{ label: '+ 添加资料', icon: FilePlus2, run: attach }] : []),
    { label: '插入文档引用卡', icon: Link2, run: onInsertDocRef },
    { label: '查看引用', icon: Link2, run: onViewBacklinks },
    { label: '重命名', icon: Pencil, run: () => edit({ kind: 'rename', doc }) },
    { label: '复制文档', icon: Copy, run: () => void duplicate().catch(reportError) },
    { label: '导出', icon: Download, run: exportDocument },
    { label: '移动到文件夹', icon: FolderInput, run: () => edit({ kind: 'move', doc }) },
    { label: '编辑标签', icon: Tag, run: () => edit({ kind: 'tags', doc }) },
    { label: doc.pinned ? '取消固定' : '固定到顶部', icon: Pin, run: () => void updateDocument(doc.id, { pinned: !doc.pinned }).catch(reportError) },
    { label: '仅存本地', icon: HardDrive, disabled: cloudActionBusy || doc.syncState === 'local-only',
      run: () => void runCloudAction(() => setWorkspaceLocalOnly(doc.id, config)) },
    { label: '上传至云端', icon: Upload, disabled: cloudActionBusy || !config || doc.syncState === 'synced' || doc.syncState === 'pinned-offline',
      run: () => void runCloudAction(() => uploadWorkspaceToCloud(doc.id, config)) },
    { label: '释放本机空间（仅留云端）', icon: Cloud, disabled: cloudActionBusy || !['synced', 'pinned-offline'].includes(doc.syncState),
      run: () => void runCloudAction(() => evictWorkspaceLocalBlobs(doc.id)) },
    { label: '下载到本地离线保存（固定本机）', icon: CloudDownload,
      disabled: cloudActionBusy || !config || doc.syncState === 'local-only' || doc.syncState === 'pinned-offline',
      run: () => void runCloudAction(() => pinWorkspaceOffline(doc.id, config)) },
    { label: '移到回收站', icon: Trash2, danger: true, run: () => void updateDocument(doc.id, { trashedAt: Date.now() }).catch(reportError) },
  ];
  const subtitle = summary.category === 'pdf' ? 'PDF' : `工作区 · ${summary.paneCount} 栏`;
  const description = doc.description?.trim();
  const updated = formatRelative(Math.max(doc.updatedAt, doc.lastOpenedAt, doc.createdAt));
  const progress = reader && reader.pageCount > 1 ? Math.round(Math.min(1, reader.readingState.page / reader.pageCount) * 100) : null;
  const meta = summary.category === 'boards' ? (artboard && artboard.preset !== 'infinite' ? artboard.preset.toUpperCase() : '无限画布')
    : reader && reader.pageCount > 0 ? `P.${Math.min(reader.readingState.page, reader.pageCount)} / ${reader.pageCount}` : '';
  const uploadPercent = uploadProgress ? Math.round(uploadProgress.percent) : 0;
  const uploadBytes = uploadProgress && [formatTransferBytes(uploadProgress.loadedBytes),
    ...(uploadProgress.totalBytes > 0 ? [formatTransferBytes(uploadProgress.totalBytes)] : [])].join(' / ');
  const uploadTrack = uploadProgress && <span role="progressbar" aria-label={`上传 ${doc.title}`}
    aria-valuenow={uploadProgress.totalBytes > 0 ? uploadPercent : undefined}
    className="block h-[3px] w-full overflow-hidden rounded-full bg-[var(--ink-subtle)]">
    <span className="block h-full rounded-full bg-[var(--accent)] transition-[width] duration-300 motion-reduce:transition-none"
      style={{ width: `${uploadProgress.percent}%` }} />
  </span>;
  const uploadLabel = uploadProgress && <span className="inline-flex shrink-0 items-center gap-1">
    <ArrowUp className="h-[11px] w-[11px] text-[var(--accent)]" aria-hidden="true" strokeWidth={1.5} />上传中
    <span className="font-mono-tabular">{uploadPercent}%</span>
  </span>;
  const countdown = trashed ? getTrashCountdown(doc.trashedAt!) : undefined;
  const cloudState = doc.pinnedOffline || doc.syncState === 'pinned-offline' ? 'pinned-offline'
    : doc.syncState === 'local-only' || (!syncEnabled && doc.syncState === 'unsynced') ? 'local-only'
    : doc.syncState === 'cloud-only' || cloudOnly ? 'cloud-only' : doc.syncState;
  const statePresentation = cloudState === 'local-only' ? { icon: HardDrive, label: '仅存本地' }
    : cloudState === 'pinned-offline' ? { icon: Pin, label: '固定离线' }
    : cloudState === 'cloud-only' ? { icon: CloudDownload, label: '仅留云端' }
    : cloudState === 'synced' ? { icon: CloudCheck, label: '已同步' }
    : cloudState === 'syncing' ? { icon: Upload, label: '同步中' }
    : cloudState === 'error' ? { icon: AlertCircle, label: '同步失败' } : { icon: Cloud, label: '待同步' };
  const StateIcon = countdown ? Clock : statePresentation.icon;
  const cloudBadge = <span className={`lib-cloud-state-badge${countdown ? ' is-trash-countdown' : ''}${countdown?.urgent ? ' is-urgent' : ''}`}
    data-sync-state={trashed ? undefined : cloudState} title={countdown?.label ?? statePresentation.label}>
    <StateIcon size={11} aria-hidden="true" strokeWidth={1.5} />{countdown?.label ?? statePresentation.label}
  </span>;
  const syncBadge = syncEnabled && (doc.syncState === 'syncing'
    ? <span title="正在同步" className="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--ink-surface)]/90 text-[var(--ink-text-secondary)] shadow-xs">
      <ArrowUp className="animate-sync-arrow h-3 w-3" strokeWidth={1.5} /></span>
    : doc.syncState === 'error'
      ? <button type="button" title={`${doc.syncError || '同步失败'} · 点击重试`} aria-label={`重试同步 ${doc.title}`} onClick={(event) => { event.stopPropagation(); retry(); }}
        className="flex h-5 w-5 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400"><AlertCircle className="h-3.5 w-3.5" strokeWidth={1.5} /></button>
      : null);
  const favorite = !trashed && <button type="button" onClick={() => void updateDocument(doc.id, { starred: !doc.starred }).catch(reportError)}
    aria-label={doc.starred ? `取消收藏 ${doc.title}` : `收藏 ${doc.title}`} aria-pressed={doc.starred}
    style={doc.starred ? { color: 'var(--warn, #F59E0B)' } : undefined}
    className={`shrink-0 rounded p-0.5 transition-colors ${doc.starred ? 'text-amber-500'
      : 'text-[var(--ink-text-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--ink-text-primary)] focus-visible:opacity-100'}`}>
    <Star className="h-3.5 w-3.5" fill={doc.starred ? 'currentColor' : 'none'} strokeWidth={1.5} />
  </button>;
  const attachAction = attach && !trashed && !selecting && !doc.parentWorkspaceId && <button type="button" onClick={attach}
    aria-label={`为 ${doc.title} 添加资料`} title="添加资料 · 导入 PDF、PPTX 或 DOCX 到此工作区" data-library-attach={doc.id}
    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-[var(--ink-text-muted)] opacity-0 transition-colors group-hover:opacity-100 hover:bg-[var(--lg-well-bg)] hover:text-[var(--accent)] focus-visible:opacity-100">
    <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} />
  </button>;
  const check = selecting && <span aria-hidden="true" className={`absolute top-2 left-2 flex h-5 w-5 items-center justify-center rounded-[6px] border transition-colors ${selected
    ? 'border-[var(--accent)] bg-[var(--accent)] text-white' : 'border-[var(--ink-border)] bg-[var(--ink-surface)]/90'}`}>
    {selected && <Check className="h-3.5 w-3.5" strokeWidth={1.5} />}</span>;
  const frame = `ink-library-workspace-card ink-material-l1 lib-card group${view === 'list' ? ' is-list' : ''}${selected ? ' is-selected' : ''}`;

  if (view === 'list') {
    return <LiquidSurface tier="surface" bucket="lg-refract-card" {...dropProps} {...contextProps} draggable={!selecting} onDragStart={startDrag} onDragEnd={endDrag} className={frame}>
      {dropBadge}
      <button type="button" onClick={activate} aria-label={selecting ? `选择 ${doc.title}` : `打开 ${doc.title}`} aria-pressed={selecting ? selected : undefined}
        className="lib-card-open lib-cover-frame">
        <DocumentCover doc={summary.cover} />{check}
      </button>
      <button type="button" onClick={activate} className="min-w-0 flex-1 text-left" tabIndex={-1}>
        <div className="flex items-center gap-1.5">
          {doc.pinned && <Pin className="h-3 w-3 shrink-0 text-[var(--accent)]" aria-label="已固定" strokeWidth={1.5} />}
          <span className="truncate text-[13px] font-medium text-[var(--ink-text-primary)]">{doc.title}</span>
        </div>
        {description && <span className="lib-card-description truncate">{description}</span>}
        <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11.5px] text-[var(--ink-text-muted)]">
          <span className="shrink-0">{subtitle}</span><span>{workspaceBadge || meta}</span><span>{updated}</span>
          {doc.tags.slice(0, 3).map((tag) => <span key={tag} className="lib-card-meta-pill px-1.5 py-px text-[10.5px]">#{tag}</span>)}
        </div>
        {resourcePreview}
      </button>
      <span className="font-mono-tabular hidden shrink-0 text-[11px] text-[var(--ink-text-secondary)] sm:inline">{meta}</span>
      {uploadProgress && <span data-card-upload-progress={doc.id}
        className="lib-card-list-upload inline-flex shrink-0 flex-col gap-1 rounded-[7px] border border-[var(--ink-border)] px-1.5 py-1 text-[10.5px] leading-none text-[var(--ink-text-secondary)]">
        {uploadLabel}{uploadTrack}
      </span>}
      {cloudBadge}{syncBadge}{attachAction}{favorite}
      {!selecting && <CardMenu label={`文档操作 ${doc.title}`} items={items} contextPoint={contextPoint} closeContext={closeContext} />}
    </LiquidSurface>;
  }

  return <LiquidSurface tier="surface" bucket="lg-refract-card" {...dropProps} {...contextProps} draggable={!selecting} onDragStart={startDrag} onDragEnd={endDrag} className={frame}>
    {dropBadge}
    <button type="button" onClick={activate} aria-label={selecting ? `选择 ${doc.title}` : `打开 ${doc.title}`} aria-pressed={selecting ? selected : undefined}
      className={`lib-card-open lib-cover-frame${trashed ? ' opacity-60' : ''}`}>
      <DocumentCover doc={summary.cover} />
      {check}
      {cloudBadge}
    </button>
    {syncBadge && <span className="absolute top-[14px] right-[14px] z-[3]">{syncBadge}</span>}
    <div className="flex flex-1 flex-col justify-between px-2 pt-2.5 pb-1.5">
      <div className="flex items-start justify-between gap-2">
        <button type="button" onClick={activate} tabIndex={-1}
          className="line-clamp-2 text-left text-[13.5px] leading-snug font-medium text-[var(--ink-text-primary)] hover:text-[var(--accent)]">
          {doc.pinned && <Pin className="mr-1 inline h-3 w-3 -translate-y-px text-[var(--accent)]" aria-label="已固定" strokeWidth={1.5} />}{doc.title}
        </button>
        <div className="-mt-0.5 -mr-1 flex shrink-0 items-center">
          {attachAction}{favorite}{!selecting && <CardMenu label={`文档操作 ${doc.title}`} items={items} contextPoint={contextPoint} closeContext={closeContext} />}</div>
      </div>
      {description && <p className="lib-card-description line-clamp-2">{description}</p>}
      <div className="mt-3">
        <div className="flex items-baseline justify-between gap-2 text-[11.5px] text-[var(--ink-text-muted)]">
          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span className="whitespace-nowrap">{subtitle}</span><span>{updated}</span>
          </div>
          <span className="font-mono-tabular shrink-0 text-[11px] text-[var(--ink-text-secondary)]">{meta}</span>
        </div>
        {workspaceBadge && <div className="lib-card-meta-pill mt-1.5 inline-flex items-center gap-1 px-1.5 py-px text-[10.5px] font-medium">
          <Sparkles className="h-2.5 w-2.5 text-[var(--accent)]" strokeWidth={1.5} />{workspaceBadge}
        </div>}
        {resourcePreview}
        {progress !== null && <div className="mt-2 h-[3px] w-full overflow-hidden rounded-full bg-[var(--ink-subtle)]">
          <div className="h-full rounded-full bg-[var(--accent)] transition-all duration-300" style={{ width: `${progress}%` }} />
        </div>}
        {doc.tags.length > 0 && <div className="mt-2 flex flex-wrap gap-1">
          {doc.tags.slice(0, 4).map((tag) => <span key={tag} className="lib-card-meta-pill px-1.5 py-px text-[10.5px]">#{tag}</span>)}
        </div>}
        {uploadProgress && <div data-card-upload-progress={doc.id} className="mt-2.5 space-y-1">
          <div className="flex items-center justify-between gap-1.5 text-[10.5px] text-[var(--ink-text-secondary)]">
            {uploadLabel}
            <span className="font-mono-tabular truncate text-[var(--ink-text-muted)]" title={uploadBytes || undefined}>{uploadBytes}</span>
          </div>
          {uploadTrack}
        </div>}
      </div>
    </div>
  </LiquidSurface>;
}

function SidebarNavButton({ icon: Icon, label, count, active, onClick, dot, depth = 0, drop, trailing, onContextMenu, onKeyDown, disclosure }: {
  icon: LucideIcon; label: string; count?: number; active: boolean; onClick(): void; dot?: string; depth?: number;
  drop?: ReturnType<FolderDropFactory>; trailing?: ReactNode;
  disclosure?: { collapsed: boolean; hasChildren: boolean; toggle(): void };
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}) {
  const dropping = drop?.['data-drop-active'];
  return <div className={`lib-nav-row${disclosure ? ' is-folder' : ''}`}>
    {disclosure && (disclosure.hasChildren ? <button type="button" className="lib-folder-chevron"
      style={{ insetInlineStart: 8 + Math.min(depth, 6) * 12 }}
      aria-expanded={!disclosure.collapsed} aria-label={`${disclosure.collapsed ? '展开' : '收起'} ${label}`}
      onClick={(event) => { event.stopPropagation(); disclosure.toggle(); }}>
      {disclosure.collapsed ? <ChevronRight size={12} strokeWidth={1.6} aria-hidden="true" />
        : <ChevronDown size={12} strokeWidth={1.6} aria-hidden="true" />}
    </button> : <span className="lib-folder-chevron-spacer" aria-hidden="true"
      style={{ insetInlineStart: 8 + Math.min(depth, 6) * 12 }} />)}
    <button type="button" data-folder-context-trigger={onContextMenu ? '' : undefined}
      onClick={onClick} onContextMenu={onContextMenu} onKeyDown={onKeyDown}
      aria-current={active ? 'page' : undefined} {...drop}
      style={disclosure ? { paddingInlineStart: 30 + Math.min(depth, 6) * 12 } : undefined} className="lib-nav-item">
      <span className="lib-nav-label">
        <span className="lib-nav-icon">
          {dot ? <span className="lib-folder-dot" style={{ backgroundColor: dot }} aria-hidden="true" />
            : <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />}
        </span>
        <span className="truncate">{label}</span>
      </span>
      {dropping ? <FolderInput className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={1.5} /> :
        count !== undefined && <span className="lib-nav-count font-mono-tabular">{count}</span>}
    </button>
    {trailing && !dropping && <div className="lib-nav-trailing">{trailing}</div>}
  </div>;
}

interface FolderContextMenuState {
  folder: Folder;
  x: number;
  y: number;
  trigger: HTMLElement;
}

function openFolderMenuPoint(folder: Folder, trigger: HTMLElement, x: number, y: number): FolderContextMenuState {
  const width = 208;
  const height = 190;
  return {
    folder,
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    trigger,
  };
}

function FolderContextMenu({ state, items, close }: {
  state: FolderContextMenuState;
  items: MenuItem[];
  close(): void;
}) {
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [close]);

  function navigateMenu(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const menuItems = root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    if (!menuItems?.length) return;
    const index = Array.from(menuItems).indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? menuItems.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + menuItems.length) % menuItems.length;
    menuItems[nextIndex].focus();
  }

  return createPortal(<LiquidSurface tier="modal" bucket="lg-refract-card" role="menu"
    aria-label={`${state.folder.name} 文件夹操作`} className="lib-folder-context-menu"
    ref={root} onKeyDown={navigateMenu} style={{ left: state.x, top: state.y }}>
    {items.map(({ label, icon: Icon, run, danger, disabled }) => <GlassAction key={label} role="menuitem"
      disabled={disabled} tabIndex={-1} variant={danger ? 'danger' : 'subtle'}
      onClick={() => { close(); run(); }}>
      <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} /><span className="truncate">{label}</span>
    </GlassAction>)}
  </LiquidSurface>, document.body);
}

type FolderDropFactory = (folderId: string | null, folderName: string) => {
  'data-drop-active': boolean;
  onDragOver(event: DragEvent<HTMLButtonElement>): void;
  onDragLeave(event: DragEvent<HTMLButtonElement>): void;
  onDrop(event: DragEvent<HTMLButtonElement>): void;
};
export function LibraryView({ filter, onFilter, onOpen, onExport, onExportAll, onSync, onCancelSync, syncStatus, syncDiagnostic, syncProgress, onSettings, onCloudAuth, onAbout, onCommand,
  onAttach, onAttachFiles, onAttachInitialFiles, onAttachFolders, onImportFolders, onResetPdfMode, onJoinCollab, onOpenSharedWorkspace, isInitialCloudHydrating }: {
  filter: LibraryFilter; onFilter(filter: LibraryFilter): void; onOpen(): void;
  onResetPdfMode?(): void;
  onJoinCollab?(): void;
  onOpenSharedWorkspace?(workspaceId: string, serverUrl?: string, token?: string): void;
  onExport(docs: InkDocument[], folderName?: string): void; onSync(): void; syncStatus?: string;
  onExportAll?(): void;
  onCancelSync?(): void; syncDiagnostic?: string[]; syncProgress?: SyncProgressState;
  isInitialCloudHydrating?: boolean;
  /** Attach a resource file to the given top-level workspace document. */
  onAttach?(workspaceId: string): void;
  onAttachFiles?(workspaceId: string, files: File[]): Promise<void>;
  onAttachInitialFiles?(workspaceId: string, files: File[]): Promise<void>;
  onAttachFolders?: AttachFolders;
  onImportFolders?: ImportFolders;
  onSettings?(): void; onCloudAuth(): void; onAbout?(): void; onCommand?(): void;
}) {
  const [welcomeDismissed, setWelcomeDismissed] = useState(() => {
    try { return localStorage.getItem('folven-canvas-welcome-dismissed') === 'true'; }
    catch { return false; }
  });
  const dismissWelcome = () => {
    setWelcomeDismissed(true);
    try { localStorage.setItem('folven-canvas-welcome-dismissed', 'true'); } catch { /* The welcome remains dismissed for this session. */ }
  };
  const allDocuments = useInkStore((state) => state.documents);
  const summaries = useMemo(() => shelfSummaries(allDocuments), [allDocuments]);
  const documents = useMemo(() => allDocuments.filter((doc) => !doc.parentWorkspaceId), [allDocuments]);
  const folders = useInkStore((state) => state.folders);
  const recentIds = useInkStore((state) => state.recentIds);
  const [collapsedFolders, setCollapsedFolders] = useState(readCollapsedFolders);
  useEffect(() => {
    try { localStorage.setItem(collapsedFoldersStorageKey, JSON.stringify([...collapsedFolders])); }
    catch { /* Folder navigation also works without browser storage. */ }
  }, [collapsedFolders]);
  const activeFolderId = filter.kind === 'folder' ? filter.value : undefined;
  useEffect(() => {
    if (!activeFolderId) return;
    const ancestors = folderAncestorIds(activeFolderId, folders);
    setCollapsedFolders((before) => {
      if (!ancestors.some((id) => before.has(id))) return before;
      const next = new Set(before);
      for (const id of ancestors) next.delete(id);
      return next;
    });
  }, [activeFolderId, folders, collapsedFolders]);
  const sidebarFolderRows = useMemo(() => folderRows(folders).filter(({ folder }) =>
    !folderAncestorIds(folder.id, folders).some((id) => collapsedFolders.has(id))), [folders, collapsedFolders]);
  const parentFolderIds = useMemo(() => new Set(folders.flatMap(({ parentId }) => parentId ? [parentId] : [])), [folders]);
  const toggleFolder = (id: string) => setCollapsedFolders((before) => {
    const next = new Set(before);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const syncEnabled = useInkStore((state) => state.workspaceSettings.syncEnabled);
  const syncMode = useInkStore((state) => state.workspaceSettings.syncMode);
  const serverUrl = useInkStore((state) => state.workspaceSettings.serverUrl);
  const authToken = useInkStore((state) => state.workspaceSettings.authToken);
  const accountId = useInkStore((state) => state.workspaceSettings.accountId);
  const [sharedItems, setSharedItems] = useState<SharedWorkspaceItem[]>([]);
  const [sharedLoading, setSharedLoading] = useState(false);
  const [detachedDrafts, setDetachedDrafts] = useState<DetachedPrivateDraft[]>([]);
  const [draftExporting, setDraftExporting] = useState<string | null>(null);
  const shareConfig = useMemo(() => ({ serverUrl, authToken: authToken || undefined }), [serverUrl, authToken]);
  useEffect(() => {
    if (filter.kind !== 'shared') return;
    let active = true;
    setSharedItems([]);
    if (!syncEnabled || !serverUrl.trim() || navigator.onLine === false) { setSharedLoading(false); return; }
    setSharedLoading(true);
    void fetchSharedWithMeWorkspaces(shareConfig)
      .then((items) => { if (active) setSharedItems(items); })
      .catch(() => { if (active) setSharedItems([]); })
      .finally(() => { if (active) setSharedLoading(false); });
    return () => { active = false; };
  }, [filter.kind, syncEnabled, serverUrl, authToken, accountId, shareConfig]);
  useEffect(() => {
    if (filter.kind !== 'shared') return;
    let active = true;
    setDetachedDrafts([]);
    if (!syncEnabled || !serverUrl.trim() || navigator.onLine === false) return;
    const controller = new AbortController();
    void fetchDetachedPrivateDrafts(shareConfig, controller.signal)
      .then(({ drafts }) => { if (active) setDetachedDrafts(drafts); })
      .catch(() => { if (active) setDetachedDrafts([]); });
    return () => { active = false; controller.abort(); };
  }, [filter.kind, syncEnabled, serverUrl, authToken, accountId, shareConfig]);

  async function downloadDetachedDraft(draft: DetachedPrivateDraft) {
    if (draftExporting) return;
    setDraftExporting(draft.id);
    try {
      const bundle = await exportDetachedPrivateDraft(shareConfig, draft.id);
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${draft.workspace_title || 'private-draft'}-${draft.id.slice(0, 8)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (reason) {
      reportError(reason);
    } finally {
      setDraftExporting(null);
    }
  }
  const [cachedHashes, setCachedHashes] = useState<Set<string>>();
  useEffect(() => {
    if (!syncEnabled) return;
    const subscription = liveQuery(() => inkDb.blobs.toCollection().primaryKeys()).subscribe({
      next: (hashes) => setCachedHashes(new Set(hashes)),
      error: () => setCachedHashes(undefined),
    });
    return () => subscription.unsubscribe();
  }, [syncEnabled]);
  const themeMode = useInkStore((state) => state.themeSettings.mode);
  const setTheme = useInkStore((state) => state.setThemeSettings);
  const { getCanvasCenter, notify, revealSearchResult } = useCanvasInteraction();
  const [selecting, setSelecting] = useState(false);
  const [selectedDocIds, setSelectedDocIds] = useState<Set<string>>(new Set());
  const draggedDocIds = useRef<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [dropFolderId, setDropFolderId] = useState<string | null>();
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [sort, setSort] = useState<LibrarySort>('recent');
  const [query, setQuery] = useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const mobileSearch = useRef<HTMLInputElement>(null);
  const mobileSearchId = useId();
  useEffect(() => { if (mobileSearchOpen) mobileSearch.current?.focus(); }, [mobileSearchOpen]);
  const mobileFolderImport = useRef<HTMLInputElement>(null);
  const [workspaceFilter, setWorkspaceFilter] = useState<WorkspaceFilter>('all');
  const [moveMenu, setMoveMenu] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const folderContextMenuTrigger = useRef<HTMLElement | null>(null);
  const navHostRef = useRef<HTMLDivElement>(null);
  const navLensRef = useRef<HTMLSpanElement>(null);
  const springLensRef = useRef<ReturnType<typeof mountSpringLens>>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [workspaceInit, setWorkspaceInit] = useState<{ originRect: RectLike; activeFolderId?: string } | null>(null);
  const [folderContextMenu, setFolderContextMenu] = useState<FolderContextMenuState | null>(null);
  const [docRefSource, setDocRefSource] = useState<InkDocument | null>(null);
  const [backlinkDocument, setBacklinkDocument] = useState<InkDocument | null>(null);
  const [error, setError] = useState('');
  const reportError = (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason));
  const exitSelect = () => { setSelecting(false); setSelectedDocIds(new Set()); setMoveMenu(false); };
  const toggleSelecting = () => selecting ? exitSelect() : setSelecting(true);
  const changeWorkspaceFilter = (next: WorkspaceFilter) => { exitSelect(); setWorkspaceFilter(next); };
  const switchFilter = (value: LibraryFilter) => { exitSelect(); setSidebarOpen(false); onFilter(value); };
  const closeFolderContextMenu = useCallback(() => {
    folderContextMenuTrigger.current?.focus();
    folderContextMenuTrigger.current = null;
    setFolderContextMenu(null);
  }, []);

  function openFolderContextMenu(folder: Folder, trigger: HTMLElement, x: number, y: number) {
    folderContextMenuTrigger.current = trigger;
    setFolderContextMenu(openFolderMenuPoint(folder, trigger, x, y));
  }

  function handleFolderContextMenu(event: MouseEvent<HTMLButtonElement>, folder: Folder) {
    event.preventDefault();
    event.stopPropagation();
    openFolderContextMenu(folder, event.currentTarget, event.clientX, event.clientY);
  }

  function handleFolderContextKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, folder: Folder) {
    if (!(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    openFolderContextMenu(folder, event.currentTarget, bounds.left + 12, bounds.bottom);
  }

  function startDrag(event: DragEvent<HTMLElement>, doc: InkDocument) {
    if (event.altKey) {
      if (doc.trashedAt !== null) { event.preventDefault(); return; }
      event.dataTransfer.setData(DOC_REF_MIME, doc.id);
      event.dataTransfer.effectAllowed = 'copy';
      return;
    }
    const ids = selectedDocIds.has(doc.id) ? [...selectedDocIds] : [doc.id];
    draggedDocIds.current = ids;
    setDragging(true);
    event.dataTransfer.setData(documentDragType, JSON.stringify(ids));
    event.dataTransfer.effectAllowed = 'copyMove';
    if (ids.length > 1) {
      const badge = document.createElement('span');
      badge.className = 'ink-library-drag-count';
      badge.textContent = `${ids.length} 个文档`;
      event.currentTarget.appendChild(badge);
      event.dataTransfer.setDragImage(badge, 12, 14);
      requestAnimationFrame(() => badge.remove());
    }
  }

  function endDrag() {
    draggedDocIds.current = [];
    setDragging(false);
    setDropFolderId(undefined);
  }

  function moveDocuments(ids: string[], folderId: string | null, folderName: string, copy: boolean) {
    const wanted = new Set(ids);
    const moving = useInkStore.getState().documents.filter((doc) => wanted.has(doc.id));
    setError('');
    void Promise.allSettled(moving.map(async (doc) => {
      if (copy) await duplicateWorkspace(doc, { title: `${doc.title} 副本`, folderId });
      else await updateDocument(doc.id, { folderId });
      return doc.id;
    })).then((results) => {
      const completed = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
      if (completed.length) {
        if (!copy) setSelectedDocIds((current) => {
          const next = new Set(current);
          completed.forEach((id) => next.delete(id));
          return next;
        });
        notify(`已${copy ? '复制' : '移动'} ${completed.length} 个文档到 ${folderName}`);
      }
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) reportError(failure.reason);
    });
  }

  const folderDropTarget: FolderDropFactory = (folderId, folderName) => ({
    'data-drop-active': dropFolderId === folderId,
    onDragOver(event) {
      if (!draggedDocIds.current.length || !event.dataTransfer.types.includes(documentDragType)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = event.ctrlKey || event.metaKey ? 'copy' : 'move';
      setDropFolderId(folderId);
    },
    onDragLeave(event) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      setDropFolderId((current) => current === folderId ? undefined : current);
    },
    onDrop(event) {
      if (!draggedDocIds.current.length || !event.dataTransfer.types.includes(documentDragType)) return;
      event.preventDefault();
      const ids = draggedDocIds.current;
      endDrag();
      moveDocuments(ids, folderId, folderName, event.ctrlKey || event.metaKey);
    },
  });

  const live = useMemo(() => documents.filter((doc) => doc.trashedAt === null), [documents]);
  const activeFolder = filter.kind === 'folder' ? folders.find((folder) => folder.id === filter.value) : undefined;
  const tags = useMemo(() => [...new Set(live.flatMap((doc) => doc.tags))].sort(), [live]);
  useEffect(() => {
    const host = navHostRef.current;
    if (!host) return;
    const lens = mountSpringLens(host, {
      lensSelector: ':scope > .lg-sel-lens',
      activeSelector: '.lib-nav-item[aria-current="page"]',
      itemSelector: 'button.lib-nav-item:not(:disabled)',
      axis: 'y',
    });
    springLensRef.current = lens;
    return () => {
      lens?.destroy();
      springLensRef.current = null;
    };
  }, []);
  useEffect(() => {
    springLensRef.current?.sync(true);
    const hasActiveRow = filter.kind !== 'tag' && (filter.kind !== 'folder' || Boolean(activeFolder));
    if (navLensRef.current) navLensRef.current.style.opacity = hasActiveRow ? '' : '0';
  }, [filter, activeFolder, folders.length, tags.length, sidebarFolderRows]);
  const inScope = useMemo(() => {
    return filter.kind === 'recent' ? recentDocuments(documents, recentIds) : sortDocuments(documents.filter((doc) => {
      if (filter.kind === 'trash') return doc.trashedAt !== null;
      return doc.trashedAt === null && (filter.kind === 'all' || (filter.kind === 'starred' && doc.starred) ||
        (filter.kind === 'folder' && doc.folderId === filter.value) || (filter.kind === 'tag' && doc.tags.includes(filter.value)));
    }), sort);
  }, [documents, filter, recentIds, sort]);
  const visible = useMemo(() => {
    const needle = query.normalize('NFKC').toLowerCase().trim();
    return inScope.filter((doc) => {
      if (needle && !`${doc.title} ${doc.tags.join(' ')} ${doc.kind}`.normalize('NFKC').toLowerCase().includes(needle)) return false;
      if (filter.kind === 'trash' || workspaceFilter === 'all') return true;
      return summaries.get(doc.id)?.category === workspaceFilter;
    });
  }, [summaries, inScope, filter.kind, query, workspaceFilter]);
  const chosen = visible.filter((doc) => selectedDocIds.has(doc.id));
  const folderDocuments = useMemo(() => collectFolderDocuments(activeFolder, folders, live), [activeFolder, folders, live]);
  const totalInScope = activeFolder ? folderDocuments.length : inScope.length;
  const filterNoMatch = totalInScope > 0 && visible.length === 0 && (workspaceFilter !== 'all' || query.trim().length > 0);
  const activeWorkspaceFilterLabel = workspaceFilters.find(({ id }) => id === workspaceFilter)?.label;
  const resetDocumentFilters = () => { changeWorkspaceFilter('all'); setQuery(''); };
  const folderSearch = query.normalize('NFKC').toLowerCase().trim();
  const childFolders = activeFolder ? folders.filter((folder) => folder.parentId === activeFolder.id
    && (!folderSearch || folder.name.normalize('NFKC').toLowerCase().includes(folderSearch)))
    .sort((a, b) => a.name.localeCompare(b.name)) : [];
  const folderMenuItems = (folder: Folder): MenuItem[] => {
    const contents = collectFolderDocuments(folder, folders, live);
    return [
      { label: '打开文件夹', icon: BookOpen, run: () => switchFilter({ kind: 'folder', value: folder.id }) },
      { label: '新建子文件夹', icon: FolderPlus, run: () => setEdit({ kind: 'folder', parentId: folder.id }) },
      { label: '重命名', icon: Pencil, run: () => setEdit({ kind: 'folder', folder, parentId: folder.parentId }) },
      { label: '导出文件夹', icon: Download, disabled: contents.length === 0, run: () => onExport(contents, folder.name) },
      { label: '删除文件夹', icon: Trash2, danger: true, run: () => setEdit({ kind: 'delete-folder', folder }) },
    ];
  };
  const title = filter.kind === 'folder' ? activeFolder?.name ?? '文件夹' : filter.kind === 'tag' ? `#${filter.value}` :
    filter.kind === 'recent' ? '最近打开' : filter.kind === 'starred' ? '收藏' : filter.kind === 'trash' ? '回收站' : filter.kind === 'shared' ? '与我共享' : '全部文档';
  const sharedVisible = sharedItems.filter((item) => `${item.title} ${item.owner_name ?? ''}`.normalize('NFKC').toLowerCase().includes(query.normalize('NFKC').toLowerCase().trim()));
  const trashCount = documents.length - live.length;
  const toggle = (id: string) => setSelectedDocIds((before) => {
    const next = new Set(before);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const createWorkspace = (event: MouseEvent<HTMLButtonElement>) => {
    setWorkspaceInit({ originRect: event.currentTarget.getBoundingClientRect(), activeFolderId: activeFolder?.id });
  };
  const welcomeLocale = resolveLibraryWelcomeLocale(document.documentElement.lang || navigator.language);
  const welcome = libraryWelcomeCopy[welcomeLocale];
  const welcomeState = resolveLibraryWelcomeState({ syncEnabled, syncMode, serverUrl, isInitialCloudHydrating,
    syncStatus, officialServerUrl: suiteConfig.cloud?.defaultServerUrl, origin: window.location.origin });
  const welcomeHydrating = welcomeState === 'hydrating';
  const sidebarStatus = resolveLibrarySidebarStatus({ syncEnabled, syncMode, serverUrl, authToken, syncStatus, syncProgress,
    officialServerUrl: suiteConfig.cloud?.defaultServerUrl, origin: window.location.origin }, welcomeLocale);
  const showWelcome = filter.kind === 'all' && !query && !allDocuments.length && (!welcomeDismissed || welcomeHydrating);
  const showWorkspaceFilters = filter.kind !== 'trash' && filter.kind !== 'shared';
  const canImportFolders = filter.kind !== 'trash' && onImportFolders;
  const canExportAll = filter.kind === 'all' && onExportAll;
  const showContextActions = canExportAll || activeFolder || (filter.kind === 'trash' && visible.length > 0)
    || (filter.kind === 'recent' && visible.some((doc) => !doc.pinned));

  return <div className="lib-screen">
    <LiquidSurface as="aside" tier="surface" bucket="lg-refract-sidebar" id="library-sidebar" aria-label="书架筛选"
      className={`lib-sidebar${sidebarOpen ? ' is-open' : ''}`}>
      <div className="lib-sidebar-brand">
        <div className="lib-brand-group"><AppSwitcher onSettings={onSettings} /><BetaBadge /></div>
        <div className="flex items-center gap-1.5">
          {onSettings && <GlassAction iconOnly bucket="lg-refract-pill-sm" aria-label="设置" title="设置" onClick={onSettings}>
            <Settings className="h-3.5 w-3.5" strokeWidth={1.5} />
          </GlassAction>}
          <span className="lib-mobile-only">
            <GlassAction iconOnly bucket="lg-refract-pill-sm" aria-label="收起侧栏" title="收起侧栏" onClick={() => setSidebarOpen(false)}>
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </GlassAction>
          </span>
        </div>
      </div>
      <div ref={navHostRef} className="lib-sidebar-nav-host">
        <span ref={navLensRef} className="lib-nav-lens lg-sel-lens lg-sel-lens-nav" aria-hidden="true">
          <span className="lg-refract-backdrop" data-refract-bucket="lens" />
        </span>
        <nav className="lib-nav-section" aria-label="智能视图">
          <SidebarNavButton icon={Layers} label="全部文档" count={live.length} active={filter.kind === 'all'}
            onClick={() => switchFilter({ kind: 'all' })} drop={folderDropTarget(null, '根目录')} />
          <SidebarNavButton icon={Clock} label="最近打开" active={filter.kind === 'recent'} onClick={() => switchFilter({ kind: 'recent' })} />
          <SidebarNavButton icon={Star} label="收藏" count={live.filter((doc) => doc.starred).length} active={filter.kind === 'starred'}
            onClick={() => switchFilter({ kind: 'starred' })} />
          <SidebarNavButton icon={Users} label="与我共享" active={filter.kind === 'shared'} onClick={() => switchFilter({ kind: 'shared' })} />
        </nav>
        <div className="lib-nav-section">
          <div className="lib-nav-heading">
            <span>文件夹</span>
            {dragging ? <span className="text-[10px] font-medium text-[var(--accent)]">拖放以移动 · Ctrl/⌘ 复制</span>
              : <GlassAction iconOnly bucket="lg-refract-pill-sm" aria-label="新建文件夹" title="新建文件夹"
                onClick={() => setEdit({ kind: 'folder', parentId: activeFolder?.id ?? null })}>
                <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.5} />
              </GlassAction>}
          </div>
          {sidebarFolderRows.map(({ folder, depth }) => <SidebarNavButton key={folder.id} icon={FolderIcon} label={folder.name} depth={depth}
            disclosure={{ hasChildren: parentFolderIds.has(folder.id), collapsed: collapsedFolders.has(folder.id), toggle: () => toggleFolder(folder.id) }}
            dot={folderColor(folder.id)} count={live.filter((doc) => doc.folderId === folder.id).length}
            active={activeFolder?.id === folder.id} onClick={() => switchFilter({ kind: 'folder', value: folder.id })}
            onContextMenu={(event) => handleFolderContextMenu(event, folder)}
            onKeyDown={(event) => handleFolderContextKeyDown(event, folder)}
            drop={folderDropTarget(folder.id, folder.name)}
            trailing={<>
              <GlassAction iconOnly aria-label={`重命名 ${folder.name}`} title={`重命名 ${folder.name}`}
                onClick={() => setEdit({ kind: 'folder', folder, parentId: folder.parentId })}>
                <Pencil className="h-3 w-3" strokeWidth={1.5} />
              </GlassAction>
              <GlassAction iconOnly variant="danger" aria-label={`删除 ${folder.name}`} title={`删除 ${folder.name}`}
                onClick={() => setEdit({ kind: 'delete-folder', folder })}>
                <Trash2 className="h-3 w-3" strokeWidth={1.5} />
              </GlassAction>
            </>} />)}
          {!folders.length && <p className="m-0 px-2.5 text-[11.5px] text-[var(--ink-text-muted)]">暂无文件夹</p>}
        </div>
        {tags.length > 0 && <div className="lib-nav-section">
          <div className="lib-nav-heading">标签</div>
          <div className="lib-tag-list">
            {tags.map((tag) => {
              const active = filter.kind === 'tag' && filter.value === tag;
              return <GlassAction key={tag} className="lib-tag-chip" active={active}
                aria-current={active ? 'page' : undefined} onClick={() => switchFilter({ kind: 'tag', value: tag })}>
                <Hash className="h-3 w-3 shrink-0" strokeWidth={1.5} /><span className="truncate">{tag}</span>
              </GlassAction>;
            })}
          </div>
        </div>}
        <div className="lib-nav-section">
          <SidebarNavButton icon={Trash2} label="回收站" count={trashCount || undefined} active={filter.kind === 'trash'}
            onClick={() => switchFilter({ kind: 'trash' })} />
        </div>
      </div>
      {sidebarOpen && <div className="lib-mobile-drawer-utilities">
        <AccountBadge onCloudAuth={onCloudAuth} onSettings={onSettings} onSync={onSync} syncStatus={syncStatus} />
        <MarginControl />
        <TransferStatusPill syncStatus={syncStatus} syncDiagnostic={syncDiagnostic} syncProgress={syncProgress}
          onSync={onSync} onCancelSync={onCancelSync} />
      </div>}
      <button type="button" className="lib-sidebar-sync-card" data-sync-state={sidebarStatus.state}
        onClick={openFolvenAccountSettings} aria-label={sidebarStatus.secondary ? `${sidebarStatus.primary} · ${sidebarStatus.secondary}` : sidebarStatus.primary}>
        <Cloud size={15} strokeWidth={1.5} aria-hidden="true" />
        <span className="lib-sidebar-sync-copy"><span>{sidebarStatus.primary}</span>
          {sidebarStatus.secondary && <span className="lib-sidebar-sync-secondary">{sidebarStatus.secondary}</span>}</span>
        {sidebarStatus.state === 'attention' && <span className="lib-sidebar-sync-attention" aria-hidden="true" />}
      </button>
      <div className="lib-sidebar-footer">
        <GlassAction bucket="lg-refract-pill-sm" onClick={() => setTheme({ mode: themeMode === 'dark' ? 'light' : 'dark' })}>
          {themeMode === 'dark' ? <Sun className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} /> : <Moon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />}
          <span>{themeMode === 'dark' ? '浅色外观' : '深色外观'}</span>
        </GlassAction>
        {onAbout && <GlassAction bucket="lg-refract-pill-sm" onClick={onAbout} aria-label="关于与开源致谢" title="关于与开源致谢">
          <CircleHelp className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} /><span>关于</span>
        </GlassAction>}
      </div>
    </LiquidSurface>
    {sidebarOpen && <div className="lib-sidebar-scrim" aria-hidden="true" onClick={() => setSidebarOpen(false)} />}
    <main className="lib-fullbleed-stage" onDragOver={(event) => {
      if (onImportFolders && hasWorkspaceFileDrag(event.dataTransfer)) event.preventDefault();
    }} onDrop={(event) => {
      if (!onImportFolders || !hasWorkspaceFileDrag(event.dataTransfer)) return;
      const captured = captureFolderDrop(event.dataTransfer);
      if (!captured.hasFolders) return;
      event.preventDefault();
      event.stopPropagation();
      void onImportFolders(extractFolderDrop(captured)).catch(reportError);
    }}>
      <div className="lib-mobile-header">
        <header className="lib-mobile-topbar">
          <WindowDragRegion />
          <div className="lib-mobile-topbar-start">
            <button className="lib-mobile-icon" type="button" aria-label="打开侧栏" aria-controls="library-sidebar"
              aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}>
              <Menu size={20} strokeWidth={1.6} aria-hidden="true" />
            </button>
            <div className="lib-brand-group fv-mobile-suite"><AppSwitcher onSettings={onSettings} /><BetaBadge /></div>
          </div>
          <div className="lib-mobile-topbar-end">
            <button className="lib-mobile-icon" type="button" aria-label="搜索" aria-controls={mobileSearchId}
              aria-expanded={mobileSearchOpen} onClick={() => {
                if (mobileSearchOpen) setQuery('');
                setMobileSearchOpen(!mobileSearchOpen);
              }}>
              <Search size={19} strokeWidth={1.7} aria-hidden="true" />
            </button>
            <button className="lib-mobile-create" type="button" onClick={createWorkspace}>
              <Plus size={14} strokeWidth={1.8} aria-hidden="true" />新建
            </button>
          </div>
          <WindowControls />
        </header>
        <div className="lib-mobile-search" id={mobileSearchId} data-open={mobileSearchOpen} inert={!mobileSearchOpen}
          aria-hidden={!mobileSearchOpen}>
          <div className="lib-mobile-search-inner">
            <div className="lib-mobile-search-bar">
              <Search size={16} strokeWidth={1.5} aria-hidden="true" />
              <input ref={mobileSearch} type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)}
                aria-label="筛选书架" placeholder="筛选书架…" />
              <button className="lib-mobile-icon" type="button" aria-label="清除搜索" disabled={!query}
                onClick={() => { setQuery(''); mobileSearch.current?.focus(); }}><X size={15} strokeWidth={1.7} aria-hidden="true" /></button>
              {onCommand && <button type="button" className="lib-mobile-global-search" onClick={onCommand}>全局搜索</button>}
            </div>
          </div>
        </div>
      </div>
      <header className="lib-floating-topbar">
        <WindowDragRegion />
        <LiquidSurface tier="control" bucket="lg-refract-pill-lg" className="lib-search-pill">
          <Search className="lib-search-icon h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <input type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)}
            aria-label="筛选书架" placeholder="筛选书架…" />
          {onCommand && <GlassAction className="lib-search-command" onClick={onCommand} aria-label="全局搜索"
            title="全文搜索 PDF 正文、笔记与手写 (Ctrl+K)">
            <Search className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>全局搜索</span><kbd className="font-mono-tabular">Ctrl K</kbd>
          </GlassAction>}
        </LiquidSurface>
        <div className="lib-topbar-actions">
          <div className="lib-primary-actions">
            {onJoinCollab && <GlassAction size="md" onClick={onJoinCollab} aria-label="加入协作 / 打开链接" title="加入协作 / 打开链接">
              <Users size={14} strokeWidth={1.5} />加入协作
            </GlassAction>}
            {onResetPdfMode && <GlassAction size="md" iconOnly onClick={onResetPdfMode}
              aria-label="重置 PDF 打开方式" title="重置 PDF 打开方式">
              <RotateCcw size={14} strokeWidth={1.5} />
            </GlassAction>}
            <GlassAction size="md" bucket="lg-refract-pill-sm" onClick={onOpen} title="导入 PDF、PPTX、DOCX 或 .inkos 备份">
              <FilePlus2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />导入资料
            </GlassAction>
            {canImportFolders && <FolderImportPicker className={secondaryButtonClass} onImport={canImportFolders} />}
            <LiquidPillButton variant="prominent" size="md" className="lib-create-workspace" onClick={createWorkspace}>
              <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />新建工作区
            </LiquidPillButton>
            <GlassAction size="md" bucket="lg-refract-pill-sm" active={selecting} onClick={toggleSelecting}>
              <CheckSquare className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />{selecting ? '完成' : '选择'}
            </GlassAction>
          </div>
          <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="lib-utility-capsule">
            <MarginControl />
            <AccountBadge onCloudAuth={onCloudAuth} onSettings={onSettings} onSync={onSync} syncStatus={syncStatus} />
            <TransferStatusPill syncStatus={syncStatus} syncDiagnostic={syncDiagnostic} syncProgress={syncProgress}
              onSync={onSync} onCancelSync={onCancelSync} />
          </LiquidSurface>
        </div>
        <WindowControls />
      </header>
      <div className="lib-fullbleed-scroll">
        <div className="lib-ambient-ribbon">
          <div className="lib-content">
            <div className="lib-filter-bar">
              <div className="lib-heading">
                <h1>{title}</h1>
                <span className="lib-heading-count font-mono-tabular">{filter.kind === 'shared' ? sharedVisible.length : visible.length + childFolders.length} 项</span>
              </div>
              <Popover label="更多操作" align="end" className="lib-mobile-more" triggerClassName="lib-mobile-icon"
                triggerTestId="mobile-library-more-btn" closeOnSelect trigger={<MoreHorizontal size={20} strokeWidth={1.7} aria-hidden="true" />}>
                <button type="button" data-menu-item onClick={onOpen}><FilePlus2 size={15} aria-hidden="true" />导入资料</button>
                {canImportFolders && <button type="button" data-menu-item onClick={() => mobileFolderImport.current?.click()}>
                  <FolderInput size={15} aria-hidden="true" />导入文件夹
                </button>}
                {onJoinCollab && <button type="button" data-menu-item onClick={onJoinCollab}>
                  <Users size={15} aria-hidden="true" />加入协作
                </button>}
                {onResetPdfMode && <button type="button" data-menu-item onClick={onResetPdfMode}>
                  <RotateCcw size={15} aria-hidden="true" />重置 PDF 打开方式
                </button>}
                <button type="button" data-menu-item aria-pressed={selecting} onClick={toggleSelecting}>
                  <CheckSquare size={15} aria-hidden="true" />{selecting ? '完成多选' : '多选'}
                </button>
                <div className="lib-mobile-more-section" role="group" aria-label="排序">
                  <div className="lib-mobile-more-label">排序</div>
                  {sortOptions.map(({ value, label }) => <button key={value} type="button" data-menu-item aria-pressed={sort === value}
                    disabled={filter.kind === 'recent'} onClick={() => setSort(value)}>
                    {label}{sort === value && <Check className="lib-mobile-more-check" size={15} aria-hidden="true" />}
                  </button>)}
                </div>
                <div className="lib-mobile-more-section" role="group" aria-label="视图">
                  <div className="lib-mobile-more-label">视图</div>
                  <div className="lib-mobile-more-views">
                    {viewOptions.map(({ value, label, icon: Icon }) => <button key={value} type="button" data-menu-item
                      aria-pressed={view === value} onClick={() => setView(value)}>
                      <Icon size={14} aria-hidden="true" />{label}
                      {view === value && <Check className="lib-mobile-more-check" size={14} aria-hidden="true" />}
                    </button>)}
                  </div>
                </div>
              </Popover>
              {canImportFolders && <FolderImportInput input={mobileFolderImport} onImport={canImportFolders} />}
              <div className="lib-filter-controls">
                {showWorkspaceFilters && <LiquidSegmented compact ariaLabel="专题类型" className="ink-library-workspace-filter"
                  value={workspaceFilter} onChange={changeWorkspaceFilter}
                  options={workspaceFilters.map(({ id, label }) => ({ value: id, label }))} />}
                <LiquidSelect<LibrarySort> size="sm" align="end" className="lib-sort-select" ariaLabel="排序"
                  value={sort} onChange={setSort} disabled={filter.kind === 'recent'} options={sortOptions} />
                <LiquidSegmented compact ariaLabel="视图" value={view} onChange={setView}
                  options={viewOptions.map(({ value, label, icon: Icon }) => ({ value, ariaLabel: `${label}视图`, title: `${label}视图`,
                    label: <span className="inline-flex items-center gap-1"><Icon size={14} strokeWidth={1.5} /><span>{label}</span></span> }))} />
              </div>
            </div>
            {showWorkspaceFilters && <div className="lib-mobile-filters" role="group" aria-label="专题类型">
              {workspaceFilters.map(({ id, label }) => <button key={id} type="button" aria-pressed={workspaceFilter === id}
                onClick={() => changeWorkspaceFilter(id)}>{label}</button>)}
            </div>}
            {showContextActions && <div className="lib-context-actions">
              {canExportAll && <GlassAction onClick={onExportAll} disabled={!live.length}>
                <ArrowDownToLine className="h-3.5 w-3.5" strokeWidth={1.5} />批量导出全部工作区
              </GlassAction>}
              {activeFolder && <>
                <span className="mr-1 flex items-center gap-1.5 text-[11.5px] text-[var(--ink-text-muted)]">
                  <span className="lib-folder-dot" style={{ backgroundColor: folderColor(activeFolder.id) }} />{folderDocuments.length} 份文档（含子文件夹）
                </span>
                <GlassAction onClick={() => setEdit({ kind: 'folder', parentId: activeFolder.id })}>
                  <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.5} />子文件夹
                </GlassAction>
                <GlassAction onClick={() => setEdit({ kind: 'folder', folder: activeFolder, parentId: activeFolder.parentId })}>
                  <Pencil className="h-3.5 w-3.5" strokeWidth={1.5} />重命名
                </GlassAction>
                <GlassAction disabled={!folderDocuments.length} onClick={() => onExport(folderDocuments, activeFolder.name)}>
                  <ArrowDownToLine className="h-3.5 w-3.5" strokeWidth={1.5} />导出文件夹
                </GlassAction>
                <GlassAction variant="danger" onClick={() => setEdit({ kind: 'delete-folder', folder: activeFolder })}>
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />删除文件夹
                </GlassAction>
              </>}
              {filter.kind === 'trash' && visible.length > 0 && <>
                <span className="mr-1 text-[11.5px] text-[var(--ink-text-muted)]">回收站中的文档可随时还原</span>
                <GlassAction variant="danger" onClick={() => setEdit({ kind: 'delete', ids: documents.filter((doc) => doc.trashedAt !== null).map((doc) => doc.id), all: true })}>
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />清空回收站
                </GlassAction>
              </>}
              {filter.kind === 'recent' && <GlassAction onClick={() => removeRecent()}>
                <X className="h-3.5 w-3.5" strokeWidth={1.5} />清除未固定历史
              </GlassAction>}
            </div>}
            {error && <div role="alert" className="mb-4 flex items-center justify-between gap-2 rounded-[8px] border border-red-500/30 bg-red-500/8 px-3 py-2 text-[12px] text-red-700 dark:text-red-300">
              <span>{error}</span>
              <GlassAction iconOnly aria-label="关闭" onClick={() => setError('')}><X className="h-3 w-3" strokeWidth={1.5} /></GlassAction>
            </div>}
            {showWelcome && <section className={`lib-empty fv-welcome${welcomeHydrating ? ' is-hydrating' : ''}`}
              aria-label={welcome.label} lang={welcomeLocale} data-welcome-state={welcomeState} role={welcomeHydrating ? 'status' : undefined}>
              {welcomeHydrating ? <>
                <span className="fv-welcome-spinner" aria-hidden="true" />
                <p className="fv-welcome-copy">{welcome.hydrating}</p>
              </> : <>
                <button type="button" className="fv-welcome-dismiss" aria-label={welcome.dismiss} title={welcome.dismiss} onClick={dismissWelcome}><X size={16} strokeWidth={1.5} /></button>
                <BrandMark variant="canvas" size={52} className="fv-welcome-mark" />
                <p className="fv-welcome-copy">{welcome[welcomeState]}</p>
                <div className="fv-welcome-actions">
                  <button type="button" className="fv-welcome-primary" onClick={createWorkspace}><Plus size={15} strokeWidth={1.5} />{welcome.create}</button>
                  <button type="button" className="fv-welcome-secondary" onClick={onOpen}><FilePlus2 size={15} strokeWidth={1.5} />{welcome.import}</button>
                </div>
                {welcomeState === 'local' && <div className="fv-welcome-discovery">
                  <span>{welcome.discovery}</span><button type="button" onClick={openFolvenAccountSettings}>{welcome.discoveryAction}</button>
                </div>}
              </>}
            </section>}
            {filter.kind === 'shared' && !sharedLoading && detachedDrafts.length > 0 && <section className="lib-detached-drafts-banner" aria-label="已脱离的私有草稿">
              <div className="lib-detached-drafts-heading"><div><strong>已脱离的私有草稿</strong><span>{detachedDrafts.length} 项 · 仅你可见</span></div>
                <span className="lib-detached-drafts-count">{detachedDrafts.length}</span></div>
              <ul>{detachedDrafts.map((draft) => {
                const days = Math.max(1, Math.ceil((draft.expires_at * 1000 - Date.now()) / 86_400_000));
                return <li key={draft.id}>
                  <div><strong>{draft.workspace_title}</strong><span>剩余 {days} 天过期 · {draft.layer_count} 个图层 · {draft.stroke_count} 笔</span></div>
                  <GlassAction size="sm" disabled={draftExporting !== null} onClick={() => void downloadDetachedDraft(draft)}>
                    <Download size={13} aria-hidden="true" />{draftExporting === draft.id ? '正在导出…' : '导出私有草稿'}
                  </GlassAction>
                </li>;
              })}</ul>
            </section>}
            {filter.kind === 'shared' ? sharedLoading ? <div className="lib-empty" role="status">正在载入共享工作区…</div>
              : sharedVisible.length ? <div className={`lib-grid lib-shared-grid${view === 'list' ? ' is-list' : ''}`}>
                {sharedVisible.map((item) => <LiquidSurface key={item.workspace_id} tier="surface" bucket="lg-refract-card" className={`lib-shared-card${view === 'list' ? ' is-list' : ''}`}>
                  <button type="button" onClick={() => onOpenSharedWorkspace?.(item.workspace_id, serverUrl, item.token)} aria-label={`打开共享工作区 ${item.title}`}>
                    <span className="lib-shared-owner-avatar">{item.owner_avatar_url ? <img src={item.owner_avatar_url} alt="" /> : (item.owner_name ?? '共享').slice(0, 1)}</span>
                    <span className="lib-shared-copy"><strong>{item.title}</strong><span>{item.owner_name ?? '协作者'} · {formatRelative(item.updated_at ?? 0)}</span></span>
                    <span className="lib-shared-permission">{item.role === 'editor' ? '可编辑' : '仅查看'}</span>
                    <span className="lib-shared-indicators">
                      <span>{item.allow_fork_export ? '允许另存与导出' : '房主已关闭另存与导出'}</span>
                      <span>{item.protect_owner_layer ? '原稿已保护' : '公共协作图层'}</span>
                    </span>
                    <ArrowRight size={14} aria-hidden="true" />
                  </button>
                </LiquidSurface>)}
              </div> : <div className="lib-empty"><div className="lib-empty-mark"><Users size={20} strokeWidth={1.5} /></div>
                <p className="m-0 text-[14px] font-medium">{query ? '没有匹配的共享工作区' : '暂无与我共享的工作区'}</p>
                <p className="mt-1 text-[12.5px] text-[var(--ink-text-muted)]">{syncEnabled && serverUrl && navigator.onLine !== false ? '接受协作邀请后，工作区会显示在这里。' : '连接账号后查看共享工作区，也可粘贴链接加入。'}</p>
                {onJoinCollab && <GlassAction size="md" onClick={onJoinCollab} aria-label="加入协作 / 打开链接"><Users size={14} />加入协作 / 打开链接</GlassAction>}
              </div>
              : filterNoMatch ? <div className="lib-empty lib-filter-empty" role="status" data-testid="library-filter-no-match">
                <div className="lib-empty-mark" aria-hidden="true"><Search size={20} strokeWidth={1.5} /></div>
                <p className="m-0 text-[14px] font-medium">{workspaceFilter !== 'all' && !query.trim()
                  ? `当前筛选「${activeWorkspaceFilterLabel}」下没有匹配文档` : '当前筛选条件下没有匹配文档'}</p>
                <p className="mt-1 text-[12.5px] text-[var(--ink-text-muted)]">{activeFolder
                  ? `该文件夹内共有 ${totalInScope} 份文档` : `${['recent', 'starred', 'tag', 'trash'].includes(filter.kind) ? '当前视图内' : '书架中'}共有 ${totalInScope} 份文档`}</p>
                <LiquidPillButton variant="prominent" size="md" onClick={resetDocumentFilters}>查看全部文档</LiquidPillButton>
              </div> : visible.length === 0 && childFolders.length === 0 ? showWelcome ? null : <div className="lib-empty">

              <div className="lib-empty-mark" aria-hidden="true">
                {filter.kind === 'trash' ? <Trash2 className="h-5 w-5" strokeWidth={1.5} /> : <BookOpen className="h-5 w-5" strokeWidth={1.5} />}
              </div>
              {filter.kind !== 'trash' && !query && live.length === 0 ? <>
                <p className="m-0 text-[15px] font-semibold">创建你的第一个专题工作区</p>
                <p className="mt-1.5 max-w-xs text-[13px] leading-relaxed text-[var(--ink-text-muted)]">在同一工作区自由组合多份资料与无限推导画布</p>
              </> : <>
                <p className="m-0 text-[14px] font-medium">{query ? `没有匹配「${query}」的文档` : `「${title}」暂无文档`}</p>
                <p className="mt-1 max-w-xs text-[12.5px] text-[var(--ink-text-muted)]">
                  {filter.kind === 'trash' ? '移到回收站的文档会出现在这里。' : '新建工作区，或导入资料与 .inkos 备份。拖放文件到窗口也可以导入。'}
                </p>
              </>}
              {filter.kind !== 'trash' && !query && <div className="mt-4 flex flex-wrap justify-center gap-2">
                <LiquidPillButton variant="prominent" size="md" className="lib-create-workspace" onClick={createWorkspace}>
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />新建工作区
                </LiquidPillButton>
                <GlassAction size="md" onClick={onOpen}><FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} />导入</GlassAction>
              </div>}
            </div> : <>
              {childFolders.length > 0 && <section className="lib-child-folders" aria-label="子文件夹">
                <h2 className="lib-child-folders-heading">子文件夹</h2>
                <div className={`lib-grid lib-folder-grid${view === 'list' ? ' is-list' : ''}`}>
                  {childFolders.map((folder) => {
                    const directDocuments = folderDocuments.filter((doc) => doc.folderId === folder.id);
                    const covers = directDocuments.slice(0, 4).map((doc) => summaries.get(doc.id)!.cover);
                    const nestedFolders = folders.filter((child) => child.parentId === folder.id);
                    return <button key={folder.id} type="button" data-folder-context-trigger className="lib-folder-card"
                      style={{ color: folderColor(folder.id) }}
                      aria-label={`打开文件夹 ${folder.name}`} title={folder.name}
                      onClick={() => switchFilter({ kind: 'folder', value: folder.id })}
                      onContextMenu={(event) => handleFolderContextMenu(event, folder)}
                      onKeyDown={(event) => handleFolderContextKeyDown(event, folder)}>
                      <FolderPreview covers={covers} folders={nestedFolders} />
                      <FolderIcon size={16} strokeWidth={1.5} aria-hidden="true" />
                      <span className="lib-folder-card-copy">
                        <span className="lib-folder-card-title">{folder.name}</span>
                        <span className="lib-folder-card-meta">{nestedFolders.length ? `${nestedFolders.length} 个子文件夹 · ` : ''}{directDocuments.length} 份文档</span>
                      </span>
                      <ArrowRight className="lib-folder-card-arrow" size={15} strokeWidth={1.5} aria-hidden="true" />
                    </button>;
                  })}
                </div>
              </section>}
              {visible.length > 0 && <div className={`lib-grid${view === 'list' ? ' is-list' : ''}`}>
              {visible.map((doc) => <DocumentCard key={doc.id} doc={doc} view={view} selecting={selecting} selected={selectedDocIds.has(doc.id)}
                syncEnabled={syncEnabled} cloudOnly={Boolean(syncEnabled && cachedHashes && summaries.get(doc.id)?.hashes.some((hash) => !cachedHashes.has(hash)))}
                edit={setEdit} retry={onSync} reportError={reportError} exportDocument={() => onExport([doc])}
                startDrag={(event) => startDrag(event, doc)} endDrag={endDrag} toggle={() => toggle(doc.id)}
                summary={summaries.get(doc.id)!} attach={onAttach && doc.trashedAt === null ? () => onAttach(doc.id) : undefined}
                onInsertDocRef={() => setDocRefSource(doc)} onViewBacklinks={() => setBacklinkDocument(doc)}
                onDocRefDrop={(docId) => void insertDocRefOnWorkspaceCanvas(doc.id, docId, { getCanvasCenter, revealSearchResult }).catch(reportError)}
                onAttachFiles={onAttachFiles} onAttachFolders={onAttachFolders} />)}
              </div>}
            </>}
          </div>
        </div>
      </div>
      {selecting && chosen.length > 0 && <LiquidSurface tier="control" bucket="lg-refract-pill-lg" role="region" aria-label="批量操作"
        className="lib-batch-bar">
        <span className="font-mono-tabular text-[12px] font-medium whitespace-nowrap">已选 {chosen.length} 项</span>
        <PillButton icon={Download} label="批量导出" onClick={() => onExport(chosen)} />
        {filter.kind === 'trash' ? <>
          <PillButton icon={RotateCcw} label="还原" onClick={() => {
            void Promise.all(chosen.map((doc) => updateDocument(doc.id, { trashedAt: null }))).catch(reportError);
            exitSelect();
          }} />
          <PillButton icon={Trash2} label="永久删除" danger onClick={() => { setEdit({ kind: 'delete', ids: chosen.map((doc) => doc.id) }); exitSelect(); }} />
        </> : <>
          <div className="relative">
            <PillButton icon={FolderInput} label="移动" expanded={moveMenu} onClick={() => setMoveMenu((value) => !value)} />
            {moveMenu && <LiquidSurface tier="modal" bucket="lg-refract-card" className="lib-move-menu" role="group" aria-label="移动到文件夹">
              <div className="lib-move-targets">
                <MoveTarget color="var(--ink-text-muted)" label="书架根目录" onClick={() => { moveDocuments(chosen.map((doc) => doc.id), null, '根目录', false); exitSelect(); }} />
                {folderRows(folders).map(({ folder }) => <MoveTarget key={folder.id} color={folderColor(folder.id)} label={folder.name}
                  onClick={() => { moveDocuments(chosen.map((doc) => doc.id), folder.id, folder.name, false); exitSelect(); }} />)}
              </div>
            </LiquidSurface>}
          </div>
          <PillButton icon={Trash2} label="删除" danger onClick={() => {
            void Promise.all(chosen.map((doc) => updateDocument(doc.id, { trashedAt: Date.now() }))).catch(reportError);
            exitSelect();
          }} />
        </>}
        <GlassAction iconOnly onClick={exitSelect} aria-label="关闭" title="关闭"><X className="h-3.5 w-3.5" strokeWidth={1.5} /></GlassAction>
      </LiquidSurface>}
    </main>
    {folderContextMenu && <FolderContextMenu state={folderContextMenu} items={folderMenuItems(folderContextMenu.folder)}
      close={closeFolderContextMenu} />}
    {edit && <EditLibrary edit={edit} folders={folders} close={() => setEdit(null)} onFolderDeleted={(folder) => {
      if (activeFolder?.id === folder.id) switchFilter(folder.parentId ? { kind: 'folder', value: folder.parentId } : { kind: 'all' });
    }} />}
    {docRefSource && <DocRefDestinationDialog source={docRefSource} onClose={() => setDocRefSource(null)} />}
    {backlinkDocument && <DocumentBacklinksDialog document={backlinkDocument} onClose={() => setBacklinkDocument(null)} />}
    {workspaceInit && <WorkspaceInitMorphCard {...workspaceInit} onClose={() => setWorkspaceInit(null)}
      onAttachFiles={onAttachInitialFiles ?? onAttachFiles} reportError={reportError} />}
  </div>;
}

function PillButton({ icon: Icon, label, onClick, danger, expanded }: {
  icon: LucideIcon; label: string; onClick(): void; danger?: boolean; expanded?: boolean;
}) {
  return <GlassAction variant={danger ? 'danger' : 'subtle'} aria-expanded={expanded} onClick={onClick}>
    <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} /><span>{label}</span>
  </GlassAction>;
}

function MoveTarget({ color, label, onClick }: { color: string; label: string; onClick(): void }) {
  return <GlassAction className="lib-move-target" onClick={onClick}>
    <FolderIcon className="h-3.5 w-3.5 shrink-0" style={{ color }} strokeWidth={1.5} /><span className="truncate">{label}</span>
  </GlassAction>;
}

/** Direction K theme-aware application mark shared by shell entry points. */
export function InkMark({ size = 24 }: { size?: number }) {
  return <BrandMark variant="canvas" size={size} />;
}
