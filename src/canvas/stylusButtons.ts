import type { StylusSettings } from '../types/ink';

type ButtonEvent = Pick<PointerEvent, 'pointerType' | 'button' | 'buttons'>;
type SideButton = 1 | 2;
const secondButtonMask = 4 | 16 | 32;
const hoverTransferMs = 180;

export const defaultStylusButtonActions = {
  sideButton1: 'lasso',
  sideButton2: 'eraser',
} as const satisfies Pick<StylusSettings, 'sideButton1' | 'sideButton2'>;

function maskedButton(buttons: number): SideButton | 0 {
  if (buttons & 2) return 1;
  return buttons & secondButtonMask ? 2 : 0;
}

export function detectStylusButton(event: ButtonEvent): SideButton | 0 {
  if (event.pointerType !== 'pen') return 0;
  if (event.buttons & 2 || event.button === 2) return 1;
  return event.buttons & secondButtonMask || event.button === 5 || event.button === 1 ? 2 : 0;
}

export function shouldStartButtonLasso(
  event: Pick<PointerEvent, 'type' | 'pointerType' | 'buttons'>,
  sideButton1: StylusSettings['sideButton1'] = defaultStylusButtonActions.sideButton1,
): boolean {
  if (!(event.buttons & 2) || (event.type !== 'pointerdown' && event.type !== 'pointermove')) return false;
  return event.pointerType === 'mouse' || (event.pointerType === 'pen' && sideButton1 === 'lasso');
}

export function shouldFinishButtonLasso(event: Pick<PointerEvent, 'type' | 'buttons'>): boolean {
  return event.type === 'pointerup' || event.type === 'pointerleave' || event.type === 'pointercancel' ||
    (event.type === 'pointermove' && !(event.buttons & 2));
}

export interface HeldStylusButton {
  button: SideButton;
  eraserSignal: boolean;
  seenAt: number;
  withoutMask: boolean;
}

export function updateHeldStylusButton(event: ButtonEvent & Pick<PointerEvent, 'type'>,
  previous: HeldStylusButton | null, contact: boolean, startingContact: boolean, now: number): HeldStylusButton | null {
  if (event.pointerType !== 'pen') return null;
  const masked = maskedButton(event.buttons);
  const detected = detectStylusButton(event);
  const released = !masked && previous && detected === previous.button && event.type !== 'pointerdown';
  if (released) return null;
  const button = masked || (event.type !== 'pointerup' && detected);
  if (button) {
    return { button, eraserSignal: button === 2 && !!((event.buttons & 32) || event.button === 5),
      seenAt: now, withoutMask: !masked };
  }
  if (previous && contact && (startingContact ? now - previous.seenAt <= hoverTransferMs : previous.withoutMask)) {
    return { ...previous, withoutMask: true };
  }
  return null;
}

export function resolveStylusButtonAction(held: HeldStylusButton | null, settings: StylusSettings) {
  if (!held) return null;
  const action = held.button === 1 ? settings.sideButton1 :
    held.eraserSignal && settings.sideButton2 === 'none' ? settings.tailEraser : settings.sideButton2;
  return action === 'none' ? null : action;
}

export function isPenContact(event: ButtonEvent & Pick<PointerEvent, 'type' | 'pressure'>, active: boolean): boolean {
  if (event.type === 'pointerup' || event.type === 'pointercancel') return false;
  return !!(event.buttons & 1) || (event.type === 'pointerdown' && event.button === 0) ||
    (event.pressure > 0 && (event.pressure !== .5 || (active && !event.buttons) ||
      !!(event.buttons & 32) || event.button === 5));
}
