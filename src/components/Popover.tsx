import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

interface PopoverProps {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
  align?: 'start' | 'end';
  className?: string;
  onClose?: () => void;
  disabled?: boolean;
  /** Extra classes for the trigger button (defaults to the prototype's 28px icon button). */
  triggerClassName?: string;
  triggerTestId?: string;
  /** Close after any button inside the panel is activated (menus). */
  closeOnSelect?: boolean;
}

export const iconButtonClass = (active = false) => `flex h-7 min-w-7 items-center justify-center gap-1 rounded-[7px] px-1 transition-colors disabled:opacity-35 ${active
  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
  : 'text-[var(--ink-text-secondary)] hover:bg-[var(--ink-subtle)] hover:text-[var(--ink-text-primary)]'}`;

export function Popover({ label, trigger, children, align = 'start', className = '', onClose, disabled, triggerClassName, triggerTestId, closeOnSelect = false }: PopoverProps) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    if (!open || disabled) return;
    const panelEl = panel.current;
    const capsule = anchor.current?.closest('.ws-capsule, .lib-utility-capsule');
    capsule?.classList.add('has-open-popover');
    const nestedGlass = Boolean(panelEl?.querySelector(':scope > .ink-popover-panel, :scope > .ink-layer-controls.lg-modal'));
    panelEl?.classList.toggle('has-nested-glass-panel', nestedGlass);
    return () => {
      panelEl?.classList.remove('has-nested-glass-panel');
      if (capsule && !capsule.querySelector('.ink-popover-panel')) {
        capsule.classList.remove('has-open-popover');
      }
    };
  }, [open, disabled]);

  useEffect(() => {
    if (!open) return;
    function dismiss() {
      setOpen(false);
      onClose?.();
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) dismiss();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      dismiss();
      button.current?.focus();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open, onClose]);

  return (
    <div className={`ink-popover relative shrink-0 ${className}`} ref={anchor}>
      <button ref={button} className={triggerClassName ?? iconButtonClass(open)} type="button" disabled={disabled}
        aria-label={label} title={label} aria-controls={open ? id : undefined} aria-expanded={open} data-testid={triggerTestId}
        onClick={() => {
          setOpen(!open);
          if (open) onClose?.();
        }}>
        {trigger}
      </button>
      {open && !disabled && (
        <div ref={panel} id={id} className={`ink-popover-panel lg-modal lg-popover-glass ink-material-l2 has-refract-backdrop ink-popover-${align}`} role="group" aria-label={label}
          onClick={closeOnSelect ? (event) => {
            if (event.target instanceof Element && event.target.closest('button[data-menu-item]')) { setOpen(false); onClose?.(); }
          } : undefined}>
          <span className="lg-refract-backdrop" data-refract-bucket="card" aria-hidden="true" />
          {children}
        </div>
      )}
    </div>
  );
}
