import { ArrowLeft, ArrowRight, Clock, FileCode2, FileText, Folder, Hash, PenTool, Pin, Search, Sparkles, X, Zap, type LucideIcon } from 'lucide-react';
import { liveQuery } from 'dexie';
import { useEffect, useMemo, useRef, useState } from 'react';
import { searchFts, type FtsEntry } from '../db/ftsIndex';
import { indexPdfDocument } from '../db/pdfTextIndex';
import { focusOrOpenDockResource, openTab, removeRecent, updateDocument } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import { DEFAULT_GLOBAL_CANVAS_TITLE, getDockResources, isTopLevelWorkspace, resolveCanvasTargetId, resolveStudyWorkspace, workspaceTargetFilter } from '../store/workspaceModel';
import type { InkDocument } from '../types/ink';
import { LiquidPillButton, LiquidSegmented, LiquidSurface } from '../ui/glass';
import { mountSpringLens } from '../ui/glass/glassEngine';
import { recentDocuments, type LibraryFilter } from './LibraryView';

type Action = { label: string; keywords?: string; run(): void };
type Group = '操作' | '最近打开' | '文档' | '文件夹' | '标签' | FtsEntry['source'];
type Result = Action & { id: string; group: Group; doc?: InkDocument; entry?: FtsEntry; excerpt?: string; location?: string; keepOpen?: boolean };
type SourceFilter = 'all' | FtsEntry['source'];

function fuzzyScore(value: string, query: string): number {
  const text = value.normalize('NFKC').toLowerCase();
  const index = text.indexOf(query);
  if (index >= 0) return 1000 - index * 3 - text.length * 0.02;
  let score = 0, last = -1;
  for (const char of query) {
    const position = text.indexOf(char, last + 1);
    if (position < 0) return -1;
    score += 12 - (position - last) + (position === last + 1 ? 8 : 0);
    last = position;
  }
  return Math.max(0, score);
}

const sources: { id: SourceFilter; label: string }[] = [
  { id: 'all', label: '全部' }, { id: 'pdf-text', label: 'PDF 正文' }, { id: 'markdown', label: 'Markdown / LaTeX' }, { id: 'handwriting', label: '手写转录' },
];
const groupMeta: Record<Group, { label: string; icon: LucideIcon }> = {
  操作: { label: '操作', icon: Zap }, 最近打开: { label: '最近打开', icon: Clock }, 文档: { label: '文档', icon: FileText },
  文件夹: { label: '文件夹', icon: Folder }, 标签: { label: '标签', icon: Hash },
  'pdf-text': { label: 'PDF 正文', icon: FileText }, markdown: { label: 'Markdown 笔记', icon: FileCode2 }, handwriting: { label: '手写转录', icon: PenTool },
};
const GLASS_BTN_STYLE = { boxShadow: 'inset 0 0.5px 0 var(--lg-rim-top), var(--lg-shadow-sm)' } as const;

function highlightExcerpt(excerpt: string, query: string) {
  const phrase = query.trim().replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!phrase) return excerpt;
  return excerpt.split(new RegExp(`(${phrase})`, 'iu')).map((part, position) =>
    position % 2 === 0 ? part : <mark key={position}>{part}</mark>);
}

/** Human label for where an FTS hit lives. */
export function describeLocation(entry: FtsEntry, workspace?: InkDocument): string {
  if (entry.targetId.startsWith('pdf-scratch-doc:') || entry.targetId.startsWith('board:') || entry.targetId.startsWith('workspace-canvas:')) {
    return workspace?.workspace?.resources.find((resource) => resolveCanvasTargetId(resource) === entry.targetId)?.label
      ?? DEFAULT_GLOBAL_CANVAS_TITLE;
  }
  const page = Number(entry.targetId.slice(entry.targetId.lastIndexOf(':') + 1));
  if (entry.targetId.startsWith('pdf-scratch-page:')) return `随页笔记 · P.${page}`;
  return Number.isFinite(page) ? `P.${page}` : '';
}

async function openDocument(doc: InkDocument) {
  if (!doc.parentWorkspaceId) return openTab(doc.id);
  const { documents } = useInkStore.getState();
  const workspace = documents.find((entry) => entry.id === doc.parentWorkspaceId && entry.trashedAt === null && isTopLevelWorkspace(entry));
  if (!workspace) return;
  const resource = getDockResources(resolveStudyWorkspace(workspace, documents)).find((entry) =>
    entry.kind === 'canvas' ? resolveCanvasTargetId(entry) === `board:${doc.id}`
      : entry.kind === doc.kind && (entry.docId ?? entry.id) === doc.id);
  if (!resource) return;
  openTab(workspace.id);
  await focusOrOpenDockResource(workspace.id, resource.id);
}

export function CommandPalette({ onClose, actions, onFilter, onJump, activePdf: activePdfProp, onInsertDocRef }: {
  onClose(): void; actions: Action[]; onFilter(filter: LibraryFilter): void; onJump(entry: FtsEntry): void; activePdf?: InkDocument;
  onInsertDocRef?(docId: string): void;
}) {
  const documents = useInkStore((state) => state.documents);
  const folders = useInkStore((state) => state.folders);
  const recentIds = useInkStore((state) => state.recentIds);
  const activeTabId = useInkStore((state) => state.activeTabId);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [filter, setFilter] = useState<SourceFilter>('all');
  const [selectingDocRef, setSelectingDocRef] = useState(false);
  const [matches, setMatches] = useState<{ query: string; entries: FtsEntry[] }>({ query: '', entries: [] });
  const [opener] = useState(() => typeof document === 'undefined' ? null : document.activeElement);
  const searchRowRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lensRef = useRef<ReturnType<typeof mountSpringLens>>(null);
  useEffect(() => {
    const dialog = searchRowRef.current?.closest<HTMLElement>('[role="dialog"]');
    if (!dialog) return;
    const cycleFocus = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented) return;
      const controls = [...dialog.querySelectorAll<HTMLElement>('input, button:not(:disabled)')]
        .filter((control) => control.getClientRects().length > 0);
      const from = event.shiftKey ? controls.at(0) : controls.at(-1);
      const to = event.shiftKey ? controls.at(-1) : controls.at(0);
      if (event.target === from && to) {
        event.preventDefault();
        to.focus();
      }
    };
    dialog.addEventListener('keydown', cycleFocus);
    return () => {
      dialog.removeEventListener('keydown', cycleFocus);
      if (document.activeElement === document.body && opener instanceof HTMLElement) opener.focus({ preventScroll: true });
    };
  }, [opener]);
  const availableById = useMemo(() => {
    const liveDocuments = documents.filter((doc) => doc.trashedAt === null);
    const workspaceIds = new Set(liveDocuments.filter(isTopLevelWorkspace).map(({ id }) => id));
    return new Map(liveDocuments.filter((doc) => !doc.parentWorkspaceId || workspaceIds.has(doc.parentWorkspaceId))
      .map((doc) => [doc.id, doc]));
  }, [documents]);
  const availableIds = useMemo(() => new Set(availableById.keys()), [availableById]);
  const activePdf = useMemo(() => {
    const selected = availableById.get(activePdfProp?.id ?? activeTabId ?? '');
    return selected?.kind === 'pdf' ? selected : undefined;
  }, [activePdfProp, activeTabId, availableById]);
  useEffect(() => {
    const normalizedQuery = query.trim();
    if (selectingDocRef || normalizedQuery.length < 2) {
      setMatches({ query, entries: [] });
      return;
    }
    if (activePdf?.sourceSha256) {
      void indexPdfDocument(activePdf.id, activePdf.sourceSha256, activePdf.updatedAt).catch(() => undefined);
    }
    const filters = new Map<string, ReturnType<typeof workspaceTargetFilter>>();
    const visible = (entry: FtsEntry) => {
      const doc = availableById.get(entry.docId);
      const root = doc?.parentWorkspaceId ? availableById.get(doc.parentWorkspaceId) : doc;
      if (!root?.workspace) return true;
      if (!filters.has(root.id)) filters.set(root.id, workspaceTargetFilter(resolveStudyWorkspace(root, documents)));
      return filters.get(root.id)!(entry);
    };
    const subscription = liveQuery(() => searchFts(query, { docIds: availableIds, visible })).subscribe({
      next: (entries) => setMatches({ query, entries }), error: () => setMatches({ query, entries: [] }),
    });
    return () => subscription.unsubscribe();
  }, [activePdf, availableIds, availableById, documents, query, selectingDocRef]);
  const results = useMemo<Result[]>(() => {
    const normalized = query.normalize('NFKC').toLowerCase().trim();
    const content: Result[] = !selectingDocRef && normalized && matches.query === query ? matches.entries.flatMap((entry) => {
      const doc = availableById.get(entry.docId);
      if (!doc || (filter !== 'all' && entry.source !== filter)) return [];
      const workspace = doc.parentWorkspaceId ? availableById.get(doc.parentWorkspaceId) : doc;
      const text = (entry.text.trim() || entry.latex || '').replace(/\s+/g, ' ');
      const position = text.toLowerCase().indexOf(normalized);
      const excerpt = position > 35 ? `…${text.slice(position - 30, position + 140)}` : text.slice(0, 170);
      return [{ id: entry.id, label: doc.title, excerpt, location: describeLocation(entry, workspace), group: entry.source, entry, run: () => onJump(entry) }];
    }) : [];
    if (filter !== 'all') return content.slice(0, 80);
    const available = [...availableById.values()];
    const open = (doc: InkDocument) => { void openDocument(doc).catch((error) => console.error('无法打开文档', error)); };
    const recents = recentDocuments(available, recentIds);
    const tags = [...new Set(available.flatMap((doc) => doc.tags))];
    const documentEntries: Result[] = available.map((doc) => ({ label: doc.title, keywords: `${doc.kind} ${doc.tags.join(' ')}`,
      id: doc.id, group: '文档', doc, run: () => selectingDocRef ? onInsertDocRef?.(doc.id) : open(doc) }));
    const workspace = availableById.get(activeTabId ?? '');
    const blockDocuments = workspace?.workspace?.resources.filter(({ kind }) => kind === 'blockdoc') ?? [];
    const entries: Result[] = selectingDocRef ? documentEntries : [
      ...actions.map((action) => ({ ...action, id: `action:${action.label}`, group: '操作' as const })),
      ...blockDocuments.map((resource) => ({
        id: 'blockdoc:' + resource.id, label: '打开块文档 · ' + resource.label, group: '操作' as const,
        keywords: 'blockdoc ' + resource.label,
        run: () => { if (workspace) void focusOrOpenDockResource(workspace.id, resource.id); },
      })),
      ...(onInsertDocRef && available.length ? [{ id: 'action:doc-ref', label: '插入文档引用卡', keywords: 'docRef reference insert card 添加到画布',
        group: '操作' as const, keepOpen: true, run: () => { setSelectingDocRef(true); setQuery(''); setIndex(0); } }] : []),
      ...recents.map((doc) => ({ label: doc.title, id: `recent:${doc.id}`, group: '最近打开' as const, doc, run: () => open(doc) })),
      ...documentEntries,
      ...folders.map((folder) => ({ label: folder.name, id: folder.id, group: '文件夹' as const, run: () => onFilter({ kind: 'folder', value: folder.id }) })),
      ...tags.map((tag) => ({ label: `#${tag}`, id: `tag:${tag}`, group: '标签' as const, run: () => onFilter({ kind: 'tag', value: tag }) })),
    ];
    const ranked = normalized ? entries.map((entry) => ({ entry, score: Math.max(fuzzyScore(entry.label, normalized),
      fuzzyScore(entry.keywords ?? '', normalized) - 25) })).filter(({ score }) => score >= 0)
      .sort((a, b) => b.score - a.score).slice(0, 60).map(({ entry }) => entry) : entries.filter((entry) => selectingDocRef || entry.group !== '文档').slice(0, 40);
    return [...content.slice(0, 40), ...ranked].slice(0, 80);
  }, [activeTabId, availableById, folders, recentIds, actions, matches, onFilter, onJump, onInsertDocRef, query, filter, selectingDocRef]);
  const activeIndex = Math.min(index, results.length - 1);
  const current = results[activeIndex];
  const activeRecentDoc = !selectingDocRef && current?.group === '最近打开' ? current.doc : undefined;
  const preview = current?.entry ? current : results.find((result) => result.entry);
  const hasResults = results.length > 0;

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const lens = mountSpringLens(list, {
      lensSelector: ':scope > .lg-sel-lens',
      activeSelector: '[role="option"][aria-selected="true"]',
      itemSelector: '[role="option"]',
      axis: 'y',
    });
    lensRef.current = lens;
    return () => {
      lens?.destroy();
      lensRef.current = null;
    };
  }, [hasResults]);
  useEffect(() => {
    lensRef.current?.sync(true);
  }, [index, results.length]);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  function run(result: Result | undefined) {
    if (!result) return;
    if (!result.keepOpen) onClose();
    result.run();
  }
  return <div className="ink-spotlight-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <LiquidSurface tier="modal" role="dialog" aria-modal="true" aria-label={selectingDocRef ? '选择引用文档' : '搜索与命令'} className="ink-command-dialog ink-spotlight-dialog">
    <div ref={searchRowRef} className="ink-spotlight-search">
      {selectingDocRef ? <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="返回命令"
        className="shrink-0" onClick={() => { setSelectingDocRef(false); setQuery(''); setIndex(0); }}>
        <ArrowLeft size={15} strokeWidth={1.5} aria-hidden="true" />
      </LiquidPillButton> : <Search className="ink-spotlight-search-icon" size={17} strokeWidth={1.5} aria-hidden="true" />}
      <input key={selectingDocRef ? 'doc-ref' : 'search'} autoFocus autoComplete="off" aria-label={selectingDocRef ? '搜索要引用的文档' : '搜索文档和内容'}
        placeholder={selectingDocRef ? '搜索要引用的文档…' : '搜索文档、PDF 正文、Markdown 笔记或手写…'} value={query}
        className="ink-spotlight-input"
        onChange={(event) => { setQuery(event.currentTarget.value); setIndex(0); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !results.length) return;
          if (event.key === 'Enter') { event.preventDefault(); run(current ?? results[0]); }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const next = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
            setIndex(next);
            document.getElementById(`ink-command-result-${next}`)?.scrollIntoView?.({ block: 'nearest' });
          }
        }} />
      <kbd className="ink-spotlight-escape font-mono-tabular">ESC</kbd>
      <LiquidPillButton iconOnly variant="subtle" size="sm" aria-label="关闭" className="shrink-0" onClick={onClose} style={GLASS_BTN_STYLE}>
        <X size={15} strokeWidth={1.5} aria-hidden="true" />
      </LiquidPillButton>
    </div>
    {!selectingDocRef && <div className="ink-spotlight-filters">
      <div className="ink-spotlight-source-scroll">
        <LiquidSegmented compact ariaLabel="内容来源" value={filter} onChange={(next) => { setFilter(next); setIndex(0); }}
          options={sources.map((source) => ({ value: source.id, label: source.label }))} />
      </div>
      <span className="ink-spotlight-count font-mono-tabular">{results.length} 项</span>
    </div>}
    <div className={selectingDocRef ? 'ink-spotlight-body ink-spotlight-body-doc-ref' : 'ink-spotlight-body'}>
      <div className="ink-spotlight-results">
        {!results.length ? <div className="flex h-44 flex-col items-center justify-center text-center">
          <p className="m-0 text-[13px] font-medium text-[var(--ink-text-primary)]">{query ? `没有匹配「${query}」的结果` : '输入关键词开始搜索'}</p>
          {!selectingDocRef && <p className="mt-1 text-[12px] text-[var(--ink-text-secondary)]">支持 PDF 正文、Markdown / LaTeX 笔记与离线手写识别结果。</p>}
        </div> : <div className="ink-spotlight-list" ref={listRef} role="listbox" aria-label="结果">
          <span className="lg-sel-lens lg-sel-lens-nav ink-spotlight-lens" aria-hidden="true">
            <span className="lg-refract-backdrop" data-refract-bucket="lens" />
          </span>
          {results.map((result, position) => {
            const meta = groupMeta[result.group];
            const Icon = result.doc?.kind === 'board' && result.group !== '操作' ? Sparkles : meta.icon;
            const active = position === activeIndex;
            return <div key={`${result.group}:${result.id}`} id={`ink-command-result-${position}`} role="option" aria-selected={active}
              onClick={() => run(result)} onMouseEnter={() => setIndex(position)}
              className="ink-spotlight-option group flex w-full cursor-pointer items-start gap-2.5 px-2.5 py-2 text-left">
              <Icon strokeWidth={1.5} aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-text-secondary)]" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[12.5px] font-medium text-[var(--ink-text-primary)]">{result.label}</span>
                  <span className="font-mono-tabular shrink-0 text-[10.5px] text-[var(--ink-text-secondary)]">{result.location ?? meta.label}</span>
                </div>
                {result.excerpt && <p className={`mt-0.5 mb-0 line-clamp-2 text-[11.5px] leading-snug text-[var(--ink-text-secondary)] ${result.group === 'handwriting' ? 'font-handwriting text-[15px]' : ''}`}>{result.excerpt}</p>}
              </div>
            </div>;
          })}
        </div>}
        {!selectingDocRef && (activeRecentDoc || (recentIds.some((id) => !documents.find((doc) => doc.id === id)?.pinned) && !query)) && <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ink-border)] pt-2">
          {activeRecentDoc ? <div className="flex items-center gap-1" role="group" aria-label={`最近打开操作：${activeRecentDoc.title}`}>
            <button type="button" title={activeRecentDoc.pinned ? '取消固定' : '固定'} aria-label={activeRecentDoc.pinned ? '取消固定' : '固定'} aria-pressed={activeRecentDoc.pinned}
              onClick={() => void updateDocument(activeRecentDoc.id, { pinned: !activeRecentDoc.pinned })}
              className={`inline-flex items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px] transition-colors hover:bg-[var(--ink-subtle)] ${activeRecentDoc.pinned ? 'text-[var(--accent)]' : 'text-[var(--ink-text-secondary)] hover:text-[var(--ink-text-primary)]'}`}>
              <Pin className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
              <span>{activeRecentDoc.pinned ? '取消固定' : '固定'}</span>
            </button>
            <button type="button" aria-label="移出最近打开" title="移出最近打开" onClick={() => removeRecent(activeRecentDoc.id)}
              className="inline-flex items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px] text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]">
              <X className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
              <span>移出最近打开</span>
            </button>
          </div> : <span />}
          {recentIds.some((id) => !documents.find((doc) => doc.id === id)?.pinned) && !query && <button type="button" onClick={() => { removeRecent(); setIndex(0); }}
            className="rounded-[7px] px-2 py-1.5 text-[11.5px] text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]">清除未固定的最近记录</button>}
        </div>}
      </div>
      {!selectingDocRef && <aside className="ink-spotlight-preview">
        {preview?.entry ? <>
          <div className="ink-spotlight-preview-well">
            <span className="ink-spotlight-preview-source">{groupMeta[preview.group].label}{preview.location ? ` · ${preview.location}` : ''}</span>
            <h3 className="m-0 mt-2 text-[13.5px] leading-snug font-semibold text-[var(--ink-text-primary)]">{preview.label}</h3>
            <p className={`ink-spotlight-preview-excerpt ${preview.group === 'handwriting' ? 'font-handwriting text-[17px]' : 'text-[12px]'}`}>
              {highlightExcerpt(preview.excerpt ?? '', query)}
            </p>
            {preview.entry.latex && <code className="ink-spotlight-preview-latex font-mono-tabular">{preview.entry.latex}</code>}
          </div>
          <LiquidPillButton size="sm" onClick={() => run(preview)} className="ink-spotlight-preview-jump">
            <span>跳转到{preview.location || '目标'}</span><ArrowRight size={14} strokeWidth={1.5} aria-hidden="true" className="text-[var(--accent)]" />
          </LiquidPillButton>
        </> : <p className="m-0 text-[12px] text-[var(--ink-text-secondary)]">
          按 <kbd className="font-mono-tabular">↑</kbd> <kbd className="font-mono-tabular">↓</kbd> 选择，<kbd className="font-mono-tabular">Enter</kbd> 打开。
        </p>}
      </aside>}
    </div>
    </LiquidSurface>
  </div>;
}
