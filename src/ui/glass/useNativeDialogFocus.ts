import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ');

export function findFirstFocusable(container: HTMLElement): HTMLElement | null {
  const autofocusTarget = container.querySelector<HTMLElement>('[autofocus]');
  if (autofocusTarget && isFocusableElement(autofocusTarget, container)) {
    return autofocusTarget;
  }
  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  for (const element of candidates) {
    if (isFocusableElement(element, container)) {
      return element;
    }
  }
  return null;
}

function isFocusableElement(element: HTMLElement, root: HTMLElement): boolean {
  if ('disabled' in element && (element as HTMLButtonElement).disabled) return false;
  if (element.tabIndex < 0) return false;
  let current: HTMLElement | null = element;
  while (current && current !== root) {
    if (current.hidden || current.getAttribute('aria-hidden') === 'true' || current.hasAttribute('inert')) {
      return false;
    }
    current = current.parentElement;
  }
  return true;
}

export function restoreFocusElement(element: HTMLElement | null): void {
  if (element && element.isConnected && element !== document.body) {
    element.focus({ preventScroll: true });
  }
}

export interface UseNativeDialogFocusOptions {
  /** Whether the dialog is open (defaults to true for conditionally mounted dialogs). */
  open?: boolean;
  /** Optional callback for Escape fallback when native showModal is unavailable (e.g. jsdom). */
  onFallbackEscape?: () => void;
}

/**
 * Manages the native `<dialog>` modal lifecycle:
 * - Captures the triggering element before opening
 * - Opens via `showModal()` (with an `open` attribute fallback in non-browser test DOMs)
 * - Ensures initial focus enters the dialog
 * - Closes the dialog and restores focus to the triggering element on close/unmount
 */
export function useNativeDialogFocus(
  dialogRef: RefObject<HTMLDialogElement | null>,
  options: UseNativeDialogFocusOptions = {},
): void {
  const { open = true, onFallbackEscape } = options;
  const fallbackEscapeRef = useRef(onFallbackEscape);
  fallbackEscapeRef.current = onFallbackEscape;

  useEffect(() => {
    if (!open) return;
    const element = dialogRef.current;
    if (!element) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const hasNativeShowModal = typeof element.showModal === 'function';

    if (!element.open) {
      if (hasNativeShowModal) {
        element.showModal();
      } else {
        element.setAttribute('open', '');
      }
    }

    if (!element.contains(document.activeElement)) {
      const target = findFirstFocusable(element) ?? element;
      target.focus({ preventScroll: true });
    }

    let removeFallbackEscape: (() => void) | undefined;
    if (!hasNativeShowModal) {
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.isComposing) return;
        if (!fallbackEscapeRef.current) return;
        event.preventDefault();
        fallbackEscapeRef.current();
      };
      window.addEventListener('keydown', handleKeyDown);
      removeFallbackEscape = () => window.removeEventListener('keydown', handleKeyDown);
    }

    return () => {
      removeFallbackEscape?.();
      if (element.open) {
        if (typeof element.close === 'function') {
          element.close();
        } else {
          element.removeAttribute('open');
        }
      }
      restoreFocusElement(previousFocus);
    };
  }, [dialogRef, open]);
}
