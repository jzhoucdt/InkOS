import { useEffect, useRef, type RefObject } from 'react';
import { findFirstFocusable, restoreFocusElement } from './useNativeDialogFocus';

export interface UsePopoverFocusOptions {
  /** Whether the popover is currently open (defaults to true for conditionally mounted popovers). */
  open?: boolean;
  /** Temporarily pause Escape handling (e.g. when a nested overlay such as an eyedropper is active). */
  escapeDisabled?: boolean;
  /** Called when Escape is pressed while the popover is open and Escape handling is enabled. */
  onEscape?: () => void;
  /** Optional CSS selector for the element that should receive initial focus. */
  initialFocusSelector?: string;
  /** Whether to restore focus to the previously focused element on close/unmount (defaults to true). */
  restoreFocus?: boolean;
}

/**
 * Manages non-modal popover focus lifecycle:
 * - Captures the triggering element and moves focus into the popover on open
 * - Dismisses on Escape (in capture phase, ignoring IME composition)
 * - Restores focus to the triggering element on close/unmount
 */
export function usePopoverFocus(
  containerRef: RefObject<HTMLElement | null>,
  options: UsePopoverFocusOptions = {},
): void {
  const {
    open = true,
    escapeDisabled = false,
    onEscape,
    initialFocusSelector,
    restoreFocus = true,
  } = options;

  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (!container.contains(document.activeElement)) {
      const preferred = initialFocusSelector
        ? container.querySelector<HTMLElement>(initialFocusSelector)
        : null;
      const target = preferred ?? findFirstFocusable(container) ?? container;
      target.focus({ preventScroll: true });
    }

    return () => {
      if (restoreFocus) {
        restoreFocusElement(previousFocus);
      }
    };
  }, [containerRef, open, initialFocusSelector, restoreFocus]);

  useEffect(() => {
    if (!open || escapeDisabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (!onEscapeRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      onEscapeRef.current();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, escapeDisabled]);
}
