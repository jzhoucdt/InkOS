// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasEyedropper } from '../CanvasEyedropper';
import { OpticalColorPopover } from '../OpticalColorPopover';
import { buildInkLensGradient, prismColorAtAngle } from '../colorWheelPalette';
import styles from '../opticalColorPopover.css?raw';

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const point = (clientX: number, pointerId = 3) => ({ clientX, clientY: 40, button: 0, pointerId, pointerType: 'touch' });

function mount() {
  const commit = vi.fn();
  const preview = vi.fn();
  const close = vi.fn();
  function Selection() {
    const [color, setColor] = useState('#2563eb');
    const [draft, setDraft] = useState<string | null>(null);
    return <OpticalColorPopover color={draft ?? color} recentColors={['#123', '#112233']} isEditingSelection
      anchorRect={new DOMRect(100, 100, 40, 40)} preferredSide="right" onClose={close}
      onPreviewColor={(value) => { preview(value); setDraft(value); }}
      onSelectColor={(value) => { commit(value); setColor(value); }} />;
  }
  const { unmount } = render(<Selection />);
  const rail = screen.getByRole('slider');
  vi.spyOn(rail, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 24, 160, 32));
  const capture = vi.fn();
  Object.assign(rail, { setPointerCapture: capture });
  const input = screen.getByRole<HTMLInputElement>('textbox');
  return { commit, preview, close, rail, capture, input, unmount };
}

describe('optical color popover', () => {
  it('places the panel beside the capsule and keeps the same eight lenses after choosing a shade', () => {
    const { commit } = mount();
    expect(screen.getByRole('dialog').style.left).toBe('152px');
    expect(screen.getByText('正在编辑选区')).toBeTruthy();
    const lenses = within(screen.getByRole('group', { name: '墨水色阶' }));
    const shades = () => lenses.getAllByRole('button').map((button) => button.dataset.hex);
    const ramp = buildInkLensGradient('#2563EB');
    expect(shades()).toEqual(ramp);
    fireEvent.click(lenses.getByRole('button', { name: ramp[5] }));
    expect(commit).toHaveBeenCalledWith(ramp[5]);
    expect(shades()).toEqual(ramp);
    expect(lenses.getByRole('button', { pressed: true }).dataset.hex).toBe(ramp[5]);
    const quick = within(screen.getByRole('group', { name: '快捷墨水' }));
    expect(quick.getAllByRole('button')).toHaveLength(3);
    fireEvent.click(quick.getByRole('button', { name: '快捷墨水 #112233' }));
    expect(shades()).toEqual(buildInkLensGradient('#112233'));
  });

  it('switches to curated inks and previews HSL edits through a transparent magnifying lens', () => {
    const { commit, preview, input } = mount();
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('棱镜');
    fireEvent.click(screen.getByRole('tab', { name: '精选' }));
    expect(within(screen.getByRole('tabpanel')).getAllByRole('button')).toHaveLength(24);
    fireEvent.click(screen.getByRole('button', { name: '批注红 #C94A38' }));
    expect(commit).toHaveBeenCalledExactlyOnceWith('#C94A38');
    fireEvent.click(screen.getByRole('tab', { name: 'HSL' }));
    expect(screen.getAllByRole('slider')).toHaveLength(3);
    const lightness = screen.getByRole('slider', { name: '亮度' });
    vi.spyOn(lightness, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 30));
    fireEvent.pointerDown(lightness, point(20));
    fireEvent.pointerMove(lightness, point(100));
    expect(input.value).toBe('#FFFFFF');
    expect(preview).toHaveBeenLastCalledWith('#FFFFFF');
    expect(commit).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(lightness, point(0));
    expect(preview).toHaveBeenLastCalledWith(null);
    expect(commit).toHaveBeenLastCalledWith('#000000');
    expect(commit).toHaveBeenCalledTimes(2);
    const thumb = lightness.querySelector<HTMLElement>('.ocp-loupe')!;
    expect(thumb.style.backgroundColor).toBe('');
    expect(styles).toMatch(/\.ocp-loupe\s*\{[^}]*background: transparent/);
    expect(styles).toContain('scale(2.8)');
  });

  it('previews without committing, ignores another pointer, then commits the clamped release once', () => {
    const { commit, preview, rail, capture, input } = mount();
    fireEvent.pointerDown(rail, point(10));
    expect(capture).toHaveBeenCalledWith(3);
    fireEvent.pointerMove(rail, point(90));
    expect(preview).toHaveBeenLastCalledWith(prismColorAtAngle(45));
    expect(input.value).toBe(prismColorAtAngle(45));
    fireEvent.pointerUp(rail, point(20, 4));
    expect(commit).not.toHaveBeenCalled();
    fireEvent.pointerUp(rail, point(500));
    fireEvent.lostPointerCapture(rail, point(500));
    expect(preview).toHaveBeenLastCalledWith(null);
    expect(commit).toHaveBeenCalledExactlyOnceWith(prismColorAtAngle(85));
  });

  it.each(['pointerCancel', 'lostPointerCapture'] as const)('rolls back on %s and clears drafts on unmount', (event) => {
    const { rail, input, preview, commit, unmount } = mount();
    fireEvent.pointerDown(rail, point(28));
    fireEvent[event](rail, point(28));
    fireEvent.pointerUp(rail, point(30));
    expect(input.value).toBe('#2563EB');
    expect(preview).toHaveBeenLastCalledWith(null);
    fireEvent.pointerDown(rail, point(42));
    unmount();
    expect(preview).toHaveBeenLastCalledWith(null);
    expect(commit).not.toHaveBeenCalled();
  });

  it('supports keyboard adjustment, normalizes HEX, and discards invalid input', () => {
    const { rail, input, commit } = mount();
    fireEvent.keyDown(rail, { key: 'Home' });
    fireEvent.keyDown(rail, { key: 'ArrowRight' });
    expect(commit).toHaveBeenLastCalledWith(prismColorAtAngle(6));
    input.focus();
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(commit).toHaveBeenLastCalledWith('#AABBCC');
    fireEvent.change(input, { target: { value: 'invalid' } });
    fireEvent.blur(input);
    expect(input.value).toBe('#AABBCC');
    expect(commit).toHaveBeenCalledTimes(3);
  });

  it('cancels the eyedropper before closing the panel with Escape', () => {
    const { close, commit } = mount();
    fireEvent.click(screen.getByRole('button', { name: '画布吸管取色' }));
    expect(screen.getByRole('application')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('application')).toBeNull();
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });

  it('moves focus into the popover on open, restores focus on unmount, and supports roving tabindex on mode tabs', () => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = '选择颜色';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    try {
      const { unmount } = mount();
      const dialog = screen.getByRole('dialog', { name: '调色板' });
      expect(dialog.contains(document.activeElement)).toBe(true);

      const prismTab = screen.getByRole('tab', { name: '棱镜' });
      const curatedTab = screen.getByRole('tab', { name: '精选' });
      const hslTab = screen.getByRole('tab', { name: 'HSL' });

      expect(prismTab.tabIndex).toBe(0);
      expect(curatedTab.tabIndex).toBe(-1);
      expect(hslTab.tabIndex).toBe(-1);

      prismTab.focus();
      fireEvent.keyDown(prismTab, { key: 'ArrowRight' });
      expect(document.activeElement).toBe(curatedTab);
      expect(curatedTab.getAttribute('aria-selected')).toBe('true');
      expect(curatedTab.tabIndex).toBe(0);
      expect(prismTab.tabIndex).toBe(-1);

      fireEvent.keyDown(curatedTab, { key: 'End' });
      expect(document.activeElement).toBe(hslTab);
      expect(hslTab.getAttribute('aria-selected')).toBe('true');

      fireEvent.keyDown(hslTab, { key: 'Home' });
      expect(document.activeElement).toBe(prismTab);
      expect(prismTab.getAttribute('aria-selected')).toBe('true');

      fireEvent.keyDown(prismTab, { key: 'ArrowLeft' });
      expect(document.activeElement).toBe(hslTab);
      expect(hslTab.getAttribute('aria-selected')).toBe('true');

      unmount();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });
});

describe('canvas loupe', () => {
  it.each(['mouse', 'pen'])('commits on %s press, with no duplicate on release', (pointerType) => {
    const pick = vi.fn();
    const cancel = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillRect: vi.fn(), getImageData: () => ({ data: [12, 34, 56, 255] }),
    } as unknown as CanvasRenderingContext2D);
    render(<div className="ink-workspace"><CanvasEyedropper active onPick={pick} onCancel={cancel} /></div>);
    const layer = screen.getByRole('application');
    fireEvent.pointerDown(layer, { ...point(20), pointerType });
    expect(pick).toHaveBeenCalledExactlyOnceWith('#0C2238');
    fireEvent.pointerUp(layer, { ...point(20), pointerType });
    expect(pick).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('restores readable pixels after a tainted layer, skips pen UI and samples the release point', () => {
    vi.useFakeTimers();
    const pick = vi.fn();
    const cancel = vi.fn();
    const { container } = render(<div className="ink-workspace">
      <canvas width={400} height={200} /><canvas width={400} height={200} /><canvas width={400} height={200} />
      <div data-ink-pen-ui="tools"><canvas /></div>
      <CanvasEyedropper active onPick={pick} onCancel={cancel} />
    </div>);
    const [paper, tainted, ink, tools] = container.querySelectorAll('canvas');
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 100));
    const drawImage = vi.fn();
    const putImageData = vi.fn();
    const context = {
      drawImage, putImageData, fillRect: vi.fn(),
      getImageData: () => {
        const [source, pixel] = drawImage.mock.lastCall ?? [];
        if (source === tainted) throw new DOMException('Tainted', 'SecurityError');
        return { data: [source === ink ? pixel : 0, 51, 68, 255] };
      },
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const layer = screen.getByRole('application');
    fireEvent.pointerDown(layer, point(10));
    fireEvent.pointerMove(layer, point(40));
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(drawImage).toHaveBeenCalledWith(paper, 69, 69, 22, 22, 0, 0, 11, 11);
    expect(putImageData).toHaveBeenCalled();
    expect(screen.getByText('#503344')).toBeTruthy();
    expect(pick).not.toHaveBeenCalled();
    fireEvent.pointerUp(layer, point(50));
    expect(drawImage.mock.calls.some(([source]) => source === tools)).toBe(false);
    expect(pick).toHaveBeenCalledExactlyOnceWith('#643344');
    expect(cancel).not.toHaveBeenCalled();
  });

  it('cancels lost pointers and unreadable samples without committing a fallback color', () => {
    const pick = vi.fn();
    const cancel = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    render(<div className="ink-workspace"><CanvasEyedropper active onPick={pick} onCancel={cancel} /></div>);
    const layer = screen.getByRole('application');
    fireEvent.pointerDown(layer, point(8));
    fireEvent.pointerCancel(layer, point(8));
    fireEvent.pointerUp(layer, point(8));
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.pointerDown(layer, point(12));
    fireEvent.lostPointerCapture(layer, point(12));
    fireEvent.pointerUp(layer, point(12));
    expect(cancel).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(layer, point(21));
    fireEvent.pointerUp(layer, point(21));
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(pick).not.toHaveBeenCalled();
  });
});
