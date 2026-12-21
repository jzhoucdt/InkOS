// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../../../components/Dialog';
import { LiquidModal } from '../LiquidModal';
import { LiquidNavRail } from '../LiquidNavRail';
import { LiquidSegmented } from '../LiquidSegmented';
import { usePopoverFocus } from '../usePopoverFocus';

const addedDialogMethods: Array<'showModal' | 'close'> = [];

beforeEach(() => {
  addedDialogMethods.length = 0;
  for (const method of ['showModal', 'close'] as const) {
    if (!(method in HTMLDialogElement.prototype)) {
      Object.defineProperty(HTMLDialogElement.prototype, method, {
        configurable: true,
        writable: true,
        value(this: HTMLDialogElement) {
          this.open = method === 'showModal';
        },
      });
      addedDialogMethods.push(method);
    }
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const method of addedDialogMethods) {
    delete (HTMLDialogElement.prototype as unknown as Record<string, unknown>)[method];
  }
});

describe('Dialog native modal focus lifecycle', () => {
  it('opens with showModal, dismisses on cancel (Escape), and restores focus to the trigger', () => {
    const showModalSpy = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
    const closeSpy = vi.spyOn(HTMLDialogElement.prototype, 'close');

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Open Settings</button>
          {open && (
            <Dialog title="Preferences" onClose={() => setOpen(false)}>
              <button type="button">Save Changes</button>
            </Dialog>
          )}
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open Settings' });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Preferences' });
    expect(dialog.tagName).toBe('DIALOG');
    expect(showModalSpy).toHaveBeenCalledOnce();
    expect(dialog.contains(document.activeElement)).toBe(true);

    const cancelEvent = new Event('cancel', { cancelable: true });
    fireEvent(dialog, cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(screen.queryByRole('dialog', { name: 'Preferences' })).toBeNull();
    expect(closeSpy).toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('LiquidModal native dialog focus lifecycle', () => {
  it('renders native <dialog> via showModal, traps via top layer, closes on cancel, and restores focus', () => {
    const showModalSpy = vi.spyOn(HTMLDialogElement.prototype, 'showModal');

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Launch Modal</button>
          <LiquidModal open={open} onClose={() => setOpen(false)} ariaLabel="Quick Actions">
            <button type="button">Primary Action</button>
          </LiquidModal>
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Launch Modal' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Quick Actions' });
    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(showModalSpy).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Primary Action' }));

    const cancelEvent = new Event('cancel', { cancelable: true });
    fireEvent(dialog, cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on backdrop click only when scrim is enabled', () => {
    const onCloseWithScrim = vi.fn();
    const { rerender } = render(
      <LiquidModal open onClose={onCloseWithScrim} ariaLabel="Scrim Modal" scrim>
        <button type="button">Inside</button>
      </LiquidModal>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Scrim Modal' });
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 300, 200));

    // Click inside bounds should not close
    fireEvent.click(dialog, { clientX: 150, clientY: 150 });
    expect(onCloseWithScrim).not.toHaveBeenCalled();

    // Click outside bounds (backdrop) should close
    fireEvent.click(dialog, { clientX: 10, clientY: 10 });
    expect(onCloseWithScrim).toHaveBeenCalledOnce();

    // When scrim is disabled, backdrop click does not close
    const onCloseNoScrim = vi.fn();
    rerender(
      <LiquidModal open onClose={onCloseNoScrim} ariaLabel="No Scrim Modal" scrim={false}>
        <button type="button">Inside</button>
      </LiquidModal>,
    );
    const noScrimDialog = screen.getByRole('dialog', { name: 'No Scrim Modal' });
    vi.spyOn(noScrimDialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 300, 200));
    fireEvent.click(noScrimDialog, { clientX: 10, clientY: 10 });
    expect(onCloseNoScrim).not.toHaveBeenCalled();
  });
});

describe('usePopoverFocus', () => {
  it('moves focus into popover on open, respects escapeDisabled, closes on Escape, and restores focus', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const [subModalActive, setSubModalActive] = useState(false);
      const popoverRef = useRef<HTMLDivElement>(null);

      usePopoverFocus(popoverRef, {
        open,
        escapeDisabled: subModalActive,
        onEscape: () => setOpen(false),
      });

      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Open Popover</button>
          {open && (
            <div ref={popoverRef} role="dialog" aria-label="Color Tools" tabIndex={-1}>
              <button type="button" onClick={() => setSubModalActive(true)}>Pick</button>
              <button type="button" onClick={() => setSubModalActive(false)}>Resume</button>
            </div>
          )}
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open Popover' });
    trigger.focus();
    fireEvent.click(trigger);

    const pickButton = screen.getByRole('button', { name: 'Pick' });
    expect(document.activeElement).toBe(pickButton);

    // Disable Escape temporarily (e.g. nested eyedropper)
    fireEvent.click(pickButton);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Color Tools' })).toBeTruthy();

    // Re-enable Escape and dismiss
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Color Tools' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('useRovingTabindex with LiquidSegmented', () => {
  it('exposes one Tab stop and supports all four arrow keys, Home, End, and skipping disabled options', () => {
    function Harness() {
      const [value, setValue] = useState('a');
      return (
        <LiquidSegmented
          ariaLabel="Mode"
          value={value}
          onChange={setValue}
          options={[
            { value: 'a', label: 'Alpha' },
            { value: 'b', label: 'Beta', disabled: true },
            { value: 'c', label: 'Gamma' },
            { value: 'd', label: 'Delta' },
          ]}
        />
      );
    }

    render(<Harness />);
    const alpha = screen.getByRole('radio', { name: 'Alpha' });
    const beta = screen.getByRole('radio', { name: 'Beta' });
    const gamma = screen.getByRole('radio', { name: 'Gamma' });
    const delta = screen.getByRole('radio', { name: 'Delta' });

    expect(alpha.tabIndex).toBe(0);
    expect(beta.tabIndex).toBe(-1);
    expect(gamma.tabIndex).toBe(-1);
    expect(delta.tabIndex).toBe(-1);

    alpha.focus();
    // ArrowRight skips disabled Beta -> Gamma
    fireEvent.keyDown(alpha, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(gamma);
    expect(gamma.getAttribute('aria-checked')).toBe('true');
    expect(gamma.tabIndex).toBe(0);
    expect(alpha.tabIndex).toBe(-1);

    // ArrowDown moves to Delta
    fireEvent.keyDown(gamma, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(delta);
    expect(delta.getAttribute('aria-checked')).toBe('true');

    // ArrowUp moves back to Gamma
    fireEvent.keyDown(delta, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(gamma);
    expect(gamma.getAttribute('aria-checked')).toBe('true');

    // End jumps to last enabled (Delta)
    fireEvent.keyDown(gamma, { key: 'End' });
    expect(document.activeElement).toBe(delta);
    expect(delta.getAttribute('aria-checked')).toBe('true');

    // Home jumps to first enabled (Alpha)
    fireEvent.keyDown(delta, { key: 'Home' });
    expect(document.activeElement).toBe(alpha);
    expect(alpha.getAttribute('aria-checked')).toBe('true');

    // ArrowLeft wraps to last enabled (Delta)
    fireEvent.keyDown(alpha, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(delta);
    expect(delta.getAttribute('aria-checked')).toBe('true');
  });
});

describe('useRovingTabindex with LiquidNavRail', () => {
  it('supports vertical ArrowUp/ArrowDown/Home/End and ignores horizontal arrows in vertical mode', () => {
    function Harness() {
      const [activeId, setActiveId] = useState('general');
      return (
        <LiquidNavRail
          ariaLabel="Settings Sections"
          orientation="vertical"
          activeId={activeId}
          onSelect={setActiveId}
          items={[
            { id: 'general', label: 'General' },
            { id: 'disabled', label: 'Locked', disabled: true },
            { id: 'sync', label: 'Sync' },
            { id: 'about', label: 'About' },
          ]}
        />
      );
    }

    render(<Harness />);
    const general = screen.getByRole('tab', { name: 'General' });
    const locked = screen.getByRole('tab', { name: 'Locked' });
    const sync = screen.getByRole('tab', { name: 'Sync' });
    const about = screen.getByRole('tab', { name: 'About' });

    expect(general.tabIndex).toBe(0);
    expect(locked.tabIndex).toBe(-1);
    expect(sync.tabIndex).toBe(-1);
    expect(about.tabIndex).toBe(-1);

    general.focus();
    // Horizontal arrows should not move vertical rail
    fireEvent.keyDown(general, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(general);

    // ArrowDown skips Locked -> Sync
    fireEvent.keyDown(general, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(sync);
    expect(sync.getAttribute('aria-selected')).toBe('true');
    expect(sync.tabIndex).toBe(0);
    expect(general.tabIndex).toBe(-1);

    // End -> About, Home -> General, ArrowUp wraps -> About
    fireEvent.keyDown(sync, { key: 'End' });
    expect(document.activeElement).toBe(about);
    fireEvent.keyDown(about, { key: 'Home' });
    expect(document.activeElement).toBe(general);
    fireEvent.keyDown(general, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(about);
  });

  it('supports horizontal ArrowLeft/ArrowRight/Home/End and ignores vertical arrows in horizontal mode', () => {
    function Harness() {
      const [activeId, setActiveId] = useState('one');
      return (
        <LiquidNavRail
          ariaLabel="Workspace Tabs"
          orientation="horizontal"
          activeId={activeId}
          onSelect={setActiveId}
          items={[
            { id: 'one', label: 'One' },
            { id: 'two', label: 'Two' },
            { id: 'three', label: 'Three' },
          ]}
        />
      );
    }

    render(<Harness />);
    const one = screen.getByRole('tab', { name: 'One' });
    const two = screen.getByRole('tab', { name: 'Two' });
    const three = screen.getByRole('tab', { name: 'Three' });

    expect(one.tabIndex).toBe(0);
    expect(two.tabIndex).toBe(-1);
    expect(three.tabIndex).toBe(-1);

    one.focus();
    fireEvent.keyDown(one, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(one);

    fireEvent.keyDown(one, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(two);
    expect(two.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(two, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(one);
    expect(one.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(one, { key: 'End' });
    expect(document.activeElement).toBe(three);
    fireEvent.keyDown(three, { key: 'Home' });
    expect(document.activeElement).toBe(one);
  });
});
