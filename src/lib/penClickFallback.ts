import { isNativeSelectionDragActive } from '../canvas/selectionNativeDrag';

const INTERACTIVE_SELECTOR = 'button, [role=button], a[href], summary, label, input[type=checkbox], input[type=radio], select, [data-pen-clickable]';
const CLICK_DELAY_MS = 40;
const NATIVE_CLICK_WINDOW_MS = 120;
const MAX_PRESS_MS = 800;
const MOVE_THRESHOLD_PX = 10;

interface PenPress {
  pointerId: number;
  target: HTMLElement;
  startX: number;
  startY: number;
  downTime: number;
  movedTooFar: boolean;
  nativeClickSeen: boolean;
}

interface PendingClick {
  press: PenPress;
  upTime: number;
  timer: number;
}

interface PenClickFallbackOptions {
  isNativeClick?: (event: MouseEvent) => boolean;
}

const installations = new WeakMap<Window, () => void>();

function isDisabledTarget(target: HTMLElement): boolean {
  return (target as HTMLButtonElement | HTMLInputElement | HTMLSelectElement).disabled === true
    || target.hasAttribute('disabled')
    || target.getAttribute('aria-disabled') === 'true'
    || target.closest('[aria-disabled=true], fieldset:disabled') !== null;
}

function movedTooFar(event: PointerEvent, press: PenPress): boolean {
  return Math.hypot(event.clientX - press.startX, event.clientY - press.startY) >= MOVE_THRESHOLD_PX;
}

function isRelatedTarget(tracked: HTMLElement, clickTarget: Node): boolean {
  return tracked.contains(clickTarget) || clickTarget.contains(tracked);
}

export function installPenClickFallback(
  targetWindow: Window | undefined = typeof window === 'undefined' ? undefined : window,
  { isNativeClick = (event) => event.isTrusted === true }: PenClickFallbackOptions = {},
): () => void {
  if (!targetWindow) return () => {};
  const existing = installations.get(targetWindow);
  if (existing) return existing;

  const browser = targetWindow as Window & typeof globalThis;
  const { document, Element, HTMLElement, Node } = browser;
  let active: PenPress | undefined;
  let pending: PendingClick | undefined;
  let dispatchingFallbackClick = false;

  function cancelPendingClick() {
    if (!pending) return;
    browser.clearTimeout(pending.timer);
    pending = undefined;
  }

  function clearPress() {
    active = undefined;
    cancelPendingClick();
  }

  function onPointerDown(event: PointerEvent) {
    if (event.pointerType !== 'pen' || event.button !== 0) return;
    clearPress();

    if (!(event.target instanceof Element) || event.target.closest('canvas')) return;
    const target = event.target.closest(INTERACTIVE_SELECTOR);
    if (!(target instanceof HTMLElement) || target.closest('canvas') || isDisabledTarget(target)) return;

    active = {
      pointerId: event.pointerId,
      target,
      startX: event.clientX,
      startY: event.clientY,
      downTime: Date.now(),
      movedTooFar: false,
      nativeClickSeen: false,
    };
  }

  function onPointerMove(event: PointerEvent) {
    if (event.pointerType !== 'pen' || active?.pointerId !== event.pointerId) return;
    if (movedTooFar(event, active)) active.movedTooFar = true;
  }

  function onClick(event: MouseEvent) {
    if (dispatchingFallbackClick || (!active && !pending) || !isNativeClick(event) || !(event.target instanceof Node)) return;
    const now = Date.now();
    if (active && now - active.downTime <= NATIVE_CLICK_WINDOW_MS && isRelatedTarget(active.target, event.target)) {
      active.nativeClickSeen = true;
    }
    if (pending && now - pending.upTime <= NATIVE_CLICK_WINDOW_MS && isRelatedTarget(pending.press.target, event.target)) {
      cancelPendingClick();
    }
  }

  function onPointerUp(event: PointerEvent) {
    const press = active;
    if (event.pointerType !== 'pen' || press?.pointerId !== event.pointerId) return;
    active = undefined;

    const { target } = press;
    const upTime = Date.now();
    if (press.movedTooFar || movedTooFar(event, press) || upTime - press.downTime >= MAX_PRESS_MS
      || press.nativeClickSeen || event.defaultPrevented || isNativeSelectionDragActive()
      || !target.isConnected || isDisabledTarget(target)) return;

    // Pointer capture can leave event.target on the control after the pen has left it.
    const hit = document.elementFromPoint?.(event.clientX, event.clientY) ?? event.target;
    if (!(hit instanceof Node) || !target.contains(hit)) return;

    pending = {
      press,
      upTime,
      timer: browser.setTimeout(() => {
        if (pending?.press !== press) return;
        pending = undefined;
        if (event.defaultPrevented || isNativeSelectionDragActive() || !target.isConnected || isDisabledTarget(target)) return;

        dispatchingFallbackClick = true;
        try {
          target.click();
        } finally {
          dispatchingFallbackClick = false;
        }
      }, CLICK_DELAY_MS),
    };
  }

  function onPointerCancel(event: PointerEvent) {
    if (event.pointerType !== 'pen') return;
    if (active?.pointerId === event.pointerId || pending?.press.pointerId === event.pointerId) clearPress();
  }

  browser.addEventListener('pointerdown', onPointerDown, true);
  browser.addEventListener('pointermove', onPointerMove, true);
  browser.addEventListener('pointerup', onPointerUp, true);
  browser.addEventListener('pointercancel', onPointerCancel, true);
  browser.addEventListener('click', onClick, true);
  browser.addEventListener('blur', clearPress);

  function uninstall() {
    if (installations.get(browser) !== uninstall) return;
    installations.delete(browser);
    clearPress();
    browser.removeEventListener('pointerdown', onPointerDown, true);
    browser.removeEventListener('pointermove', onPointerMove, true);
    browser.removeEventListener('pointerup', onPointerUp, true);
    browser.removeEventListener('pointercancel', onPointerCancel, true);
    browser.removeEventListener('click', onClick, true);
    browser.removeEventListener('blur', clearPress);
  }

  installations.set(browser, uninstall);
  return uninstall;
}
