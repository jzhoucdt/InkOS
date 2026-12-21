import { Check, ChevronDown } from 'lucide-react';
import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { LiquidSurface } from './LiquidSurface';

export interface LiquidSelectOption<T extends string = string> {
  value: T;
  label: ReactNode;
  textValue?: string;
  disabled?: boolean;
}

export interface LiquidSelectProps<T extends string = string> {
  value: T;
  options: readonly LiquidSelectOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  ariaLabel?: string;
  'aria-label'?: string;
  ariaLabelledBy?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
  align?: 'start' | 'end';
  className?: string;
  menuClassName?: string;
  id?: string;
  'data-testid'?: string;
}

const VIEWPORT_PADDING = 8;
const MENU_GAP = 5;

function positionMenu(trigger: HTMLButtonElement, host: HTMLDivElement, scroller: HTMLDivElement, align: 'start' | 'end') {
  const rect = trigger.getBoundingClientRect();
  const viewportRight = Math.max(VIEWPORT_PADDING, window.innerWidth - VIEWPORT_PADDING);
  const viewportBottom = Math.max(VIEWPORT_PADDING, window.innerHeight - VIEWPORT_PADDING);
  const maxWidth = viewportRight - VIEWPORT_PADDING;
  host.style.minWidth = `${Math.min(Math.max(rect.width, 128), maxWidth)}px`;
  host.style.maxWidth = `${maxWidth}px`;

  const { width, height } = host.getBoundingClientRect();
  const naturalHeight = height + scroller.scrollHeight - scroller.clientHeight;
  const belowTop = Math.min(viewportBottom, Math.max(VIEWPORT_PADDING, rect.bottom + MENU_GAP));
  const aboveBottom = Math.min(viewportBottom, Math.max(VIEWPORT_PADDING, rect.top - MENU_GAP));
  const below = viewportBottom - belowTop;
  const above = aboveBottom - VIEWPORT_PADDING;
  const opensUp = below < naturalHeight && above > below;
  const anchorRight = (align === 'end') !== (getComputedStyle(trigger).direction === 'rtl');
  const left = anchorRight ? rect.right - width : rect.left;

  host.dataset.placement = opensUp ? 'top' : 'bottom';
  host.style.left = `${Math.max(VIEWPORT_PADDING, Math.min(left, viewportRight - width))}px`;
  host.style.top = opensUp ? 'auto' : `${belowTop}px`;
  host.style.bottom = opensUp ? `${window.innerHeight - aboveBottom}px` : 'auto';
  host.style.setProperty('--lg-select-available-height', `${opensUp ? above : below}px`);
}

export function LiquidSelect<T extends string = string>({
  value, options, onChange, placeholder, ariaLabel, 'aria-label': ariaLabelAttribute, ariaLabelledBy,
  disabled = false, autoFocus = false, size = 'md', fullWidth = false, align = 'start',
  className, menuClassName, id, 'data-testid': testId,
}: LiquidSelectProps<T>) {
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ text: '', time: 0 });
  const [portal, setPortal] = useState<{ container: HTMLElement; darkTone: boolean } | null>(null);
  const [activeValue, setActiveValue] = useState<T | null>(null);
  const open = portal !== null && !disabled;
  const enabledOptions = options.filter((option) => !option.disabled);
  const activeIndex = enabledOptions.findIndex((option) => option.value === activeValue);
  const activeOptionId = activeIndex < 0 ? undefined : `${listboxId}-${options.indexOf(enabledOptions[activeIndex])}`;
  const selectedOption = options.find((option) => option.value === value);
  const accessibleName = ariaLabelAttribute ?? ariaLabel;

  const setTriggerRef = useCallback((trigger: HTMLButtonElement | null) => {
    triggerRef.current = trigger;
    // showModal uses the native autofocus attribute when it moves focus into the dialog.
    if (trigger) trigger.autofocus = autoFocus;
  }, [autoFocus]);

  useLayoutEffect(() => {
    if (disabled) setPortal(null);
  }, [disabled]);

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const host = hostRef.current;
    const scroller = scrollerRef.current;
    if (!open || !trigger || !host || !scroller) return;

    if (typeof host.showPopover !== 'function') {
      host.removeAttribute('popover');
    } else {
      try { host.showPopover(); } catch { host.removeAttribute('popover'); }
    }

    const updatePosition = () => positionMenu(trigger, host, scroller, align);
    const handleScroll = (event: Event) => {
      if (!(event.target instanceof Node && host.contains(event.target))) updatePosition();
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (!event.composedPath().includes(trigger) && !event.composedPath().includes(host)) setPortal(null);
    };
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setPortal(null);
      trigger.focus({ preventScroll: true });
    };

    updatePosition();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(updatePosition) : undefined;
    observer?.observe(trigger);
    observer?.observe(host);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('keydown', handleEscape, true);
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('keydown', handleEscape, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      if (typeof host.hidePopover === 'function') {
        try { host.hidePopover(); } catch { /* The host may already have detached. */ }
      }
    };
  }, [align, open]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const option = open && activeOptionId ? document.getElementById(activeOptionId) : null;
    if (!scroller || !option) return;
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (bottom > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = bottom - scroller.clientHeight;
  }, [activeOptionId, open]);

  function openMenu(trigger: HTMLButtonElement, fromEnd = false) {
    const fallbackOption = enabledOptions[fromEnd ? enabledOptions.length - 1 : 0];
    setActiveValue((selectedOption && !selectedOption.disabled ? selectedOption : fallbackOption)?.value ?? null);
    typeahead.current = { text: '', time: 0 };
    setPortal({
      // A modal makes body siblings inert. Keep the popover inside it to preserve hit testing.
      container: trigger.closest<HTMLElement>('dialog[open]') ?? trigger.ownerDocument.body,
      darkTone: Boolean(trigger.closest('[data-glass-tone="dark"]')),
    });
  }

  function selectOption(option: LiquidSelectOption<T>) {
    if (option.disabled) return;
    setPortal(null);
    triggerRef.current?.focus({ preventScroll: true });
    if (option.value !== value) onChange(option.value);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const key = event.key;
    const activates = key === 'Enter' || key === ' ';
    const arrow = key === 'ArrowDown' || key === 'ArrowUp';
    if (!open) {
      if (!activates && !arrow) return;
      event.preventDefault();
      event.stopPropagation();
      openMenu(event.currentTarget, key === 'ArrowUp');
      return;
    }
    if (key === 'Tab') {
      setPortal(null);
      return;
    }

    const count = enabledOptions.length;
    if (arrow) {
      const next = key === 'ArrowDown'
        ? (activeIndex + 1 < count ? activeIndex + 1 : 0)
        : (activeIndex > 0 ? activeIndex - 1 : count - 1);
      setActiveValue(enabledOptions[next]?.value ?? null);
    } else if (key === 'Home' || key === 'End') {
      setActiveValue(enabledOptions[key === 'Home' ? 0 : count - 1]?.value ?? null);
    } else if (activates) {
      if (activeIndex >= 0) selectOption(enabledOptions[activeIndex]);
    } else if (key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const time = event.timeStamp;
      const letter = key.toLocaleLowerCase();
      const previous = time - typeahead.current.time < 500 ? typeahead.current.text : '';
      const text = previous === letter ? letter : previous + letter;
      typeahead.current = { text, time };
      const start = text.length === 1 ? activeIndex + 1 : Math.max(0, activeIndex);
      const ordered = [...enabledOptions.slice(start), ...enabledOptions.slice(0, start)];
      const match = ordered.find((option) => {
        const label = option.textValue ?? (typeof option.label === 'string' ? option.label : option.value);
        return label.toLocaleLowerCase().startsWith(text);
      });
      if (match) setActiveValue(match.value);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return <>
    <button ref={setTriggerRef} type="button" role="combobox" id={id} data-testid={testId}
      aria-label={accessibleName} aria-labelledby={ariaLabelledBy} aria-haspopup="listbox" aria-expanded={open}
      aria-controls={open ? listboxId : undefined} aria-activedescendant={open ? activeOptionId : undefined}
      autoFocus={autoFocus} disabled={disabled} data-value={value} data-size={size} data-full-width={fullWidth || undefined}
      className={['lg-control lg-select-trigger has-refract-backdrop', className].filter(Boolean).join(' ')}
      onClick={(event) => {
        if (open) setPortal(null);
        else {
          event.currentTarget.focus({ preventScroll: true });
          openMenu(event.currentTarget);
        }
      }} onKeyDown={handleKeyDown}>
      <span className="lg-refract-backdrop" data-refract-bucket="pill-sm" aria-hidden="true" />
      <span className="lg-select-label" data-placeholder={!selectedOption || undefined}>{selectedOption ? selectedOption.label : placeholder}</span>
      <ChevronDown className="lg-select-chevron" size={13} strokeWidth={2} aria-hidden="true" />
    </button>
    {open && createPortal(<div ref={hostRef} className="lg-select-portal-host" popover="manual">
      <LiquidSurface tier="control" bucket="lg-refract-card" darkTone={portal.darkTone}
        className={['lg-select-menu', menuClassName].filter(Boolean).join(' ')}
        role="listbox" id={listboxId} aria-label={accessibleName} aria-labelledby={ariaLabelledBy}
        onClick={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
        <div ref={scrollerRef} className="lg-select-options" role="presentation">
          {options.map((option, index) => {
            const selected = option.value === value;
            const active = option.value === activeValue && !option.disabled;
            return <button key={option.value} type="button" role="option" tabIndex={-1} id={`${listboxId}-${index}`}
              aria-label={option.textValue} aria-selected={selected} aria-disabled={option.disabled || undefined}
              data-value={option.value} data-highlighted={active || undefined} className="lg-select-option"
              onPointerMove={(event) => { if (event.pointerType === 'mouse' && !option.disabled) setActiveValue(option.value); }}
              onPointerDown={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => { event.stopPropagation(); selectOption(option); }}>
              <span className="lg-select-label">{option.label}</span>
              {selected && <Check className="lg-select-check" size={14} strokeWidth={2} aria-hidden="true" />}
            </button>;
          })}
        </div>
      </LiquidSurface>
    </div>, portal.container)}
  </>;
}
