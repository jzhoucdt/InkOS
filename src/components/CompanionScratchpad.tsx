import { FilePlus2, GripVertical, Link2, PanelRightClose, Pin } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { InkCanvas } from '../canvas/InkCanvas';
import { useCanvasInteraction } from '../canvas/canvasInteraction';
import { defaultReadingState } from '../store/libraryState';
import { useCollabStore } from '../store/collabStore';
import { resolveScratchpadPaper, useInkStore } from '../store/useInkStore';
import type { CanvasTargetId, PaperConfig, PaperPattern, ReadingState, ScratchpadCamera } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { PaperSettingsPopover } from './PaperSettingsPopover';
import { Popover } from './Popover';
import { scratchpadTargetId } from './scratchpadAnchors';
import { createScratchpadCameraMemory, type ScratchpadCameraMemory } from './scratchpadCamera';

export { scratchpadTargetId } from './scratchpadAnchors';

type ScratchpadCameras = Pick<ReadingState, 'pageScratchpadCameras'>;

export interface CompanionScratchpadProps extends ScratchpadCameras {
  readOnly?: boolean;
  docId: string;
  documentTitle?: string;
  pageId?: number;
  pinnedPageId?: number | null;
  pinnedPageNumber?: number | null;
  readingPageNumber?: number;
  onTogglePin?: () => void;
  documentKind?: 'pdf' | 'docx';
  workspaceRef: RefObject<HTMLDivElement | null>;
  onClipSource: (docId: string, page: number) => void;
  splitRatio?: number;
  cameraMemory?: ScratchpadCameraMemory;
  onSplitRatioChange?: (ratio: number) => void;
  onCameraChange?: (patch: ScratchpadCameras) => void;
  onClose?: () => void;
  /** Inserts a note page right after the current page (PDF only) with specified pattern and optional paperConfig. */
  onInsertPage?: (paper: PaperPattern, paperConfig?: PaperConfig) => void;
}

const defaultSplitRatio = defaultReadingState.scratchpadSplitRatio;
const minSplitRatio = 0.24;
const maxSplitRatio = 0.68;
const stackedSplitWidth = 680;
const clampSplitRatio = (ratio: number) => Math.min(maxSplitRatio, Math.max(minSplitRatio, ratio));
const scratchpadAction = 'lg-control inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium whitespace-nowrap text-[var(--ink-text-secondary)]! hover:bg-[var(--lg-control-hover)]! hover:text-[var(--ink-text-primary)]!';

const companionChromeStyles = `
  .companion-notes-header .scratchpad-page-pin.lg-control {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border: 0.5px solid var(--lg-outer-border);
    border-radius: 999px;
    background: var(--lg-control-bg);
    color: var(--ink-text-secondary);
  }
  .companion-notes-header .scratchpad-page-pin.lg-control.is-pinned {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .companion-notes-header button.scratchpad-page-pin.lg-control:hover {
    background: var(--lg-control-hover);
    color: var(--ink-text-primary);
  }
  .companion-notes-header button.scratchpad-page-pin.lg-control.is-pinned:hover {
    background: color-mix(in srgb, var(--accent-soft), var(--lg-control-hover));
    color: var(--accent);
  }
  .pdf-workspace:has(> .scratchpad[data-split-direction='stacked']) { flex-direction: column; }
  .pdf-workspace > .scratchpad { border-color: var(--lg-outer-border); }
  .scratchpad > .scratchpad-divider::before { content: none; }
  .scratchpad-divider .scratchpad-divider-pill {
    display: grid;
    width: 12px;
    height: 38px;
    flex: none;
    place-items: center;
    border-radius: 999px;
    opacity: 0;
    transform: scale(0.9);
    pointer-events: none;
    color: var(--ink-text-secondary);
  }
  .scratchpad-divider:is(:hover, :focus-visible, [data-dragging]) .scratchpad-divider-pill {
    opacity: 1;
    transform: scale(1);
  }
  .scratchpad-divider:focus-visible .scratchpad-divider-pill {
    outline: 1px solid var(--accent);
    outline-offset: 2px;
  }
  .scratchpad-divider .scratchpad-divider-tip { border-radius: 999px; }
  .scratchpad[data-split-direction='stacked'] {
    min-width: 0;
    min-height: 110px;
    border-inline-start: 0;
    border-block-start: 1px solid var(--lg-outer-border);
  }
  .scratchpad[data-split-direction='stacked'] > .scratchpad-divider {
    inset: -6px 0 auto;
    width: auto;
    height: 12px;
    cursor: row-resize;
  }
  .scratchpad[data-split-direction='stacked'] .scratchpad-divider-pill { width: 38px; height: 12px; }
  .scratchpad[data-split-direction='stacked'] .scratchpad-divider-pill svg { transform: rotate(90deg); }
  .scratchpad[data-split-direction='stacked'] .scratchpad-divider-tip {
    bottom: calc(100% + 8px);
    right: 50%;
    translate: 50% 0;
  }
`;

interface CompanionNotesHeaderProps {
  documentTitle?: string;
  pageNumber: number;
  followMode: 'follow' | 'pinned';
  onTogglePin?: () => void;
}

export const CompanionNotesHeader = memo(function CompanionNotesHeader({
  documentTitle, pageNumber, followMode, onTogglePin,
}: CompanionNotesHeaderProps) {
  const isPinned = followMode === 'pinned';
  const label = `${isPinned ? '固定' : '跟随'} P.${pageNumber}`;
  const pillClass = `scratchpad-page-pin lg-control font-mono-tabular ${isPinned ? 'is-pinned' : ''}`;
  const PinIcon = isPinned ? Pin : Link2;
  const pill = <>
    <PinIcon size={12} strokeWidth={1.5} aria-hidden="true" />
    <span hidden aria-hidden="true">{isPinned ? '📌' : '🔗'} </span>{label}
  </>;

  return <div className="companion-notes-header">
    <style href="inkos-companion-chrome" precedence="default">{companionChromeStyles}</style>
    {onTogglePin
      ? <button type="button" className={pillClass} aria-pressed={isPinned}
          title={isPinned ? '解除固定并跟随当前页' : '固定当前页'} onClick={onTogglePin}>{pill}</button>
      : <span className={pillClass}>{pill}</span>}
    {documentTitle && <span className="companion-notes-document min-w-0 truncate" title={documentTitle}>{documentTitle}</span>}
  </div>;
});

const insertTemplates: Array<{ pattern: PaperPattern; label: string; tone?: 'kokuyo' }> = [
  { pattern: 'dot-ruled', label: '国誉点线横线', tone: 'kokuyo' },
  { pattern: 'ruled', label: '国誉纯横线', tone: 'kokuyo' },
  { pattern: 'blank', label: '空白笔记页', tone: 'kokuyo' },
  { pattern: 'dot', label: '点阵纸', tone: 'kokuyo' },
  { pattern: 'grid', label: '方格纸', tone: 'kokuyo' },
  { pattern: 'engineering', label: '5×5 工程坐标纸', tone: 'kokuyo' },
];

export function CompanionScratchpad({ docId, documentTitle, pageId, pinnedPageId, pinnedPageNumber, readingPageNumber,
  onTogglePin, documentKind = 'pdf', workspaceRef, onClipSource, splitRatio,
  onSplitRatioChange, pageScratchpadCameras, onCameraChange, onClose, onInsertPage, cameraMemory, readOnly = false }: CompanionScratchpadProps) {
  const page = useInkStore((state) => state.pdfCurrentPage);
  const close = useInkStore((state) => state.setScratchpadOpen);
  const doc = useInkStore((state) => state.documents.find((item) => item.id === docId));
  const paper = useInkStore((state) => resolveScratchpadPaper(state, doc));
  const stablePage = pageId ?? page;
  const isPinned = pinnedPageId != null;
  const effectivePageId = isPinned ? pinnedPageId : stablePage;
  const readingPage = readingPageNumber ?? page;
  const targetId = scratchpadTargetId(docId, effectivePageId);
  const [localMemory] = useState(createScratchpadCameraMemory);
  const memory = cameraMemory ?? localMemory;
  const savedCamera = pageScratchpadCameras?.[effectivePageId];
  const initialCamera = useMemo(() => memory.cameraFor(pageScratchpadCameras?.[effectivePageId]),
    [effectivePageId, memory, pageScratchpadCameras]);
  const viewedTarget = useRef(targetId);
  useLayoutEffect(() => {
    viewedTarget.current = targetId;
    if (savedCamera) memory.view(savedCamera);
  }, [memory, savedCamera, targetId]);
  const saveCamera = useCallback((camera: ScratchpadCamera) => {
    if (viewedTarget.current === targetId) memory.view(camera);
    onCameraChange?.({ pageScratchpadCameras: { [effectivePageId]: camera } });
  }, [effectivePageId, memory, onCameraChange, targetId]);
  const linked = useInkStore((state) => (state.clipsByTarget[targetId] ?? []).length);
  const { activeTarget, setActiveTarget, searchFocus } = useCanvasInteraction();
  const [localRatio, setLocalRatio] = useState(defaultSplitRatio);
  const ratio = clampSplitRatio(splitRatio ?? localRatio);
  const [dragging, setDragging] = useState(false);
  const [stacked, setStacked] = useState(false);
  const drag = useRef<number | null>(null);
  const lastTarget = useRef(targetId);
  const focused = searchFocus?.targetId === targetId;
  const dividerTip = `拖动调节${stacked ? '高度' : '宽度'} · 双击重置`;

  useEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    const measure = () => {
      const { width } = workspace.getBoundingClientRect();
      if (width > 0) setStacked(width <= stackedSplitWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, [workspaceRef]);

  function setRatio(value: number) {
    const next = clampSplitRatio(value);
    setLocalRatio(next);
    onSplitRatioChange?.(next);
  }

  useEffect(() => {
    if (activeTarget === lastTarget.current) setActiveTarget(targetId);
    lastTarget.current = targetId;
  }, [activeTarget, setActiveTarget, targetId]);

  // A search hit or a PDF anchor that targets this scratchpad makes it the active canvas, so the pen writes here next.
  useEffect(() => {
    if (focused) setActiveTarget(targetId);
  }, [focused, searchFocus?.nonce, setActiveTarget, targetId]);

  function resize(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerId !== drag.current) return;
    const bounds = workspaceRef.current?.getBoundingClientRect();
    if (!bounds) return;
    const next = bounds.width <= stackedSplitWidth
      ? (bounds.bottom - event.clientY) / bounds.height
      : (bounds.right - event.clientX) / bounds.width;
    setRatio(next);
  }

  function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    const change = { ArrowLeft: 0.04, ArrowUp: 0.04, ArrowRight: -0.04, ArrowDown: -0.04 }[event.key];
    if (!change) return;
    event.preventDefault();
    setRatio(ratio + change);
  }

  return <aside className="scratchpad relative flex min-h-0 min-w-[236px] shrink-0 grow-0 flex-col bg-[var(--ink-surface)]" aria-label="随页笔记"
    data-split-direction={stacked ? 'stacked' : undefined}
    style={{ flexBasis: `${ratio * 100}%` }}>
    <div className={`scratchpad-divider group absolute z-20 flex select-none items-center justify-center ${dragging ? 'is-dragging' : ''}`}
      data-dragging={dragging || undefined}
      role="separator" tabIndex={0} aria-label="调整草稿纸大小" aria-orientation={stacked ? 'horizontal' : 'vertical'}
      title={dividerTip}
      aria-valuemin={minSplitRatio * 100} aria-valuemax={maxSplitRatio * 100} aria-valuenow={Math.round(ratio * 100)} onKeyDown={resizeWithKeyboard}
      onDoubleClick={() => setRatio(defaultSplitRatio)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        drag.current = event.pointerId;
        setDragging(true);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={resize}
      onPointerUp={() => { drag.current = null; setDragging(false); }}
      onLostPointerCapture={() => { drag.current = null; setDragging(false); }}>
      <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="scratchpad-divider-pill" aria-hidden="true">
        <GripVertical size={11} strokeWidth={1.5} />
      </LiquidSurface>
      <span className="scratchpad-divider-tip" role="tooltip" aria-hidden="true">{dividerTip}</span>
    </div>
    <div className="scratchpad-header relative z-10 flex shrink-0 flex-col gap-0.5 pb-1.5 pt-1">
      <CompanionNotesHeader documentTitle={doc?.title ?? documentTitle} pageNumber={isPinned ? pinnedPageNumber ?? readingPage : readingPage}
        followMode={isPinned ? 'pinned' : 'follow'} onTogglePin={onTogglePin} />
      <div className="flex min-w-0 items-center justify-end gap-1 px-2">
        {linked > 0 && <LiquidSurface tier="control" className="flex items-center gap-0.5 rounded-full px-1.5 py-px text-[10.5px] font-medium text-[var(--accent)]!" title={`${linked} 个 PDF 摘录锚点`}>
          <Link2 className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" /><span className="font-mono-tabular">{linked}</span>
        </LiquidSurface>}
        {!readOnly && onInsertPage && <Popover label="插页" trigger={<>
          <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
          <span>插页</span>
        </>} align="end" triggerClassName={scratchpadAction} closeOnSelect>
          <div className="grid w-52 gap-0.5 p-0.5">
            {insertTemplates.map(({ pattern, label, tone }) => <button key={pattern} type="button" onClick={() => {
              const paperConfig: PaperConfig = { pattern, tone: tone ?? 'kokuyo', spacing: 28, opacity: 0.85 };
              onInsertPage(pattern, paperConfig);
            }} data-menu-item className="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] text-[var(--ink-text-primary)] hover:bg-[var(--ink-subtle)]">
              {label}
            </button>)}
          </div>
        </Popover>}
        {!readOnly && doc && <PaperSettingsPopover target="scratchpad" document={doc} align="end" showLabel={true} />}
        <button type="button" title="收起草稿纸" aria-label="关闭草稿纸" onClick={() => {
          setActiveTarget(`${documentKind}-page:${docId}:${stablePage}`);
          close(false);
          onClose?.();
        }} className={`scratchpad-close ${scratchpadAction}`}>
          <PanelRightClose className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" /><span className="hidden xl:inline">收起</span>
        </button>
      </div>
    </div>
    <div className="scratchpad-canvas relative min-h-0 min-w-0 flex-1 overflow-hidden" data-focused={focused || undefined}>
      <ScratchpadCanvas key={targetId} targetId={targetId}
        collabFocused={activeTarget === targetId} paper={paper} initialCamera={initialCamera} savedCamera={savedCamera}
        onCameraChange={saveCamera} onClipSource={onClipSource} readOnly={readOnly} />
    </div>
  </aside>;
}

function ScratchpadCanvas({ targetId, collabFocused, paper, initialCamera, savedCamera, onCameraChange, onClipSource, readOnly }: {
  targetId: CanvasTargetId;
  collabFocused: boolean;
  paper: PaperConfig;
  initialCamera: ScratchpadCamera;
  savedCamera?: ScratchpadCamera;
  onCameraChange: (camera: ScratchpadCamera) => void;
  onClipSource: CompanionScratchpadProps['onClipSource'];
  readOnly: boolean;
}) {
  const lastSaved = useRef(savedCamera);
  useLayoutEffect(() => { if (savedCamera) lastSaved.current = savedCamera; }, [savedCamera]);
  const saveCamera = useCallback((next: ScratchpadCamera) => {
    const room = useCollabStore.getState();
    if (room.followingClientId && !room.followPaused) return;
    const previous = lastSaved.current;
    if (previous?.x === next.x && previous.y === next.y && previous.zoom === next.zoom) return;
    lastSaved.current = next;
    onCameraChange(next);
  }, [onCameraChange]);

  return <InkCanvas targetId={targetId} collabFocused={collabFocused} paper={paper} initialOrigin={initialCamera} zoom={initialCamera.zoom}
    onCameraChange={saveCamera} onUserInteract={saveCamera} onClipSource={onClipSource} readOnly={readOnly} />;
}

/** Edge tab shown when the scratchpad is collapsed. */
export function ScratchpadExpandTab({ onOpen }: { onOpen(): void }) {
  return <button type="button" onClick={onOpen} aria-label="展开伴生笔记区" title="展开伴生笔记区"
    className="lg-control absolute! right-1 z-30 flex items-center rounded-full px-2 py-2.5 text-[12px] font-medium whitespace-nowrap text-[var(--ink-text-secondary)]! hover:bg-[var(--lg-control-hover)]! hover:text-[var(--ink-text-primary)]!"
    style={{ top: 'min(20%, calc(50% - 76px))', writingMode: 'vertical-rl' }}>
    笔记区
  </button>;
}
