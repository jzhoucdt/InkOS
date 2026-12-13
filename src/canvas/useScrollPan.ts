import { useEffect, useRef } from 'react';
import type { PointerEvent, RefObject } from 'react';
import { useInkStore } from '../store/useInkStore';
import { isEditing } from './canvasInteraction';

interface ScrollPanStart {
  clientX: number;
  clientY: number;
  scrollLeft: number;
  scrollTop: number;
}

export function scrollPanPosition(start: ScrollPanStart, clientX: number, clientY: number) {
  return {
    left: Math.max(0, start.scrollLeft - (clientX - start.clientX)),
    top: Math.max(0, start.scrollTop - (clientY - start.clientY)),
  };
}

export function useScrollPan(pane: RefObject<HTMLDivElement | null>, isPanning: RefObject<boolean>, {
  documentId, onStart, onMove, onEnd,
}: { documentId: string; onStart(): void; onMove(): void; onEnd(): void }) {
  const tool = useInkStore((state) => state.activeTool);
  const previewing = useInkStore((state) => {
    const preview = state.timeMachinePreview;
    return Boolean(preview && (preview.workspaceId === documentId ||
      state.documents.some((doc) => doc.id === documentId && doc.parentWorkspaceId === preview.workspaceId)));
  });
  const spaceHeld = useRef(false);
  const drag = useRef<(ScrollPanStart & { pointerId: number }) | null>(null);
  const finishRef = useRef<(element: HTMLDivElement) => void>(() => undefined);

  function finish(element: HTMLDivElement) {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    isPanning.current = false;
    element.style.scrollBehavior = '';
    delete element.dataset.panning;
    try { element.releasePointerCapture?.(current.pointerId); } catch { /* Capture may already be lost. */ }
    onEnd();
  }
  finishRef.current = finish;

  useEffect(() => {
    const element = pane.current;
    if (!element) return;
    function syncCursor() {
      element!.toggleAttribute('data-pan-ready', spaceHeld.current || useInkStore.getState().activeTool === 'pan');
    }
    function keydown(event: KeyboardEvent) {
      if (event.code !== 'Space' || event.isComposing || isEditing(event.target) ||
        (event.target instanceof HTMLElement && event.target.closest('button, a')) ||
        document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      spaceHeld.current = true;
      syncCursor();
    }
    function releaseSpace() {
      spaceHeld.current = false;
      syncCursor();
    }
    function keyup(event: KeyboardEvent) {
      if (event.code === 'Space') releaseSpace();
    }
    function blur() {
      releaseSpace();
      finishRef.current(element!);
    }
    syncCursor();
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
      window.removeEventListener('blur', blur);
    };
  }, [pane, tool]);

  function down(event: PointerEvent<HTMLDivElement>) {
    if (previewing && event.target instanceof Element &&
      event.target.closest('button, a, input, textarea, select, [contenteditable], [role="textbox"], [role="separator"]')) return;
    if (drag.current || !((event.pointerType === 'mouse' && event.button === 1) ||
      ((spaceHeld.current || useInkStore.getState().activeTool === 'pan' ||
        (previewing && event.pointerType !== 'touch')) && event.button === 0))) return;
    event.preventDefault();
    event.stopPropagation();
    const element = event.currentTarget;
    const { scrollLeft, scrollTop } = element;
    drag.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, scrollLeft, scrollTop };
    onStart();
    isPanning.current = true;
    element.style.scrollBehavior = 'auto';
    element.dataset.panning = 'true';
    element.scrollTo?.({ left: scrollLeft, top: scrollTop, behavior: 'instant' });
    try { element.setPointerCapture?.(event.pointerId); } catch { /* Capture can fail if the pointer ended. */ }
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    const { left, top } = scrollPanPosition(current, event.clientX, event.clientY);
    event.currentTarget.scrollLeft = left;
    event.currentTarget.scrollTop = top;
    onMove();
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerId !== drag.current?.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    finish(event.currentTarget);
  }

  return {
    'data-preview-pan': previewing || undefined,
    onPointerDownCapture: down,
    onPointerMoveCapture: move,
    onPointerUpCapture: end,
    onPointerCancelCapture: end,
    onLostPointerCapture: end,
  };
}
