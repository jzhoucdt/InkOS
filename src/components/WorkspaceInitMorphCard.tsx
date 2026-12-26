import { FileUp, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { createStudyWorkspace, openTab } from '../store/library';
import { formatTransferBytes } from '../store/transferStore';
import { useInkStore } from '../store/useInkStore';
import type { PaperPattern } from '../types/ink';
import { computeFlipTransform, prefersReducedMotion, triggerWorkspaceExpandTransition } from './workspaceTransitionMotion';
import type { RectLike } from './workspaceTransitionMotion';
import { useNativeWebPaneOverlayFreeze } from '../web/nativePaneOverlayFreeze';
import { isNativeSelectionDragActive } from '../canvas/selectionNativeDrag';
import './workspaceInitMorphCard.css';

const defaultTitle = '未命名工作区';
const dismissTimeoutMs = 320;
const paperOptions = [
  { pattern: 'blank', label: '空白', path: '' },
  { pattern: 'ruled', label: '横线', path: 'M4 5h12 M4 8h12 M4 11h12' },
  { pattern: 'dot-ruled', label: '点横线', path: 'M4 5h12 M4 11h12 M4 8h.1 M8 8h.1 M12 8h.1 M16 8h.1' },
  { pattern: 'grid', label: '方格', path: 'M4 6h12 M4 10h12 M8 4v8 M12 4v8' },
  { pattern: 'dot', label: '点阵', path: 'M5 5h.1 M10 5h.1 M15 5h.1 M5 8h.1 M10 8h.1 M15 8h.1 M5 11h.1 M10 11h.1 M15 11h.1' },
  { pattern: 'cornell', label: '康奈尔', path: 'M7 4v6 M7 5h9 M7 8h9 M4 10h12' },
] satisfies { pattern: PaperPattern; label: string; path: string }[];

interface WorkspaceInitMorphCardProps {
  originRect?: RectLike | null;
  activeFolderId?: string | null;
  onClose: () => void;
  onAttachFiles?: (workspaceId: string, files: File[]) => Promise<void>;
  reportError: (error: unknown) => void;
}

function fileKey(file: File): string {
  return JSON.stringify([file.name, file.size, file.lastModified]);
}

function submitOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.currentTarget.form?.requestSubmit();
}

export function WorkspaceInitMorphCard({ originRect, activeFolderId = null, onClose, onAttachFiles, reportError }: WorkspaceInitMorphCardProps) {
  const headingId = useId();
  const boardPaper = useInkStore((state) => state.boardPaper);
  const [title, setTitle] = useState(defaultTitle);
  const [description, setDescription] = useState('');
  const [pattern, setPattern] = useState<PaperPattern>(() => paperOptions.some((option) => option.pattern === boardPaper.pattern)
    ? boardPaper.pattern : 'dot-ruled');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [submitError, setSubmitError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [phase, setPhase] = useState<'opening' | 'open' | 'closing'>(() => prefersReducedMotion() ? 'open' : 'opening');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLFormElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);

  useNativeWebPaneOverlayFreeze(true);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement;
    try {
      if (dialog.showModal) dialog.showModal();
      else dialog.open = true;
    } catch {
      dialog.open = true;
    }
    nameRef.current?.focus({ preventScroll: true });
    nameRef.current?.select();
    return () => {
      try {
        if (dialog.close) dialog.close();
        else dialog.open = false;
      } catch {
        dialog.open = false;
      }
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, []);

  const updateFlipOrigin = useCallback(() => {
    const layout = layoutRef.current;
    const card = cardRef.current;
    if (!layout || !card || !originRect) return;
    const flip = computeFlipTransform(originRect, layout.getBoundingClientRect());
    if (!flip) return;
    card.style.setProperty('--workspace-init-flip', flip.transform);
    const radius = Math.min(originRect.width, originRect.height) / 2;
    card.style.setProperty('--workspace-init-start-radius', `${radius / flip.scaleX}px / ${radius / flip.scaleY}px`);
  }, [originRect]);

  useLayoutEffect(() => {
    if (prefersReducedMotion()) return;
    updateFlipOrigin();
    // Commit the inverted layout before the transition to the centered card.
    cardRef.current?.getBoundingClientRect();
    const frame = requestAnimationFrame(() => setPhase((current) => current === 'opening' ? 'open' : current));
    return () => cancelAnimationFrame(frame);
  }, [updateFlipOrigin]);

  const dismiss = useCallback(() => {
    if (submittingRef.current || phase === 'closing') return;
    if (prefersReducedMotion()) onClose();
    else {
      updateFlipOrigin();
      setPhase('closing');
    }
  }, [onClose, phase, updateFlipOrigin]);

  useEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      dismiss();
    };
    document.addEventListener('keydown', onEscape);
    return () => document.removeEventListener('keydown', onEscape);
  }, [dismiss]);

  useEffect(() => {
    if (phase !== 'closing') return;
    const timer = window.setTimeout(onClose, dismissTimeoutMs);
    return () => window.clearTimeout(timer);
  }, [phase, onClose]);

  function addFiles(files: File[]) {
    if (submittingRef.current || phase === 'closing') return;
    setSelectedFiles((current) => {
      const unique = new Map(current.map((file) => [fileKey(file), file]));
      for (const file of files) {
        const key = fileKey(file);
        if (!unique.has(key)) unique.set(key, file);
      }
      return [...unique.values()];
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submittingRef.current || phase === 'closing') return;
    const rect = event.currentTarget.getBoundingClientRect();
    const resolvedTitle = title.trim() || defaultTitle;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(undefined);

    let workspace: Awaited<ReturnType<typeof createStudyWorkspace>>;
    try {
      workspace = await createStudyWorkspace(resolvedTitle, activeFolderId, {
        description, paperOverride: { ...boardPaper, pattern }, open: false,
      });
    } catch (error) {
      submittingRef.current = false;
      setSubmitting(false);
      setSubmitError(error instanceof Error ? error.message : String(error));
      return;
    }

    triggerWorkspaceExpandTransition({ rect, title: resolvedTitle, borderRadius: 22, sourceKind: 'init-card' });
    onClose();
    openTab(workspace.id);
    if (selectedFiles.length && onAttachFiles) void onAttachFiles(workspace.id, selectedFiles).catch(reportError);
  }

  const disabled = submitting || phase === 'closing';

  return <dialog ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={headingId} data-no-drag=""
    className="ink-workspace-init-dialog" data-phase={phase} onCancel={(event) => { event.preventDefault(); dismiss(); }}>
    <div className="ink-workspace-init-backdrop" data-no-drag="" aria-hidden="true" onClick={dismiss} />
    <div ref={layoutRef} className="ink-workspace-init-layout">
      <form ref={cardRef} className="ink-workspace-init-card" data-no-drag="" aria-busy={submitting} onSubmit={(event) => void submit(event)}
        onTransitionEnd={(event) => {
          if (phase === 'closing' && event.target === event.currentTarget && event.propertyName === 'opacity') onClose();
        }}>
        <h2 id={headingId}>新建工作区</h2>
        <fieldset className="ink-workspace-init-fields" disabled={disabled}>
          <label className="ink-workspace-init-field">
            名称
            <input ref={nameRef} type="text" value={title} onChange={(event) => setTitle(event.currentTarget.value)} onKeyDown={submitOnEnter} />
          </label>
          <label className="ink-workspace-init-field">
            简介
            <input type="text" value={description} placeholder="可选 · 一句话说明主题或目标" maxLength={160}
              onChange={(event) => setDescription(event.currentTarget.value)} onKeyDown={submitOnEnter} />
          </label>
          <fieldset className="ink-workspace-init-papers">
            <legend>初始画布</legend>
            {paperOptions.map((option) => <button key={option.pattern} type="button" aria-pressed={pattern === option.pattern}
              onClick={() => setPattern(option.pattern)}>
              <svg width="20" height="16" viewBox="0 0 20 16" fill="none" stroke="currentColor" aria-hidden="true">
                <rect x="1.5" y="1.5" width="17" height="13" rx="2.5" />
                <path d={option.path} strokeLinecap="round" />
              </svg>
              {option.label}
            </button>)}
          </fieldset>
          <div className="ink-workspace-init-field">
            <span>添加初始文件</span>
            <div className="ink-workspace-init-drop" data-dragging={draggingFiles} onDragOver={(event) => {
              if (isNativeSelectionDragActive()) return;
              if (!event.dataTransfer.types.includes('Files')) return;
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
              if (!disabled) setDraggingFiles(true);
            }} onDragLeave={(event) => {
              if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDraggingFiles(false);
            }} onDrop={(event) => {
              if (isNativeSelectionDragActive()) { event.preventDefault(); event.stopPropagation(); return; }
              event.preventDefault();
              event.stopPropagation();
              setDraggingFiles(false);
              addFiles(Array.from(event.dataTransfer.files));
            }}>
              <FileUp size={17} strokeWidth={1.65} aria-hidden="true" />
              <span>拖放文件，或</span>
              <button type="button" onClick={() => pickerRef.current?.click()}>选择文件</button>
              <input ref={pickerRef} type="file" aria-label="添加初始文件" multiple accept=".pdf,.pptx,.ppt,.docx,image/*,video/*" hidden
                onChange={(event) => {
                  addFiles(Array.from(event.currentTarget.files ?? []));
                  event.currentTarget.value = '';
                }} />
            </div>
            {selectedFiles.length > 0 && <ul className="ink-workspace-init-files">
              {selectedFiles.map((file) => <li key={fileKey(file)}>
                <span title={file.name}>{file.name}</span>
                <small>{formatTransferBytes(file.size)}</small>
                <button type="button" aria-label={`移除 ${file.name}`} onClick={() => {
                  setSelectedFiles((files) => files.filter((item) => fileKey(item) !== fileKey(file)));
                }}><X size={13} strokeWidth={1.8} aria-hidden="true" /></button>
              </li>)}
            </ul>}
          </div>
        </fieldset>
        {submitError && <p className="ink-workspace-init-error" role="alert">{submitError}</p>}
        <div className="ink-workspace-init-actions">
          <button type="button" onClick={dismiss} disabled={disabled}>取消</button>
          <button type="submit" disabled={disabled}>创建并进入</button>
        </div>
      </form>
    </div>
  </dialog>;
}
