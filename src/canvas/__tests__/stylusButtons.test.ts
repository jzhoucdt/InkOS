import { describe, expect, it } from 'vitest';
import { useInkStore } from '../../store/useInkStore';
import {
  detectStylusButton,
  isPenContact,
  resolveStylusButtonAction,
  shouldFinishButtonLasso,
  shouldStartButtonLasso,
  updateHeldStylusButton,
} from '../stylusButtons';

function pen(button: number, buttons: number, type = 'pointermove', pressure = 0) {
  return { pointerType: 'pen', button, buttons, type, pressure };
}

describe('stylus buttons', () => {
  it.each([[2, 0, 1], [-1, 2, 1], [5, 0, 2], [-1, 32, 2], [-1, 4, 2], [-1, 16, 2], [1, 0, 2]])(
    'maps pen button %i and buttons %i to side button %i', (button, buttons, expected) => {
      expect(detectStylusButton(pen(button, buttons))).toBe(expected);
    },
  );

  it.each(['mouse', 'touch'])('ignores the same codes for %s', (pointerType) => {
    expect(detectStylusButton({ ...pen(2, 2 | 32), pointerType })).toBe(0);
  });

  it('carries a hover press into tip contact when Windows drops the barrel bit', () => {
    const hovering = updateHeldStylusButton(pen(-1, 2), null, false, false, 100);
    const down = pen(0, 1, 'pointerdown', .1);
    expect(isPenContact(down, false)).toBe(true);
    const drawing = updateHeldStylusButton(down, hovering, true, true, 150);
    expect(drawing?.button).toBe(1);
    expect(updateHeldStylusButton(pen(-1, 1), drawing, true, false, 165)?.button).toBe(1);
    expect(updateHeldStylusButton(pen(2, 1), drawing, true, false, 180)).toBeNull();
    expect(updateHeldStylusButton(down, hovering, true, true, 350)).toBeNull();
  });

  it('clears a reported mid-stroke barrel press as soon as the mask clears', () => {
    const held = updateHeldStylusButton(pen(1, 5, 'pointermove', .6), null, true, false, 100);
    expect(held?.button).toBe(2);
    expect(updateHeldStylusButton(pen(-1, 1), held, true, false, 130)).toBeNull();
  });

  it('keeps barrel-only hovering separate from tip contact', () => {
    expect(isPenContact(pen(2, 2, 'pointerdown', .5), false)).toBe(false);
    expect(isPenContact(pen(0, 2, 'pointermove', 0), true)).toBe(false);
    expect(isPenContact(pen(-1, 32, 'pointermove', .3), false)).toBe(true);
  });

  it.each([[2, 2, 'lasso'], [1, 4, 'eraser']] as const)(
    'resolves pen button %i with buttons %i to %s by default', (button, buttons, action) => {
      const settings = useInkStore.getState().stylusSettings;
      const held = updateHeldStylusButton(pen(button, buttons), null, false, false, 100);
      expect(resolveStylusButtonAction(held, settings)).toBe(action);
    },
  );

  it('uses the side button 2 action before falling back to the tail eraser', () => {
    const settings = useInkStore.getState().stylusSettings;
    const eraserSignal = updateHeldStylusButton(pen(5, 32), null, false, false, 100);
    const middle = updateHeldStylusButton(pen(1, 4), null, false, false, 100);
    expect(resolveStylusButtonAction(eraserSignal, { ...settings, sideButton2: 'pan' })).toBe('pan');
    expect(resolveStylusButtonAction(eraserSignal, { ...settings, sideButton2: 'none' })).toBe('eraser');
    expect(resolveStylusButtonAction(middle, { ...settings, sideButton2: 'none' })).toBeNull();
  });
});

describe('button lasso', () => {
  it('starts on a barrel-button hover move without tip contact', () => {
    const hovering = pen(-1, 2);
    expect(isPenContact(hovering, false)).toBe(false);
    expect(shouldStartButtonLasso(hovering, 'lasso')).toBe(true);
    expect(shouldStartButtonLasso(hovering)).toBe(true);
    expect(shouldStartButtonLasso(hovering, 'eraser')).toBe(false);
    expect(shouldStartButtonLasso(pen(2, 2, 'pointerdown', .5), 'lasso')).toBe(true);
    expect(shouldStartButtonLasso(pen(-1, 3), 'lasso')).toBe(true);
    expect(shouldStartButtonLasso(pen(2, 0), 'lasso')).toBe(false);
  });

  it('starts on a mouse right-button press or drag regardless of stylus settings', () => {
    expect(shouldStartButtonLasso({ pointerType: 'mouse', buttons: 2, type: 'pointerdown' }, 'none')).toBe(true);
    expect(shouldStartButtonLasso({ pointerType: 'mouse', buttons: 3, type: 'pointermove' }, 'eraser')).toBe(true);
    expect(shouldStartButtonLasso({ pointerType: 'mouse', buttons: 1, type: 'pointermove' })).toBe(false);
    expect(shouldStartButtonLasso({ pointerType: 'touch', buttons: 2, type: 'pointermove' })).toBe(false);
  });

  it('finishes on a move after the barrel or right-button mask clears', () => {
    expect(shouldFinishButtonLasso(pen(-1, 3))).toBe(false);
    expect(shouldFinishButtonLasso(pen(2, 1))).toBe(true);
    expect(shouldFinishButtonLasso(pen(-1, 0))).toBe(true);
  });

  it.each(['pointerup', 'pointerleave', 'pointercancel'])('finishes on %s even with the mask set', (type) => {
    expect(shouldFinishButtonLasso(pen(-1, 2, type))).toBe(true);
  });
});
