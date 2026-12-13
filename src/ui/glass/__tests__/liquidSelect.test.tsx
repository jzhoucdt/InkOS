// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../../../components/Dialog';
import { LiquidSelect, type LiquidSelectOption } from '../LiquidSelect';

const options = [
  { value: 'first', label: 'First' },
  { value: 'blocked', label: 'Blocked', disabled: true },
  { value: 'middle', label: 'Middle' },
  { value: 'last', label: <span>Last</span>, textValue: 'Final choice' },
] as const satisfies readonly LiquidSelectOption[];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function ControlledSelect({ onChange }: { onChange: (next: string) => void }) {
  const [value, setValue] = useState('first');
  return <LiquidSelect ariaLabel="Choice" options={options} value={value} onChange={(next) => {
    setValue(next);
    onChange(next);
  }} />;
}

function activeOption(trigger: HTMLElement) {
  return document.getElementById(trigger.getAttribute('aria-activedescendant') ?? '');
}

describe('LiquidSelect', () => {
  it('opens a named listbox, marks the current option and selects by pointer inside a label', () => {
    const change = vi.fn();
    const parentClick = vi.fn();
    const parentPointerDown = vi.fn();
    render(<label onClick={parentClick} onPointerDown={parentPointerDown}>
      <ControlledSelect onChange={change} />
    </label>);
    const trigger = screen.getByRole('combobox', { name: 'Choice' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.hasAttribute('aria-controls')).toBe(false);

    fireEvent.click(trigger);
    const listbox = screen.getByRole('listbox', { name: 'Choice' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-controls')).toBe(listbox.id);
    expect(listbox.closest('.lg-select-portal-host')?.parentElement).toBe(document.body);
    expect(screen.getByRole('option', { name: 'First', selected: true }).getAttribute('data-value')).toBe('first');
    expect(screen.getByRole('option', { name: 'Blocked' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByRole('option', { name: 'Blocked' }));
    expect(change).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    parentClick.mockClear();
    fireEvent.pointerDown(listbox);
    fireEvent.click(listbox);
    const option = screen.getByRole('option', { name: 'Final choice', selected: false });
    fireEvent.pointerDown(option);
    fireEvent.click(option);
    expect(change).toHaveBeenCalledExactlyOnceWith('last');
    expect(parentClick).not.toHaveBeenCalled();
    expect(parentPointerDown).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('data-value')).toBe('last');
    expect(trigger.textContent).toBe('Last');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('wraps with the arrow keys, skips disabled options and commits with Enter or Space', () => {
    const change = vi.fn();
    render(<ControlledSelect onChange={change} />);
    const trigger = screen.getByRole('combobox');
    trigger.focus();
    const press = (key: string) => fireEvent.keyDown(trigger, { key });

    press('ArrowDown');
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('first');
    press('ArrowDown');
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('middle');
    press('ArrowUp');
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('first');
    press('ArrowUp');
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('last');
    press('Home');
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('first');
    press('End');
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('last');
    expect(activeOption(trigger)?.hasAttribute('data-highlighted')).toBe(true);
    expect(activeOption(trigger)?.getAttribute('aria-selected')).toBe('false');
    press('Enter');
    expect(change).toHaveBeenNthCalledWith(1, 'last');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);

    press(' ');
    expect(screen.getByRole('option', { name: 'Final choice', selected: true })).toBe(activeOption(trigger));
    press('ArrowDown');
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('first');
    press(' ');
    expect(change).toHaveBeenNthCalledWith(2, 'first');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('shows its placeholder, starts from the last option on ArrowUp and uses textValue for typeahead', () => {
    const change = vi.fn();
    render(<><span id="choice-label">Choose a value</span>
      <LiquidSelect value="" options={options} onChange={change} placeholder="Choose…" ariaLabelledBy="choice-label" />
    </>);
    const trigger = screen.getByRole('combobox', { name: 'Choose a value' });
    expect(trigger.textContent).toBe('Choose…');
    fireEvent.keyDown(trigger, { key: 'ArrowUp' });
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('last');
    fireEvent.keyDown(trigger, { key: 'Home' });
    fireEvent.keyDown(trigger, { key: 'F' });
    fireEvent.keyDown(trigger, { key: 'i' });
    expect(activeOption(trigger)?.getAttribute('data-value')).toBe('last');
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(change).toHaveBeenCalledExactlyOnceWith('last');
  });

  it('dismisses for outside pointerdown and Tab, and stays closed after the trigger is disabled', () => {
    const change = vi.fn();
    const view = (disabled = false) => <>
      <LiquidSelect value="first" options={options} onChange={change} disabled={disabled} />
      <button type="button">Outside</button>
    </>;
    const { rerender } = render(view());
    const trigger = screen.getByRole('combobox');
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(fireEvent.keyDown(trigger, { key: 'Tab' })).toBe(true);
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(trigger);
    rerender(view(true));
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(trigger);
    expect(screen.queryByRole('listbox')).toBeNull();
    rerender(view());
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(change).not.toHaveBeenCalled();
  });

  it('preserves modal focus and intercepts Escape before it reaches the dialog', () => {
    const addedMethods = (['showModal', 'close'] as const).filter((method) => !(method in HTMLDialogElement.prototype));
    for (const method of addedMethods) {
      Object.defineProperty(HTMLDialogElement.prototype, method, {
        configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal'; },
      });
    }
    const close = vi.fn();
    const bubble = vi.fn();
    document.addEventListener('keydown', bubble);
    try {
      render(<Dialog title="Preferences" onClose={close}>
        <LiquidSelect autoFocus aria-label="Choice" value="first" options={options} onChange={vi.fn()} />
      </Dialog>);
      const dialog = screen.getByRole<HTMLDialogElement>('dialog', { name: 'Preferences' });
      const trigger = screen.getByRole('combobox', { name: 'Choice' });
      expect(trigger.hasAttribute('autofocus')).toBe(true);
      fireEvent.click(trigger);
      expect(screen.getByRole('listbox').closest('.lg-select-portal-host')?.parentElement).toBe(dialog);
      expect(fireEvent.keyDown(trigger, { key: 'Escape' })).toBe(false);
      expect(bubble).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(dialog.open).toBe(true);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(fireEvent.keyDown(trigger, { key: 'Escape' })).toBe(true);
      expect(bubble).toHaveBeenCalledOnce();
    } finally {
      cleanup();
      document.removeEventListener('keydown', bubble);
      for (const method of addedMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    }
  });

  it('inherits a local dark tone through the portal and flips at the viewport edge', () => {
    vi.stubGlobal('innerWidth', 360);
    vi.stubGlobal('innerHeight', 250);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'combobox') return new DOMRect(343, 216, 43, 28);
      return new DOMRect(0, 0, 128, 100);
    });
    render(<section data-glass-tone="dark">
      <LiquidSelect ariaLabel="Choice" menuClassName="custom-menu" options={options} value="first" onChange={vi.fn()} />
    </section>);
    fireEvent.click(screen.getByRole('combobox'));
    const menu = screen.getByRole('listbox');
    const host = menu.closest<HTMLElement>('.lg-select-portal-host');
    expect(menu.getAttribute('data-glass-tone')).toBe('dark');
    expect(menu.classList.contains('custom-menu')).toBe(true);
    expect(host?.dataset.placement).toBe('top');
    expect(host?.style.left).toBe('224px');
    expect(host?.style.bottom).toBe('39px');
    expect(host?.style.minWidth).toBe('128px');
    expect(host?.style.getPropertyValue('--lg-select-available-height')).toBe('203px');
  });
});
