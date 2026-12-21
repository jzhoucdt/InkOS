import { ArrowUpRight, Check, Eye, EyeOff, FileText, GripHorizontal, Image as ImageIcon, Minus, Plus, Trash2 } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { renderMarkdown } from '../canvas/markdown';
import { notePaperSpacing, paperBlockPadding, paperLineStep, paperTextMargin } from '../canvas/notePaper';
import { isDarkPaper } from '../canvas/paperRenderer';
import { useInkStore } from '../store/useInkStore';
import { DOC_REF_TITLE_HEIGHT, docRefPreviewHeight } from '../store/docRefCards';
import type { CanvasImage, DocRefCard, InkSelection, MarkdownNote, PaperConfig, PdfClipCard } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { useEntityImageState } from '../sync/clipBlobStorage';
import './markdownNoteLayer.css';

interface Props {
  objects: InkSelection;
  interactive: boolean;
  notesInteractive?: boolean;
  readOnly?: boolean;
  locked?: boolean;
  opacity?: number;
  selectedIds?: ReadonlySet<string>;
  zoom?: number;
  paper?: PaperConfig;
  onNoteUpdate: (id: string, patch: Partial<MarkdownNote>) => void;
  onNoteDelete?: (id: string) => void;
  onClipUpdate: (id: string, patch: Partial<PdfClipCard>) => void;
  onImageUpdate?: (id: string, patch: Partial<CanvasImage>) => void;
  onClipSource?: (docId: string, page: number) => void;
  onDocRefUpdate?: (id: string, patch: Partial<DocRefCard>) => void;
  onDocRefOpen?: (card: DocRefCard) => void;
  editNoteId?: string | null;
  onEditNote?: (id: string) => void;
  onFinishNote?: () => void;
}

type Positioned = Pick<MarkdownNote, 'x' | 'y' | 'width' | 'height' | 'rotation' | 'skew'>;
type GesturePatch = Partial<Pick<Positioned, 'x' | 'y' | 'width' | 'height'>> & Pick<DocRefCard, 'previewHeight'>;
type GestureMode = 'move' | 'resize' | 'resize-x' | 'resize-preview';

const noteColors = [
  { label: '默认墨色', value: '' },
  { label: '鸢尾紫', value: '#5A4FD8' },
  { label: '朱砂红', value: '#C93B3B' },
  { label: '松柏绿', value: '#2F6F4E' },
  { label: '石板灰', value: '#64748B' },
] as const;

const lineHeightPresets: readonly (number | undefined)[] = [undefined, 1.3, 1.5, 1.8, 2.0];
const livePreviewSideGap = 12;

function snapYToPaper(y: number, spacing: number): number {
  return spacing > 0 ? Math.round(y / spacing) * spacing : y;
}

export function positionStyle(object: Positioned): CSSProperties {
  return {
    width: object.width,
    height: object.height,
    transform: `translate(${object.x}px, ${object.y}px) rotate(${object.rotation ?? 0}rad) skewX(${object.skew ?? 0}rad)`,
  };
}

function useObjectGesture(object: Positioned & Pick<DocRefCard, 'previewHeight'>, zoom: number, onCommit?: (patch: GesturePatch) => void) {
  const gesture = useRef<{ id: number; x: number; y: number; mode: GestureMode; patch?: GesturePatch } | null>(null);
  const [preview, setPreview] = useState<GesturePatch>();
  const enabled = !!onCommit;

  useLayoutEffect(() => {
    if (!enabled && gesture.current?.mode === 'resize-preview') {
      gesture.current = null;
      setPreview(undefined);
    }
  }, [enabled]);

  function start(event: PointerEvent, mode: GestureMode) {
    if (!onCommit || event.button !== 0 || gesture.current) return;
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, mode };
  }

  function move(event: PointerEvent) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    event.stopPropagation();
    const dx = (event.clientX - drag.x) / zoom;
    const dy = (event.clientY - drag.y) / zoom;
    if (drag.mode === 'move') {
      drag.patch = { x: object.x + dx, y: object.y + dy };
    } else {
      const cosine = Math.cos(object.rotation ?? 0);
      const sine = Math.sin(object.rotation ?? 0);
      const localY = -dx * sine + dy * cosine;
      const localX = dx * cosine + dy * sine;
      if (drag.mode === 'resize-preview') {
        const initialHeight = docRefPreviewHeight(object);
        const previewHeight = docRefPreviewHeight({
          height: object.height,
          previewHeight: initialHeight + localY,
        });
        drag.patch = previewHeight === initialHeight ? undefined : { previewHeight };
      } else if (drag.mode === 'resize-x') {
        drag.patch = { width: Math.max(120, object.width + localX) };
      } else {
        const unskewedX = localX - Math.tan(object.skew ?? 0) * localY;
        drag.patch = { width: Math.max(120, object.width + unskewedX), height: Math.max(36, object.height + localY) };
      }
    }
    setPreview(drag.patch);
  }

  function finish(event: PointerEvent, commit: boolean) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    event.stopPropagation();
    gesture.current = null;
    setPreview(undefined);
    if (commit && drag.patch) onCommit?.(drag.patch);
  }

  const handlers = {
    onPointerMove: move,
    onPointerUp: (event: PointerEvent) => finish(event, true),
    onPointerCancel: (event: PointerEvent) => finish(event, false),
    onLostPointerCapture: (event: PointerEvent) => finish(event, false),
  };
  return { style: positionStyle({ ...object, ...preview }), preview, start, handlers };
}

function stop(event: { stopPropagation(): void }) {
  event.stopPropagation();
}

const MarkdownContent = memo(function MarkdownContent({ content, paperSpacing, fontSize, width }: {
  content: string;
  paperSpacing: number;
  fontSize: number;
  width: number;
}) {
  const autoEvaluate = useInkStore((state) => state.workspaceSettings.mathAutoEval);
  const html = useMemo(() => renderMarkdown(content, autoEvaluate), [content, autoEvaluate]);
  const containerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const alignBlocks = () => {
      const children = Array.from(root.children).filter((child): child is HTMLElement | SVGElement =>
        child instanceof HTMLElement || child instanceof SVGElement);
      for (const { style, dataset } of children) {
        style.paddingTop = style.paddingBottom = style.marginBottom = style.minHeight = style.lineHeight = '';
        delete dataset.paperTall;
        delete dataset.paperWrappedHeading;
      }
      if (paperSpacing <= 0) return;

      const lineStep = paperLineStep(fontSize, paperSpacing);
      const tallContent = '.katex-display, svg, pre, table, img';
      // Computed border-box heights retain subpixels in canvas coordinates under zoom and rotation.
      const blocks = children.map((child) => {
        const style = getComputedStyle(child);
        return { child, height: parseFloat(style.height), lineHeight: parseFloat(style.lineHeight) };
      });
      for (const { child, height: naturalHeight, lineHeight } of blocks) {
        if (!(naturalHeight > 0)) continue;
        let height = naturalHeight;
        const isHeading = child.matches('h1, h2, h3, h4, h5, h6');
        if (isHeading) {
          if (naturalHeight <= paperSpacing && naturalHeight <= lineHeight + 3.5) {
            const { top, targetHeight } = paperBlockPadding(naturalHeight, paperSpacing, child.tagName === 'H1' ? 'h1' : 'heading');
            child.style.paddingTop = `${top}px`;
            child.style.minHeight = `${targetHeight}px`;
            continue;
          }
          child.dataset.paperWrappedHeading = 'true';
          height = parseFloat(getComputedStyle(child).height);
        }

        const tallInlineMath = child.querySelector('.katex') && (paperTextMargin(height, lineStep) !== 0 ||
          Array.from(child.querySelectorAll('.katex-strut')).some((strut) =>
            parseFloat(getComputedStyle(strut).height) > paperSpacing - 4));
        if (child.matches(tallContent) || child.querySelector(tallContent) || tallInlineMath) {
          if (tallInlineMath && child.matches('p, .ink-math-result') && height <= lineStep) {
            child.style.lineHeight = '1.15';
            height = parseFloat(getComputedStyle(child).height);
          }
          child.dataset.paperTall = 'true';
          const { top, bottom, targetHeight } = paperBlockPadding(height, paperSpacing, isHeading ? 'heading' : 'tall');
          child.style.paddingTop = `${top}px`;
          child.style.paddingBottom = `${bottom}px`;
          child.style.minHeight = `${targetHeight}px`;
        } else {
          const margin = paperTextMargin(height, paperSpacing);
          if (margin !== 0) child.style.marginBottom = `${margin}px`;
        }
      }
    };

    alignBlocks();
    if (paperSpacing <= 0) return;
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(alignBlocks) : undefined;
    observer?.observe(root);
    document.fonts?.addEventListener('loadingdone', alignBlocks);
    return () => {
      observer?.disconnect();
      document.fonts?.removeEventListener('loadingdone', alignBlocks);
    };
  }, [html, paperSpacing, fontSize, width]);

  return <div ref={containerRef} className="ink-markdown-content" dangerouslySetInnerHTML={{ __html: html }} />;
});

function MarkdownCard({ note, zoom, paper, paperTone, interactive, edit, readOnly, opacity, selected, onUpdate, onDelete, onEdit, onFinish }: {
  note: MarkdownNote;
  zoom: number;
  paper?: PaperConfig;
  paperTone?: 'light' | 'dark';
  interactive: boolean;
  edit: boolean;
  readOnly: boolean;
  opacity: number;
  selected?: boolean;
  onUpdate: (id: string, patch: Partial<MarkdownNote>) => void;
  onDelete?: (id: string) => void;
  onEdit?: (id: string) => void;
  onFinish?: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [dismissAutoEdit, setDismissAutoEdit] = useState(false);
  const [showLivePreview, setShowLivePreview] = useState(true);
  const [previewBelow, setPreviewBelow] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const livePreviewRef = useRef<HTMLElement>(null);
  const editing = interactive && (draft !== null || (edit && !dismissAutoEdit));
  const content = readOnly ? note.content : draft ?? note.content;
  const hasLivePreview = editing && showLivePreview && !!content.trim();
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const invZoom = 1 / safeZoom;
  const mathNote = note.layerId === 'ai-notes';
  const fontSize = note.fontSize ?? 15;
  const spacing = notePaperSpacing(paper);
  const customLineHeight = typeof note.lineHeight === 'number' ? note.lineHeight : undefined;
  const autoPaperLineHeight = customLineHeight === undefined && spacing > 0;
  const lineStep = paperLineStep(fontSize, spacing);
  const resolvedLineHeight = autoPaperLineHeight
    ? `${lineStep}px`
    : String(customLineHeight ?? 1.55);
  const placeholder = mathNote ? '2 + 3 * 4 =' : '输入文字、Markdown 或 $LaTeX$...';
  const gesture = useObjectGesture(note, safeZoom, interactive ? (patch) => {
    if (autoPaperLineHeight && patch.y !== undefined) {
      onUpdate(note.id, { ...patch, y: snapYToPaper(patch.y, spacing) });
    } else {
      onUpdate(note.id, patch);
    }
  } : undefined);

  useEffect(() => {
    if (!edit) setDismissAutoEdit(false);
  }, [edit]);
  useEffect(() => {
    if (readOnly) setDraft(null);
  }, [readOnly]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!editing || !el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(28, el.scrollHeight)}px`;
  }, [editing, content, fontSize, resolvedLineHeight, gesture.style.width]);

  const updatePreviewPlacement = useCallback(() => {
    const article = articleRef.current;
    const preview = livePreviewRef.current;
    if (!article || !preview) return;
    const canvas = article.closest('.ink-canvas');
    const reader = canvas?.closest('.pdf-viewport');
    const viewportRight = Math.min(window.innerWidth,
      canvas?.getBoundingClientRect().right ?? Infinity,
      reader ? reader.getBoundingClientRect().left + reader.clientWidth : Infinity);
    const sideRight = article.getBoundingClientRect().right + livePreviewSideGap + preview.getBoundingClientRect().width;
    setPreviewBelow(sideRight > viewportRight);
  }, []);

  // Canvas pan and zoom can move the editor even when the note itself has not changed.
  useLayoutEffect(updatePreviewPlacement);
  useEffect(() => {
    if (!hasLivePreview) return;
    window.addEventListener('resize', updatePreviewPlacement);
    window.addEventListener('scroll', updatePreviewPlacement, true);
    return () => {
      window.removeEventListener('resize', updatePreviewPlacement);
      window.removeEventListener('scroll', updatePreviewPlacement, true);
    };
  }, [hasLivePreview, updatePreviewPlacement]);

  function cycleLineHeight() {
    const currentIdx = lineHeightPresets.findIndex((preset) => preset === customLineHeight);
    const next = lineHeightPresets[(currentIdx + 1) % lineHeightPresets.length];
    onUpdate(note.id, {
      lineHeight: next,
      ...(next === undefined && spacing > 0 ? { y: snapYToPaper(note.y, spacing) } : {}),
    });
  }

  function syncMeasuredHeight() {
    const measured = articleRef.current?.scrollHeight;
    if (measured && Math.abs(measured - note.height) > 8) {
      onUpdate(note.id, { height: Math.max(32, measured) });
    }
  }

  function finish(commit: boolean) {
    if (readOnly) return;
    const finalContent = commit ? content : note.content;
    setDraft(null);
    if (edit) setDismissAutoEdit(true);
    if (edit) onFinish?.();
    if (!finalContent.trim()) {
      onDelete?.(note.id);
      return;
    }
    if (commit && content !== note.content) {
      const measured = textareaRef.current ? Math.max(32, textareaRef.current.scrollHeight + 8) : note.height;
      onUpdate(note.id, { content, height: measured });
    } else {
      syncMeasuredHeight();
    }
  }

  function begin() {
    if (!interactive || editing) return;
    setDraft(note.content);
    onEdit?.(note.id);
  }

  const textStyle = {
    fontSize: `${fontSize}px`,
    lineHeight: resolvedLineHeight,
    color: note.color || undefined,
    ...(autoPaperLineHeight ? { '--paper-spacing': `${spacing}px`, '--paper-line-step': `${lineStep}px` } : {}),
  } as CSSProperties;

  return <article
    ref={articleRef}
    className={`ink-object ink-note${editing ? ' is-editing' : ''}${autoPaperLineHeight ? ' is-paper-aligned' : ''}`}
    data-interactive={interactive}
    data-selected={selected || undefined}
    data-note-paper-tone={paperTone}
    style={{ ...gesture.style, height: 'auto', minHeight: 28, opacity, ...textStyle }}
    onPointerDown={interactive ? stop : undefined}
    onDoubleClick={interactive ? stop : undefined}
    onBlur={(event) => {
      if (editing && !event.currentTarget.contains(event.relatedTarget)) finish(true);
    }}
  >
    {editing && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" darkTone={paperTone === 'dark'}
      className="ink-note-toolbar" role="toolbar" aria-label="文字样式"
      style={{ transform: `scale(${invZoom})`, transformOrigin: 'bottom left', bottom: `calc(100% + ${6 * invZoom}px)` }}
      onPointerDown={(event) => event.stopPropagation()}>
      <button type="button" className="ink-note-drag" title="拖动位置" aria-label="拖动文字"
        onPointerDown={(event) => gesture.start(event, 'move')} {...gesture.handlers}>
        <GripHorizontal size={13} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <span className="ink-note-sep" aria-hidden="true" />
      <button type="button" title="缩小字号" aria-label="缩小字号"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onUpdate(note.id, { fontSize: Math.max(10, fontSize - 2) })}>
        <Minus size={12} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <span className="ink-note-size">{fontSize}</span>
      <button type="button" title="增大字号" aria-label="增大字号"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onUpdate(note.id, { fontSize: Math.min(36, fontSize + 2) })}>
        <Plus size={12} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <span className="ink-note-sep" aria-hidden="true" />
      <button type="button" className={`ink-note-leading${autoPaperLineHeight ? ' is-auto' : ''}`}
        title={autoPaperLineHeight ? '贴线（跟随纸面行距）· 点击切换自定义行距' : '切换行距'} aria-label="切换行距"
        onMouseDown={(e) => e.preventDefault()}
        onClick={cycleLineHeight}>
        {autoPaperLineHeight ? '贴线' : customLineHeight === undefined ? '自动' : `${customLineHeight.toFixed(1)}×`}
      </button>
      <span className="ink-note-sep" aria-hidden="true" />
      <span className="ink-note-colors" role="group" aria-label="文字颜色">
        {noteColors.map((swatch) => {
          const active = (note.color ?? '') === swatch.value;
          return <button key={swatch.label} type="button" className={`ink-note-swatch${active ? ' is-active' : ''}`}
            title={swatch.label} aria-label={swatch.label} aria-pressed={active}
            style={{ backgroundColor: swatch.value || 'var(--ink-note-default-ink)' }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onUpdate(note.id, { color: swatch.value || undefined })} />;
        })}
      </span>
      <span className="ink-note-sep" aria-hidden="true" />
      <button type="button" className={showLivePreview ? 'is-active' : ''}
        title={showLivePreview ? '隐藏侧边实时预览' : '显示侧边实时预览'}
        aria-label={showLivePreview ? '隐藏侧边实时预览' : '显示侧边实时预览'}
        aria-pressed={showLivePreview}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setShowLivePreview((prev) => !prev)}>
        {showLivePreview ? <Eye size={13} strokeWidth={1.5} aria-hidden="true" /> : <EyeOff size={13} strokeWidth={1.5} aria-hidden="true" />}
      </button>
      <button type="button" className="ink-note-done" title="完成编辑" aria-label="完成编辑"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => finish(true)}>
        <Check size={13} strokeWidth={1.5} aria-hidden="true" />
      </button>
      {onDelete && <button type="button" className="ink-note-delete" title="删除文字" aria-label="删除文字"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setDraft(null);
          if (edit) onFinish?.();
          onDelete(note.id);
        }}>
        <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
      </button>}
    </LiquidSurface>}
    {editing ? <>
      <textarea
        ref={textareaRef}
        autoFocus
        rows={1}
        aria-label={mathNote ? 'Math Notes 笔记' : 'Markdown 笔记'}
        placeholder={placeholder}
        value={content}
        style={textStyle}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape' || ((event.ctrlKey || event.metaKey) && event.key === 'Enter')) {
            event.preventDefault();
            event.stopPropagation();
            finish(true);
          }
        }}
      />
      <button type="button" className="ink-note-resize-x" title="拖动调节宽度" aria-label="调节文字宽度"
        onPointerDown={(event) => gesture.start(event, 'resize-x')} {...gesture.handlers} />
      {hasLivePreview && <LiquidSurface as="aside" tier="modal" bucket="lg-refract-card" darkTone={paperTone === 'dark'}
        ref={livePreviewRef}
        className={`ink-note-live-preview${previewBelow ? ' is-below' : ''}`}
        style={{
          transform: `scale(${invZoom})`, transformOrigin: 'top left',
          '--ink-note-preview-side-offset': `${livePreviewSideGap * invZoom}px`,
          '--ink-note-preview-below-offset': `${8 * invZoom}px`,
        } as CSSProperties}
        aria-label="实时公式与 Markdown 预览"
        onMouseDown={(e) => e.preventDefault()}>
        <MarkdownContent content={content} paperSpacing={0} fontSize={14} width={320} />
      </LiquidSurface>}
    </> : <div className="ink-note-preview ink-note-content"
      onPointerDown={(event) => {
        if (!interactive) return;
        if (event.altKey) gesture.start(event, 'move');
      }}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('a, input')) return;
        if (!window.getSelection()?.toString()) begin();
      }}>
      {content ? <MarkdownContent content={content} paperSpacing={autoPaperLineHeight ? spacing : 0} fontSize={fontSize} width={note.width} />
        : <span className="ink-note-placeholder">{placeholder}</span>}
    </div>}
  </article>;
}

function ClipCard({ clip, zoom, interactive, opacity, selected, onUpdate, onSource }: {
  clip: PdfClipCard;
  zoom: number;
  interactive: boolean;
  opacity: number;
  selected?: boolean;
  onUpdate: Props['onClipUpdate'];
  onSource: Props['onClipSource'];
}) {
  const gesture = useObjectGesture(clip, zoom, interactive ? (patch) => onUpdate(clip.id, patch) : undefined);
  const imageState = useEntityImageState(clip);
  const hasImageState = !(imageState.status === 'ready' && imageState.url);
  return <figure className={`ink-object ink-pdf-clip${hasImageState ? ' has-image-state' : ''}`} style={{ ...gesture.style, opacity }} data-interactive={interactive}
    data-selected={selected || undefined}
    onDoubleClick={interactive ? stop : undefined}>
    {imageState.status === 'ready' && imageState.url ? <img src={imageState.url} alt={`第 ${clip.sourcePage} 页摘录`} draggable={false}
      onPointerDown={(event) => gesture.start(event, 'move')} {...gesture.handlers} /> : <ImageLoadSurface kind="clip" status={imageState.status} retry={imageState.retry} />}
    <button type="button" className="ink-clip-page" title={`返回第 ${clip.sourcePage} 页`} disabled={!onSource}
      aria-label={`返回第 ${clip.sourcePage} 页`} onPointerDown={stop}
      onClick={() => onSource?.(clip.sourceDocId, clip.sourcePage)}>P.{clip.sourcePage}</button>
  </figure>;
}

function DocumentReferenceCard({ card, zoom, interactive, opacity, selected, onUpdate, onOpen }: {
  card: DocRefCard;
  zoom: number;
  interactive: boolean;
  opacity: number;
  selected?: boolean;
  onUpdate: Props['onDocRefUpdate'];
  onOpen: Props['onDocRefOpen'];
}) {
  const document = useInkStore((state) => state.documents.find((doc) => doc.id === card.docId && doc.trashedAt === null));
  const title = document?.title ?? card.titleSnapshot;
  const gesture = useObjectGesture(card, zoom, interactive && onUpdate ? (patch) => onUpdate(card.id, patch) : undefined);
  return <figure className="ink-object ink-material-l1 ink-doc-ref" style={{ ...gesture.style, opacity }} data-interactive={interactive}
    data-selected={selected || undefined} onDoubleClick={interactive ? stop : undefined}>
    <div className="ink-doc-ref-title" style={{ height: DOC_REF_TITLE_HEIGHT }}>
      {document && onOpen ? <button type="button" title={title} aria-label={`打开 ${title}`}
        onPointerDown={stop} onDoubleClick={stop} onClick={() => onOpen(card)}>
        <span>{title}</span><ArrowUpRight size={13} aria-hidden />
      </button> : <span title={title}>{title}</span>}
    </div>
    <div className="ink-doc-ref-preview" style={{ height: docRefPreviewHeight({ ...card, ...gesture.preview }) }}
      onPointerDown={(event) => gesture.start(event, 'move')} {...gesture.handlers}>
      {document?.coverDataUrl ? <img src={document.coverDataUrl} alt="" draggable={false}
        style={{ objectFit: card.previewMode === 'fit' ? 'contain' : 'cover' }} /> : <FileText size={24} aria-hidden />}
      {interactive && onUpdate && <button type="button" className="ink-doc-ref-preview-grip"
        title="拖动调节预览高度" aria-label="调节预览高度"
        onPointerDown={(event) => gesture.start(event, 'resize-preview')} {...gesture.handlers} />}
    </div>
  </figure>;
}

export function imageCropStyle(crop: CanvasImage['crop']): CSSProperties | undefined {
  if (!crop || crop.width <= 0 || crop.height <= 0) return undefined;
  return {
    width: `${100 / crop.width}%`,
    height: `${100 / crop.height}%`,
    left: `${-100 * crop.x / crop.width}%`,
    top: `${-100 * crop.y / crop.height}%`,
  };
}

function ImageCard({ image, zoom, interactive, opacity, selected, onUpdate }: {
  image: CanvasImage;
  zoom: number;
  interactive: boolean;
  opacity: number;
  selected?: boolean;
  onUpdate: Props['onImageUpdate'];
}) {
  const gesture = useObjectGesture(image, zoom, interactive && onUpdate ? (patch) => onUpdate(image.id, patch) : undefined);
  const imageState = useEntityImageState(image);
  const hasImageState = !(imageState.status === 'ready' && imageState.url);
  return <figure className={`ink-object ink-canvas-image${hasImageState ? ' has-image-state' : ''}`} style={{ ...gesture.style, opacity }} data-interactive={interactive && !!onUpdate}
    data-selected={selected || undefined}
    onPointerDown={(event) => gesture.start(event, 'move')} {...gesture.handlers}
    onDoubleClick={interactive ? stop : undefined}>
    {imageState.status === 'ready' && imageState.url ? <img src={imageState.url} alt="画布图片" draggable={false} style={imageCropStyle(image.crop)} /> :
      <ImageLoadSurface kind="image" status={imageState.status} retry={imageState.retry} />}
  </figure>;
}

function ImageLoadSurface({ kind, status, retry }: {
  kind: 'clip' | 'image';
  status: 'ready' | 'loading' | 'error';
  retry: () => void;
}) {
  if (status === 'error') {
    return <div className="ink-image-state is-error" role="status">
      <ImageIcon size={17} aria-hidden />
      <button type="button" className="ink-image-retry" onPointerDown={stop}
        onClick={(event) => { stop(event); retry(); }}>加载失败 · 点击重试</button>
    </div>;
  }
  return <div className="ink-image-state is-loading" role="status" aria-live="polite" aria-busy="true">
    <ImageIcon size={17} aria-hidden />
    <span>{kind === 'clip' ? '正在加载摘录…' : '正在加载图片…'}</span>
  </div>;
}

export function MarkdownNoteLayer({ objects, interactive, notesInteractive = interactive, locked = false, readOnly = false, opacity = 1, selectedIds, zoom = 1, paper, onNoteUpdate,
  onNoteDelete, onClipUpdate, onImageUpdate, onClipSource, onDocRefUpdate, onDocRefOpen, editNoteId, onEditNote, onFinishNote }: Props) {
  const editable = !readOnly && !locked;
  const paperTone = paper ? (isDarkPaper(paper) ? 'dark' : 'light') : undefined;
  return <div className="ink-object-layer">
    {objects.images.map((image) => <ImageCard key={image.id} image={image} zoom={zoom} interactive={editable && interactive}
      selected={selectedIds?.has(image.id)} opacity={opacity} onUpdate={onImageUpdate} />)}
    {objects.clips.map((clip) => <ClipCard key={clip.id} clip={clip} zoom={zoom} interactive={editable && interactive}
      selected={selectedIds?.has(clip.id)} opacity={opacity}
      onUpdate={onClipUpdate} onSource={onClipSource} />)}
    {objects.docRefs?.map((card) => <DocumentReferenceCard key={card.id} card={card} zoom={zoom} interactive={editable && interactive}
      selected={selectedIds?.has(card.id)} opacity={opacity} onUpdate={onDocRefUpdate} onOpen={onDocRefOpen} />)}
    {objects.notes.map((note) => <MarkdownCard key={note.id} note={note} zoom={zoom} paper={paper} paperTone={paperTone}
      interactive={editable && (notesInteractive || editNoteId === note.id)} edit={editable && editNoteId === note.id} readOnly={readOnly}
      selected={selectedIds?.has(note.id)} opacity={opacity}
      onUpdate={onNoteUpdate} onDelete={onNoteDelete} onEdit={onEditNote} onFinish={onFinishNote} />)}
  </div>;
}
