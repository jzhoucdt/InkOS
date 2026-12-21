// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  classifyIntentZone, createPenWheelRouter, evaluateDialIntent, INTENT_ZONES, ROUTED_WHEEL_EVENT,
} from '../wheelRouter';

describe('10-zone dial intent', () => {
  it('classifies every registered zone using its intended selector', () => {
    const targets = [
      '<div class="ink-canvas" data-target-id="board:1"></div>',
      '<div data-wheel-zone="selection"></div>',
      '<div class="docx-viewport"></div>',
      '<div class="pdf-margin-handle"></div>',
      '<div class="dock-resizer"></div>',
      '<div data-wheel-slot="0"></div>',
      '<div data-hub-zone="size"></div>',
      '<div class="rpw-orb"></div>',
      '<div data-spatial-link-badge=""></div>',
      '<div data-layer-id="base"></div>',
    ];
    for (const [index, markup] of targets.entries()) {
      const wrapper = document.createElement('div');
      wrapper.innerHTML = markup;
      expect(classifyIntentZone(wrapper.firstElementChild)).toMatchObject({ id: `Z${index + 1}` });
    }
    expect(INTENT_ZONES).toHaveLength(10);
  });

  it('locks all wheel input during real pen contact and restores it on lift', () => {
    const target = document.createElement('div');
    target.className = 'ink-canvas';
    target.dataset.targetId = 'board:1';
    const router = createPenWheelRouter(() => target);
    target.addEventListener('wheel', router.route);
    router.observePointer({ type: 'pointermove', pointerType: 'pen', clientX: 20, clientY: 30, timeStamp: 1 });
    const hoverWheel = new WheelEvent('wheel', { cancelable: true });
    expect(target.dispatchEvent(hoverWheel)).toBe(true);
    router.observePointer({ type: 'pointerdown', pointerType: 'pen', clientX: 20, clientY: 30, timeStamp: 2 });
    const lockedWheel = new WheelEvent('wheel', { cancelable: true });
    expect(target.dispatchEvent(lockedWheel)).toBe(false);
    expect(lockedWheel.defaultPrevented).toBe(true);
    router.observePointer({ type: 'pointerup', pointerType: 'pen', clientX: 20, clientY: 30, timeStamp: 3 });
    const restoredWheel = new WheelEvent('wheel', { cancelable: true });
    expect(target.dispatchEvent(restoredWheel)).toBe(true);
  });

  it('locks wheel input while two touches are active', () => {
    const router = createPenWheelRouter(() => document.body);
    router.observePointer({ type: 'pointerdown', pointerType: 'touch', pointerId: 1, clientX: 1, clientY: 1, timeStamp: 1 });
    router.observePointer({ type: 'pointerdown', pointerType: 'touch', pointerId: 2, clientX: 2, clientY: 2, timeStamp: 2 });
    const locked = new WheelEvent('wheel', { cancelable: true });
    expect(router.route(locked)).toBe(true);
    expect(locked.defaultPrevented).toBe(true);
    router.observePointer({ type: 'pointerup', pointerType: 'touch', pointerId: 2, clientX: 2, clientY: 2, timeStamp: 3 });
    expect(router.route(new WheelEvent('wheel', { cancelable: true }))).toBe(false);
  });

  it('requires slow dwell for Z4 and Z5 and modifier plus dwell for an unselected Z2 stroke', () => {
    const margin = document.createElement('div');
    margin.className = 'pdf-margin-handle';
    const divider = document.createElement('div');
    divider.className = 'dock-resizer';
    const selection = document.createElement('div');
    selection.className = 'ink-selection-box';
    expect(evaluateDialIntent({ target: margin, velocityPxPerFrame: 2, dwellMs: 120 }).allowed).toBe(false);
    expect(evaluateDialIntent({ target: margin, velocityPxPerFrame: 1.9, dwellMs: 119 }).allowed).toBe(false);
    expect(evaluateDialIntent({ target: margin, velocityPxPerFrame: 1.9, dwellMs: 120 }).allowed).toBe(true);
    expect(evaluateDialIntent({ target: divider, velocityPxPerFrame: 1, dwellMs: 120 }).allowed).toBe(true);
    expect(evaluateDialIntent({ target: selection, dwellMs: 249, barrel1: true }).allowed).toBe(false);
    expect(evaluateDialIntent({ target: selection, dwellMs: 250, barrel1: false }).allowed).toBe(false);
    expect(evaluateDialIntent({ target: selection, dwellMs: 250, barrel1: true }).allowed).toBe(true);
  });

  it.each([
    { selector: '.pdf-margin-handle', zone: 'Z4' },
    { selector: '.dock-resizer', zone: 'Z5' },
  ])('rejects a fast sweep and accepts a stationary 120ms dwell in $zone', ({ selector, zone }) => {
    const root = document.createElement('div');
    const target = document.createElement('div');
    const origin = document.createElement('div');
    target.className = selector.slice(1);
    root.append(target, origin);
    expect(classifyIntentZone(target)?.id).toBe(zone);
    const router = createPenWheelRouter(() => target);
    root.addEventListener('wheel', router.route, { capture: true });
    const routed = vi.fn((event: Event) => event.preventDefault());
    target.addEventListener(ROUTED_WHEEL_EVENT, routed);
    const sendWheelAt = (source: Element, timeStamp: number) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
      Object.defineProperty(event, 'timeStamp', { value: timeStamp });
      return source.dispatchEvent(event);
    };

    router.observePointer({ type: 'pointermove', pointerType: 'pen', clientX: 0, clientY: 0, timeStamp: 1 });
    router.observePointer({ type: 'pointermove', pointerType: 'pen', clientX: 30, clientY: 0, timeStamp: 17 });
    expect(sendWheelAt(origin, 18)).toBe(true);
    expect(sendWheelAt(target, 18)).toBe(true);
    expect(routed).not.toHaveBeenCalled();

    for (const timeStamp of [33, 49, 65, 81]) {
      router.observePointer({ type: 'pointermove', pointerType: 'pen', clientX: 30, clientY: 0, timeStamp });
    }
    expect(sendWheelAt(origin, 136)).toBe(true);
    expect(routed).not.toHaveBeenCalled();
    expect(sendWheelAt(origin, 137)).toBe(false);
    expect(routed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      target, detail: expect.objectContaining({ clientX: 30, clientY: 0, deltaY: 40 }),
    }));
    expect(sendWheelAt(target, 138)).toBe(false);
    expect(routed).toHaveBeenCalledTimes(2);

    router.observePointer({ type: 'pointermove', pointerType: 'mouse', clientX: 32, clientY: 0, timeStamp: 139 });
    expect(sendWheelAt(target, 140)).toBe(true);
    expect(routed).toHaveBeenCalledTimes(2);
  });

  it.each([
    { selector: '.pdf-margin-handle', zone: 'Z4', endType: 'pointerup' as const },
    { selector: '.dock-resizer', zone: 'Z5', endType: 'pointerup' as const },
    { selector: '.pdf-margin-handle', zone: 'Z4', endType: 'pointercancel' as const },
  ])('skips hit testing across 240 active pen moves and preserves the 120ms $zone dwell guard after $endType', ({ selector, zone, endType }) => {
    const root = document.createElement('div');
    const target = document.createElement('div');
    const origin = document.createElement('div');
    target.className = selector.slice(1);
    root.append(target, origin);
    expect(classifyIntentZone(target)?.id).toBe(zone);
    const hitTest = vi.fn(() => target);
    const router = createPenWheelRouter(hitTest);
    root.addEventListener('wheel', router.route, { capture: true });
    const routed = vi.fn((event: Event) => event.preventDefault());
    target.addEventListener(ROUTED_WHEEL_EVENT, routed);
    const sendWheelAt = (source: Element, timeStamp: number) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
      Object.defineProperty(event, 'timeStamp', { value: timeStamp });
      return source.dispatchEvent(event);
    };

    router.observePointer({
      type: 'pointerdown', pointerType: 'pen', clientX: 30, clientY: 30, timeStamp: 1, pressure: 0.6, buttons: 1,
    });
    for (let i = 1; i <= 240; i++) {
      router.observePointer({
        type: 'pointermove', pointerType: 'pen', clientX: 30, clientY: 30, timeStamp: 1 + i * 4, pressure: 0.6, buttons: 1,
      });
    }
    expect(hitTest).not.toHaveBeenCalled();

    router.observePointer({
      type: endType, pointerType: 'pen', clientX: 30, clientY: 30, timeStamp: 965, pressure: 0, buttons: 0,
    });
    expect(router.getState()).toMatchObject({ penInContact: false, velocityPxPerFrame: 0, dwellMs: 0 });

    // Stroke duration (>960ms) must not leak into post-lift dwell checks.
    expect(sendWheelAt(origin, 966)).toBe(true);
    expect(routed).not.toHaveBeenCalled();
    expect(hitTest).toHaveBeenCalledTimes(1);

    // Hovering resumes hit-testing and requires a fresh 120ms stationary dwell.
    for (const timeStamp of [970, 986, 1002, 1018]) {
      router.observePointer({
        type: 'pointermove', pointerType: 'pen', clientX: 30, clientY: 30, timeStamp, pressure: 0, buttons: 0,
      });
    }
    expect(hitTest).toHaveBeenCalledTimes(5);
    expect(sendWheelAt(origin, 1089)).toBe(true);
    expect(routed).not.toHaveBeenCalled();
    expect(sendWheelAt(origin, 1090)).toBe(false);
    expect(routed).toHaveBeenCalledOnce();
  });
});
