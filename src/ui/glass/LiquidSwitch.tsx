import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode, type PointerEvent as ReactPointerEvent } from 'react';

export interface LiquidSwitchProps {
  id?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
  forceDropletOpen?: boolean;
  className?: string;
}

const openDuration = 220;

export function LiquidSwitch({ id, checked, onChange, label, ariaLabel, disabled = false, forceDropletOpen = false, className }: LiquidSwitchProps) {
  const [isInteracting, setIsInteracting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerStart = useRef<{ id: number; x: number; checked: boolean; dragged: boolean } | null>(null);
  const suppressClick = useRef(false);
  const labelId = useId();
  const generatedInputId = useId();
  const inputId = id ?? generatedInputId;
  const isOpen = forceDropletOpen || isInteracting;

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const keepOpenBriefly = () => {
    setIsInteracting(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setIsInteracting(false);
    }, openDuration);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLInputElement>) => {
    if (disabled || !event.isPrimary || event.button !== 0) return;
    if (timer.current) clearTimeout(timer.current);
    suppressClick.current = false;
    setIsInteracting(true);
    pointerStart.current = { id: event.pointerId, x: event.clientX, checked, dragged: false };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Some synthetic pointer events and older WebViews do not support capture.
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLInputElement>) => {
    const start = pointerStart.current;
    if (!start || start.id !== event.pointerId || disabled) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (Math.abs(event.clientX - start.x) > 3) start.dragged = true;
    if (!start.dragged || rect.width <= 0) return;
    const next = event.clientX >= rect.left + rect.width / 2;
    if (next !== start.checked) {
      start.checked = next;
      onChange(next);
    }
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLInputElement>) => {
    const start = pointerStart.current;
    if (!start || start.id !== event.pointerId || disabled) return;
    pointerStart.current = null;
    if (start.dragged) {
      // The drag already updated the value. Ignore the click generated on release.
      suppressClick.current = true;
      setTimeout(() => { suppressClick.current = false; }, 0);
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width > 0) {
        const next = event.clientX >= rect.left + rect.width / 2;
        if (next !== start.checked) onChange(next);
      }
    }
    keepOpenBriefly();
  };

  const handlePointerCancel = () => {
    if (!pointerStart.current) return;
    pointerStart.current = null;
    setIsInteracting(false);
  };

  const trackClasses = ['lg-switch', isOpen && 'is-liquid-open', disabled && 'is-disabled', className].filter(Boolean).join(' ');
  const thumbStyle = { '--switch-thumb-x': checked ? '18px' : '0px' } as CSSProperties;

  return (
    <span className="liquid-switch-control">
      <span className={trackClasses} data-checked={checked ? 'true' : 'false'}>
        <input
          id={inputId}
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-labelledby={!ariaLabel && label != null ? labelId : undefined}
          className={isOpen ? 'lg-switch-input is-liquid-open' : 'lg-switch-input'}
          onChange={(event) => {
            if (!disabled && !suppressClick.current) {
              onChange(event.currentTarget.checked);
              keepOpenBriefly();
            }
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={handlePointerCancel}
          onClick={(event) => {
            if (suppressClick.current) event.preventDefault();
          }}
        />
        <span className="lg-switch-thumb" style={thumbStyle}>
          <span className="lg-refract-backdrop" data-refract-bucket="droplet" aria-hidden="true" />
        </span>
      </span>
      {label != null && <label id={labelId} htmlFor={inputId} className="liquid-switch-label">{label}</label>}
    </span>
  );
}

