import { AlertCircle, ArrowLeft, Check, FileDown, FilePlus2, Grid2X2, Grid3X3, Plus, Redo2, Trash2, Undo2, X } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { normalizeWheelDelta } from '../canvas/wheelRouter';
import { Dialog } from '../components/Dialog';
import { LiquidPillButton, LiquidSelect, LiquidSlider, LiquidSurface, LiquidSwitch } from '../ui/glass';
import { formatPageRange, mergePageSelections, needsImportConfirm, parsePageRange } from './pageFrameImport';
import { retainPdfPage } from './pdfPageLifetime';
import { loadPdfThumbnail } from './pdfThumbnail';
import { createThumbnailPackReader } from './thumbnailPackReader';
import type { InkDocument } from '../types/ink';
import type { OrderedPdfPage } from './pdfPageOrder';
import './pdfThumbnailGrid.css';

interface PdfThumbnailGridProps {
  pdf: PDFDocumentProxy;
  sha256?: string;
  thumbnailPacks?: InkDocument['thumbnailPacks'];
  pages: readonly OrderedPdfPage[];
  currentPage: number;
  measuredPageSizes?: ReadonlyMap<number, { width: number; height: number }>;
  annotated: ReadonlySet<number>;
  concurrency: number;
  onClose: () => void;
  onJump: (page: number) => void;
  onInsert?: (paper: import('../types/ink').PaperPattern, paperConfig?: import('../types/ink').PaperConfig,
    afterPageNumber?: number) => void;
  onDeleteVirtualPage?: (pageId: number) => void;
  onDeletePages?: (pageIds: number[]) => void;
  onExport?: (pages: number[]) => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  toast?: { message: string; canUndo: boolean } | null;
  canvasImport?: {
    importPages(pages: readonly number[], signal: AbortSignal): Promise<void>;
    startDrag(data: DataTransfer, page: number): void;
    endDrag(): void;
    showCanvas?(): Promise<void>;
  };
}

const minThumbSize = 130;
const maxThumbSize = 480;
const gap = 12;
const horizontalPadding = 32;
const fallbackLayout = { columns: 1, rowHeight: 232 };
const bufferRows = 1;
const maxConcurrentThumbnails = 3;
const maxMemoryEntries = 84;

interface GridEntry extends OrderedPdfPage {
  number: number;
}

function thumbnailLayout(width: number, thumbSize: number, docAspect: number) {
  if (width === 0) return fallbackLayout;
  const available = Math.max(13, width - horizontalPadding);
  const columns = Math.max(1, Math.floor((available + gap) / (thumbSize + gap)));
  const cardWidth = (available - (columns - 1) * gap) / columns;
  const previewHeight = Math.round((cardWidth - 12) / docAspect);
  return { columns, rowHeight: previewHeight + 48 };
}

function pageAspect(width: number, height: number) {
  return Math.max(0.58, Math.min(2, width / height));
}

function clampThumbSize(size: number) {
  return Math.max(minThumbSize, Math.min(maxThumbSize, size));
}

function useThumbnailQueue(pdf: PDFDocumentProxy, sha256: string | undefined, concurrency: number,
  packs: InkDocument['thumbnailPacks']) {
  const readPack = useMemo(() => createThumbnailPackReader(sha256, packs, pdf.numPages), [sha256, packs, pdf]);
  const [images, setImages] = useState<ReadonlyMap<number, { image: string | null; highQuality: boolean }>>(() => new Map());
  const session = useRef({
    wanted: [] as number[],
    highQuality: false,
    completed: new Map<number, { image: string | null; highQuality: boolean }>(),
    active: new Map<number, AbortController>(),
    pump: null as (() => void) | null,
  });

  const pump = useCallback(() => {
    const queue = session.current;
    while (queue.active.size < concurrency) {
      const { highQuality } = queue;
      const page = queue.wanted.find((id) => {
        const cached = queue.completed.get(id);
        return !queue.active.has(id) && (!cached || (highQuality && !cached.highQuality));
      });
      if (page === undefined) break;
      const controller = new AbortController();
      queue.active.set(page, controller);
      const options = highQuality ? { maxWidth: 640, maxHeight: 640, readPack } : { readPack };
      void loadPdfThumbnail(pdf, sha256, page, controller.signal, options).catch(() => null).then((image) => {
        if (controller.signal.aborted) return;
        queue.completed.set(page, { image: image ?? queue.completed.get(page)?.image ?? null, highQuality });
        if (queue.completed.size > maxMemoryEntries) {
          const oldest = [...queue.completed.keys()].find((key) => !queue.wanted.includes(key));
          if (oldest !== undefined) queue.completed.delete(oldest);
        }
        setImages(new Map(queue.completed));
      }).finally(() => {
        queue.active.delete(page);
        queue.pump?.();
      });
    }
  }, [concurrency, pdf, sha256, readPack]);

  const setWanted = useCallback((entries: readonly GridEntry[], highQuality: boolean) => {
    const queue = session.current;
    queue.highQuality = highQuality;
    queue.wanted = entries.filter((entry) => !entry.paper).map((entry) => entry.id);
    for (const page of queue.wanted) {
      const cached = queue.completed.get(page);
      if (cached === undefined) continue;
      queue.completed.delete(page);
      queue.completed.set(page, cached);
    }
    for (const [page, controller] of queue.active) {
      if (!queue.wanted.includes(page)) controller.abort();
    }
    pump();
  }, [pump]);

  useLayoutEffect(() => {
    const queue = session.current;
    queue.pump = pump;
    return () => {
      queue.pump = null;
      for (const controller of queue.active.values()) controller.abort();
      queue.wanted = [];
      queue.completed.clear();
      setImages(new Map());
    };
  }, [pump]);

  return { images, setWanted };
}

export function PdfThumbnailGrid({ pdf, sha256, pages, currentPage, measuredPageSizes, annotated, concurrency, onClose,
  onJump, onInsert, onDeleteVirtualPage, onDeletePages, onExport, canUndo = false, canRedo = false, onUndo, onRedo, toast,
  canvasImport, thumbnailPacks }: PdfThumbnailGridProps) {
  const [onlyAnnotated, setOnlyAnnotated] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [importMode, setImportMode] = useState(false);
  const [range, setRange] = useState('');
  const [checked, setChecked] = useState<Set<number>>(() => new Set());
  const [confirmPages, setConfirmPages] = useState<readonly number[] | null>(null);
  const [importing, setImporting] = useState(false);
  const [showingCanvas, setShowingCanvas] = useState(false);
  const [importError, setImportError] = useState('');
  const importRequest = useRef<AbortController | null>(null);
  const [paper, setPaper] = useState<'blank' | 'dot-ruled' | 'grid'>('dot-ruled');
  const [thumbSize, setThumbSize] = useState(220);
  const [discoveredAspect, setDiscoveredAspect] = useState<number>();
  const firstMeasured = measuredPageSizes?.get(1) ?? measuredPageSizes?.values().next().value;
  const docAspect = firstMeasured ? pageAspect(firstMeasured.width, firstMeasured.height) : discoveredAspect ?? 0.72;
  const [viewport, setViewport] = useState({ ...fallbackLayout, start: 0, end: 0 });
  const lastSelection = useRef<number | null>(null);
  const geometry = useRef({ thumbSize, docAspect });
  geometry.current = { thumbSize, docAspect };
  const scroll = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const importingPages = importMode ? canvasImport : undefined;
  const isImportMode = Boolean(importingPages);
  const endPageDrag = importingPages?.endDrag;
  const originalIds = useMemo(() => new Set(pages.filter((page) => !page.paper).map(({ id }) => id)), [pages]);
  const rangePages = useMemo(() => parsePageRange(range, pdf.numPages).filter((id) => originalIds.has(id)), [range, pdf.numPages, originalIds]);
  const importSelection = useMemo(() => mergePageSelections(rangePages, checked).filter((id) => originalIds.has(id)), [rangePages, checked, originalIds]);
  const importSelectionSet = useMemo(() => new Set(importSelection), [importSelection]);
  const entries = useMemo(() => pages.flatMap((page, index): GridEntry[] => (
    (!isImportMode || !page.paper) && (!onlyAnnotated || annotated.has(page.id))
      ? [{ ...page, number: isImportMode ? page.id : index + 1 }] : []
  )), [annotated, isImportMode, onlyAnnotated, pages]);
  const currentEntries = useRef(entries);
  currentEntries.current = entries;
  const initialPage = useRef(currentPage);
  const { images, setWanted } = useThumbnailQueue(pdf, sha256,
    Math.max(1, Math.min(maxConcurrentThumbnails, Math.floor(concurrency) || maxConcurrentThumbnails)), thumbnailPacks);

  const readViewport = useCallback(() => {
    const element = scroll.current;
    if (!element) return;
    const { thumbSize, docAspect } = geometry.current;
    const { columns, rowHeight } = thumbnailLayout(element.clientWidth, thumbSize, docAspect);
    const firstVisible = Math.floor(element.scrollTop / rowHeight) * columns;
    const lastVisible = Math.ceil((element.scrollTop + element.clientHeight) / rowHeight) * columns;
    const start = Math.max(0, firstVisible - bufferRows * columns);
    const end = lastVisible + bufferRows * columns;
    setWanted([
      ...currentEntries.current.slice(firstVisible, end),
      ...currentEntries.current.slice(start, firstVisible),
    ], thumbSize >= 280);
    setViewport((current) => current.columns === columns && current.rowHeight === rowHeight && current.start === start && current.end === end
      ? current : { columns, rowHeight, start, end });
  }, [setWanted]);

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const { thumbSize, docAspect } = geometry.current;
    const { columns, rowHeight } = thumbnailLayout(element.clientWidth, thumbSize, docAspect);
    const originalPage = pages[initialPage.current - 1];
    const index = isImportMode ? currentEntries.current.findIndex(({ id }) => id === originalPage?.id) : initialPage.current - 1;
    element.scrollTop = onlyAnnotated ? 0 : Math.floor(Math.max(0, index) / columns) * rowHeight;
    readViewport();
  }, [isImportMode, onlyAnnotated, readViewport]);

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(readViewport);
    observer.observe(element);
    return () => observer.disconnect();
  }, [readViewport]);

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const layout = thumbnailLayout(element.clientWidth, thumbSize, docAspect);
    if (layout.columns !== viewport.columns || layout.rowHeight !== viewport.rowHeight) {
      const firstVisible = Math.floor(element.scrollTop / viewport.rowHeight) * viewport.columns;
      element.scrollTop = Math.floor(firstVisible / layout.columns) * layout.rowHeight;
    }
    readViewport();
  }, [entries, thumbSize, docAspect, readViewport]);
  useEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const zoom = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, element.clientHeight);
      setThumbSize((size) => clampThumbSize(size - deltaY * 0.4));
    };
    element.addEventListener('wheel', zoom, { passive: false });
    return () => element.removeEventListener('wheel', zoom);
  }, []);
  useEffect(() => {
    if (firstMeasured || sha256 || !pdf.numPages) return;
    let canceled = false;
    void pdf.getPage(1).then((page) => {
      const release = retainPdfPage(page);
      try {
        if (canceled) return;
        const { width, height } = page.getViewport({ scale: 1 });
        setDiscoveredAspect(pageAspect(width, height));
      } finally {
        release();
      }
    }).catch(() => undefined);
    return () => { canceled = true; };
  }, [firstMeasured, pdf, sha256]);
  useLayoutEffect(() => { closeButton.current?.focus(); }, []);
  useEffect(() => {
    setImporting(false);
    return () => {
      importRequest.current?.abort();
      importRequest.current = null;
    };
  }, [pdf]);
  useEffect(() => endPageDrag, [endPageDrag]);

  function toggleSelection(id: number, extend: boolean) {
    const anchor = lastSelection.current;
    lastSelection.current = id;
    setSelected((previous) => {
      const next = new Set(previous);
      const first = extend ? entries.findIndex((page) => page.id === anchor) : -1;
      if (first >= 0) {
        const last = entries.findIndex((page) => page.id === id);
        for (const page of entries.slice(Math.min(first, last), Math.max(first, last) + 1)) next.add(page.id);
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleImportSelection(page: number) {
    const selected = importSelectionSet.has(page);
    setChecked((previous) => {
      const next = new Set(previous);
      if (selected) next.delete(page);
      else next.add(page);
      return next;
    });
    if (selected && rangePages.includes(page)) setRange(formatPageRange(rangePages.filter((entry) => entry !== page)));
  }

  async function submitImport(selectedPages: readonly number[]) {
    if (!canvasImport || importRequest.current || !selectedPages.length) return;
    const request = new AbortController();
    importRequest.current = request;
    setConfirmPages(null);
    setImportError('');
    setImporting(true);
    try {
      await canvasImport.importPages(selectedPages, request.signal);
      if (!request.signal.aborted) onClose();
    } catch (error) {
      if (!request.signal.aborted) setImportError(error instanceof Error ? error.message : '无法导入 PDF 页');
    } finally {
      if (importRequest.current === request) {
        importRequest.current = null;
        setImporting(false);
      }
    }
  }

  async function showCanvas() {
    if (!canvasImport?.showCanvas || showingCanvas) return;
    setShowingCanvas(true);
    setImportError('');
    try {
      await canvasImport.showCanvas();
    } catch {
      setImportError('无法并排打开画布');
    } finally {
      setShowingCanvas(false);
    }
  }

  const title = importingPages ? '导入到画布' : '页面管理';
  const selection = pages.flatMap((page, index) => selected.has(page.id) ? [{ id: page.id, number: index + 1 }] : []);
  const selectionCount = importingPages ? importSelection.length : selection.length;
  const insertTargetPage = selection.at(-1)?.number ?? currentPage;
  const { rowHeight } = viewport;
  function deletePages(ids: number[]) {
    scroll.current?.focus({ preventScroll: true });
    onDeletePages?.(ids);
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of ids) next.delete(id);
      return next;
    });
  }
  return <aside className="pdf-thumbnail-panel" aria-label={title} onKeyDown={(event) => {
    if (confirmPages || event.nativeEvent.isComposing) return;
    const key = event.key.toLowerCase();
    if (key === 'tab' || event.code === 'Space') event.stopPropagation();
    if (key === 'escape') {
      event.stopPropagation();
      onClose();
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'z' || key === 'y') && (onUndo || onRedo)) {
      event.preventDefault();
      event.stopPropagation();
      if (key === 'y' || event.shiftKey) {
        if (canRedo) onRedo?.();
      } else if (canUndo) onUndo?.();
    }
  }}>
    <LiquidSurface as="header" tier="surface" bucket="lg-refract-card" className="pdf-thumbnail-command">
      <div className="pdf-thumbnail-header">
        <div className="pdf-lt-heading">
          <LiquidPillButton size="sm" variant="ghost" onClick={onClose}><ArrowLeft size={15} aria-hidden="true" /> 返回阅读</LiquidPillButton>
          <h2><Grid2X2 size={18} strokeWidth={1.5} aria-hidden="true" /> {title}</h2>
          <span className="pdf-lt-count">共 {pages.length} 页</span>
          {selectionCount > 0 && <>
            <span className="pdf-lt-count pdf-lt-selection">已选 {selectionCount} 页</span>
            <LiquidPillButton size="sm" variant="ghost" disabled={importing} onClick={() => {
              if (importingPages) { setRange(''); setChecked(new Set()); }
              else { setSelected(new Set()); lastSelection.current = null; }
            }}>取消选择</LiquidPillButton>
          </>}
        </div>
        <div className="pdf-lt-header-tools">
          <div className="pdf-lt-zoom">
            <LiquidPillButton size="sm" variant="ghost" iconOnly aria-label="缩小缩略图" disabled={thumbSize <= minThumbSize}
              onClick={() => setThumbSize((size) => clampThumbSize(size - 40))}><Grid3X3 size={15} aria-hidden="true" /></LiquidPillButton>
            <LiquidSlider min={minThumbSize} max={maxThumbSize} step={10} value={thumbSize} onChange={setThumbSize} ariaLabel="缩略图缩放" />
            <LiquidPillButton size="sm" variant="ghost" iconOnly aria-label="放大缩略图" disabled={thumbSize >= maxThumbSize}
              onClick={() => setThumbSize((size) => clampThumbSize(size + 40))}><Grid2X2 size={17} aria-hidden="true" /></LiquidPillButton>
          </div>
          <LiquidPillButton size="sm" iconOnly aria-label="撤销" disabled={!canUndo} onClick={() => {
            scroll.current?.focus({ preventScroll: true });
            onUndo?.();
          }}><Undo2 size={15} aria-hidden="true" /></LiquidPillButton>
          <LiquidPillButton size="sm" iconOnly aria-label="重做" disabled={!canRedo} onClick={() => {
            scroll.current?.focus({ preventScroll: true });
            onRedo?.();
          }}><Redo2 size={15} aria-hidden="true" /></LiquidPillButton>
          <button ref={closeButton} type="button" className="pdf-grid-close lg-control" aria-label={`关闭${title}`} onClick={onClose}>
            <X size={17} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="pdf-thumbnail-controls">
        <LiquidSwitch checked={onlyAnnotated} onChange={setOnlyAnnotated} label="仅看有批注" />
        {!importingPages && onInsert && <div className="pdf-thumbnail-insert">
          <LiquidSelect size="sm" ariaLabel="新页面纸张" value={paper} onChange={setPaper} options={[
            { value: 'blank', label: '空白' }, { value: 'dot-ruled', label: '国誉点线横' }, { value: 'grid', label: '方格' },
          ]} />
          <LiquidPillButton size="sm" variant="subtle" onClick={() => onInsert(paper, undefined, insertTargetPage)}>
            <FilePlus2 size={14} strokeWidth={1.5} aria-hidden="true" /> 在第 {insertTargetPage} 页后插入
          </LiquidPillButton>
        </div>}
        {canvasImport && <LiquidPillButton size="sm" active={isImportMode} disabled={importing} onClick={() => setImportMode(!importMode)}>
          {importingPages ? '返回页面管理' : '把 PDF 页插入画布'}
        </LiquidPillButton>}
        {importingPages && <>
          <label className="pdf-thumbnail-range">原始 PDF 页码
            <input value={range} placeholder="1,3,5-9,12" disabled={importing} onChange={(event) => setRange(event.target.value)} />
          </label>
          <LiquidPillButton size="sm" disabled={importing || !entries.length}
            onClick={() => setChecked((previous) => new Set([...previous, ...entries.map(({ id }) => id)]))}>全选</LiquidPillButton>
          <LiquidPillButton size="sm" disabled={importing || (!range && !checked.size)} onClick={() => { setRange(''); setChecked(new Set()); }}>清空</LiquidPillButton>
          <LiquidPillButton size="sm" variant="prominent" disabled={importing || showingCanvas || !importSelection.length} onClick={() => {
            if (needsImportConfirm(importSelection.length)) setConfirmPages(importSelection);
            else void submitImport(importSelection);
          }}>{importing ? '正在导入…' : `导入选中页（${importSelection.length}）`}</LiquidPillButton>
          <div className="pdf-thumbnail-drag-hint">
            {importingPages.showCanvas && <LiquidPillButton size="sm" disabled={showingCanvas || importing} onClick={() => void showCanvas()}>并排打开画布</LiquidPillButton>}
            <span>拖动缩略图可在画布上放置单页。</span>
          </div>
          {importError && <p className="pdf-thumbnail-import-error" role="alert">{importError}</p>}
        </>}
        {!importingPages && onExport && <LiquidPillButton size="sm" disabled={!selection.length} onClick={() => onExport(selection.map(({ number }) => number))}>
          <FileDown size={14} strokeWidth={1.5} aria-hidden="true" /> 导出选中页{selection.length > 0 && `（${selection.length}）`}
        </LiquidPillButton>}
        {!importingPages && onDeletePages && <LiquidPillButton size="sm" variant="danger"
          disabled={!selection.length || pages.length - selection.length < 1} onClick={() => deletePages(selection.map(({ id }) => id))}>
          <Trash2 size={14} strokeWidth={1.5} aria-hidden="true" /> 删除选中{selection.length > 0 && `（${selection.length}）`}
        </LiquidPillButton>}
      </div>
    </LiquidSurface>
    <div className="pdf-thumbnail-scroll" ref={scroll} onScroll={readViewport} tabIndex={-1}>
      {entries.length === 0 && <p className="pdf-thumbnail-empty">没有批注页</p>}
      <div className="pdf-thumbnail-grid-height" style={{ height: Math.ceil(entries.length / viewport.columns) * rowHeight }}>
        <div className="pdf-thumbnail-grid" style={{
          top: Math.floor(viewport.start / viewport.columns) * rowHeight,
          gridTemplateColumns: `repeat(${viewport.columns}, minmax(0, 1fr))`,
          gridAutoRows: rowHeight,
        }}>
          {entries.slice(viewport.start, viewport.end).map((page) => {
            const image = images.get(page.id)?.image;
            const isCurrent = page.id === pages[currentPage - 1]?.id;
            const isSelected = (importingPages ? importSelectionSet : selected).has(page.id);
            const canDelete = !importingPages && pages.length > 1 && (onDeletePages || (page.paper && onDeleteVirtualPage));
            return <div key={page.id} className="pdf-thumbnail-cell" data-selected={isSelected || undefined}>
              <button type="button" className="pdf-thumbnail-jump lg-surface" aria-label={importingPages ? `切换第 ${page.number} 页的选择` : `跳到第 ${page.number} 页`}
                aria-current={isCurrent ? 'page' : undefined}
                draggable={importingPages && !importing ? true : undefined}
                onDragStart={importingPages && !importing ? (event) => importingPages.startDrag(event.dataTransfer, page.id) : undefined}
                onDragEnd={importingPages ? importingPages.endDrag : undefined}
                onClick={importingPages ? () => { if (!importing) toggleImportSelection(page.id); } : () => { onJump(page.number); onClose(); }}>
                <span className="lg-refract-backdrop" data-refract-bucket="card" aria-hidden="true" />
                <span className={`pdf-thumbnail-preview ${page.paper ? `pdf-thumbnail-paper-${page.paper}` : ''}`}>
                  {image && <img src={image} alt="" draggable={false} onLoad={({ currentTarget }) => {
                    const { naturalWidth, naturalHeight } = currentTarget;
                    if (!firstMeasured && naturalWidth && naturalHeight) setDiscoveredAspect((previous) => previous ?? pageAspect(naturalWidth, naturalHeight));
                  }} />}
                  {image === null && <AlertCircle size={16} strokeWidth={1.5} aria-label="无法渲染缩略图" />}
                </span>
                <span className="pdf-thumbnail-number">{page.number}{page.paper ? ' · 笔记页' : ''}{annotated.has(page.id) && <span className="pdf-thumbnail-annotated" title="有批注" aria-label="有批注" />}
                  {isCurrent && <span className="pdf-lt-current">当前</span>}
                </span>
              </button>
              {!importingPages && (onInsert || canDelete) && <div className="pdf-lt-quick-actions">
                {onInsert && <button type="button" className="pdf-thumbnail-insert-page lg-control"
                  aria-label={`在第 ${page.number} 页后插入笔记页`} title={`在第 ${page.number} 页后插入笔记页`}
                  onClick={() => onInsert(paper, undefined, page.number)}>
                  <Plus size={14} strokeWidth={1.7} aria-hidden="true" />
                </button>}
                {canDelete && <button type="button" className="pdf-thumbnail-delete lg-control" data-delete-page={page.id}
                  aria-label={page.paper ? `删除笔记页 ${page.number}` : `删除第 ${page.number} 页`}
                  onClick={() => {
                    if (onDeletePages) deletePages([page.id]);
                    else onDeleteVirtualPage?.(page.id);
                  }}>
                  <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />
                </button>}
              </div>}
              <label className="pdf-lt-check">
                <input className="pdf-thumbnail-select" type="checkbox" checked={isSelected}
                  disabled={Boolean(importingPages && importing)} aria-label={`选择第 ${page.number} 页`}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => importingPages ? toggleImportSelection(page.id)
                    : toggleSelection(page.id, (event.nativeEvent as MouseEvent).shiftKey)} />
                <span className="pdf-lt-check-circle" aria-hidden="true"><Check size={14} strokeWidth={2.5} /></span>
              </label>
            </div>;
          })}
        </div>
      </div>
    </div>
    {toast && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="pdf-virtual-toast" role="status">
      <span>{toast.message}</span>
      {toast.canUndo && canUndo && <button type="button" onClick={() => {
        scroll.current?.focus({ preventScroll: true });
        onUndo?.();
      }}>撤销</button>}
    </LiquidSurface>}
    {confirmPages && <Dialog title="确认导入 PDF 页" onClose={() => setConfirmPages(null)} className="ink-compact-dialog">
      <div className="pdf-thumbnail-confirm">
        <p>将 {confirmPages.length} 个 PDF 页框插入画布？</p>
        <div>
          <button type="button" className="ink-control" autoFocus onClick={() => setConfirmPages(null)}>取消</button>
          <button type="button" className="ink-control" onClick={() => void submitImport(confirmPages)}>确认导入</button>
        </div>
      </div>
    </Dialog>}
  </aside>;
}
