// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { isNativeSelectionDragActive } from '../../canvas/selectionNativeDrag';
import { installPenClickFallback } from '../penClickFallback';

vi.mock('../../canvas/selectionNativeDrag', () => ({ isNativeSelectionDragActive: vi.fn() }));

function dispatchPointer(target: EventTarget, type: string, init: PointerEventInit = {}) {
  return target.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerType: 'pen',
    pointerId: 1,
    button: 0,
    isPrimary: false,
    ...init,
  }));
}

function clickWithPen(target: EventTarget, init?: PointerEventInit) {
  dispatchPointer(target, 'pointerdown', init);
  dispatchPointer(target, 'pointerup', init);
}

function append<T extends keyof HTMLElementTagNameMap>(tag: T, parent: HTMLElement = document.body) {
  const element = document.createElement(tag);
  parent.append(element);
  return element;
}

describe('installPenClickFallback', () => {
  const uninstallers: Array<() => void> = [];
  let button: HTMLButtonElement;
  let onClick: Mock<() => void>;
  let hitTestDescriptor: PropertyDescriptor | undefined;

  function install(options?: { isNativeClick?: (event: MouseEvent) => boolean }) {
    const uninstall = installPenClickFallback(window, options);
    uninstallers.push(uninstall);
    return uninstall;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(isNativeSelectionDragActive).mockReturnValue(false);
    hitTestDescriptor = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    button = append('button');
    onClick = vi.fn<() => void>();
    button.onclick = onClick;
  });

  afterEach(() => {
    for (const uninstall of uninstallers.splice(0)) uninstall();
    if (hitTestDescriptor) Object.defineProperty(document, 'elementFromPoint', hitTestDescriptor);
    else Reflect.deleteProperty(document, 'elementFromPoint');
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('clicks exactly once after 40 ms when WebView2 reports a non-primary pen', () => {
    install();
    clickWithPen(button, { isPrimary: false });

    vi.advanceTimersByTime(39);
    expect(onClick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onClick).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(200);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('cancels the fallback when the native click follows a normal pen release', () => {
    const nativeClick = new MouseEvent('click', { bubbles: true });
    // jsdom's non-configurable isTrusted flag requires identifying the simulated native event.
    install({ isNativeClick: (event) => event === nativeClick });
    dispatchPointer(button, 'pointerdown', { isPrimary: true });
    vi.advanceTimersByTime(200);
    dispatchPointer(button, 'pointerup', { isPrimary: true });
    append('span', button).dispatchEvent(nativeClick);

    expect(onClick).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(200);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('remembers a related native click received while the press is active', () => {
    const nativeClick = new MouseEvent('click', { bubbles: true });
    install({ isNativeClick: (event) => event === nativeClick });
    const container = append('div');
    container.append(button);
    const click = vi.spyOn(button, 'click');
    dispatchPointer(button, 'pointerdown');
    container.dispatchEvent(nativeClick);
    dispatchPointer(button, 'pointerup');

    vi.advanceTimersByTime(200);
    expect(click).not.toHaveBeenCalled();
  });

  it('keeps the fallback scheduled when a native click targets an unrelated element', () => {
    const nativeClick = new MouseEvent('click', { bubbles: true });
    install({ isNativeClick: (event) => event === nativeClick });
    clickWithPen(button);
    append('button').dispatchEvent(nativeClick);

    vi.advanceTimersByTime(40);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('ignores a script-dispatched click when using the default native-click predicate', () => {
    install();
    clickWithPen(button);
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onClick).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(40);
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it.each([10, 11])('ignores a pen release displaced by %d px', (clientX) => {
    install();
    dispatchPointer(button, 'pointerdown');
    dispatchPointer(button, 'pointerup', { clientX });

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('ignores a round-trip drag that crossed the movement threshold', () => {
    install();
    dispatchPointer(button, 'pointerdown');
    dispatchPointer(button, 'pointermove', { clientX: 6, clientY: 9 });
    dispatchPointer(button, 'pointermove');
    dispatchPointer(button, 'pointerup');

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it.each(['mouse', 'touch', ''])('ignores pointer type "%s"', (pointerType) => {
    install();
    clickWithPen(button, { pointerType });

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('ignores non-tip pen presses', () => {
    install();
    clickWithPen(button, { button: 2 });

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it.each([
    { attribute: 'disabled', value: '' },
    { attribute: 'aria-disabled', value: 'true' },
  ])('ignores a button with $attribute', ({ attribute, value }) => {
    install();
    const click = vi.spyOn(button, 'click');
    button.setAttribute(attribute, value);
    clickWithPen(button);

    vi.advanceTimersByTime(40);
    expect(click).not.toHaveBeenCalled();
  });

  it.each(['fieldset', 'div'] as const)('ignores buttons in a disabled %s', (tag) => {
    install();
    const click = vi.spyOn(button, 'click');
    const container = append(tag);
    container.setAttribute(tag === 'fieldset' ? 'disabled' : 'aria-disabled', 'true');
    container.append(button);
    clickWithPen(button);

    vi.advanceTimersByTime(40);
    expect(click).not.toHaveBeenCalled();
  });

  it('ignores canvas targets even if they resolve to an interactive ancestor', () => {
    install();
    const canvas = append('canvas', button);
    clickWithPen(canvas);
    clickWithPen(append('span', canvas));

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('clears a stale press when a new pen press starts in a canvas', () => {
    install();
    dispatchPointer(button, 'pointerdown');
    dispatchPointer(append('canvas'), 'pointerdown', { pointerId: 2 });
    dispatchPointer(button, 'pointerup');

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('ignores interactive descendants of a canvas', () => {
    install();
    append('canvas').append(button);
    clickWithPen(button);

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('uses the release hit test to reject a captured pointer over another element', () => {
    install();
    const outside = append('div');
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => outside });
    clickWithPen(button);

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('uses a non-null hit over a child even when the pointerup event targets another element', () => {
    install();
    const child = append('span', button);
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => child });
    dispatchPointer(child, 'pointerdown');
    dispatchPointer(document.body, 'pointerup');

    vi.advanceTimersByTime(40);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('uses the event target when the release hit test returns null', () => {
    install();
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => null });
    dispatchPointer(button, 'pointerdown');
    dispatchPointer(append('span', button), 'pointerup');

    vi.advanceTimersByTime(40);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('rejects a release outside the target when hit testing is unavailable', () => {
    install();
    dispatchPointer(button, 'pointerdown');
    dispatchPointer(document.body, 'pointerup');

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it.each([800, 900])('ignores a pen press lasting %d ms', (duration) => {
    install();
    dispatchPointer(button, 'pointerdown');
    vi.advanceTimersByTime(duration);
    dispatchPointer(button, 'pointerup');

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('honors pointerup preventDefault from a bubbling listener', () => {
    install();
    button.addEventListener('pointerup', (event) => event.preventDefault());
    clickWithPen(button);

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('ignores a release while native selection drag is active', () => {
    install();
    vi.mocked(isNativeSelectionDragActive).mockReturnValue(true);
    clickWithPen(button);
    vi.mocked(isNativeSelectionDragActive).mockReturnValue(false);

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('cancels a pending fallback when native selection drag begins before the timer', () => {
    install();
    clickWithPen(button);
    vi.mocked(isNativeSelectionDragActive).mockReturnValue(true);

    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'disconnected'])('skips the pending click if the target becomes %s', (state) => {
    install();
    const click = vi.spyOn(button, 'click');
    clickWithPen(button);
    if (state === 'disabled') button.setAttribute('aria-disabled', 'true');
    else button.remove();

    vi.advanceTimersByTime(40);
    expect(click).not.toHaveBeenCalled();
  });

  it.each(['pointercancel', 'blur'])('clears active and pending state on %s', (type) => {
    install();
    const cancel = () => {
      if (type === 'pointercancel') dispatchPointer(button, type);
      else window.dispatchEvent(new Event(type));
    };

    dispatchPointer(button, 'pointerdown');
    cancel();
    dispatchPointer(button, 'pointerup');
    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();

    clickWithPen(button);
    cancel();
    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('ignores cancel and release events from a different pointer', () => {
    install();
    dispatchPointer(button, 'pointerdown');
    dispatchPointer(button, 'pointercancel', { pointerId: 2 });
    dispatchPointer(button, 'pointerup', { pointerId: 2 });
    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();

    dispatchPointer(button, 'pointerup');
    vi.advanceTimersByTime(40);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('replaces a pending fallback when a new press begins', () => {
    install();
    clickWithPen(button);
    dispatchPointer(button, 'pointerdown', { pointerId: 2 });
    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();

    dispatchPointer(button, 'pointerup', { pointerId: 2 });
    vi.advanceTimersByTime(40);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('guards duplicate installation and removes listeners and timers on uninstall', () => {
    const uninstall = install();
    install();
    clickWithPen(button);
    vi.advanceTimersByTime(40);
    expect(onClick).toHaveBeenCalledOnce();
    onClick.mockClear();

    clickWithPen(button);
    uninstall();
    uninstall();
    vi.advanceTimersByTime(40);
    clickWithPen(button);
    vi.advanceTimersByTime(40);
    expect(onClick).not.toHaveBeenCalled();

    install();
    clickWithPen(button);
    vi.advanceTimersByTime(40);
    expect(onClick).toHaveBeenCalledOnce();
  });
});
