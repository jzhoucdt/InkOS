import { useEffect, useRef, useState, type ChangeEvent, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

export interface LiquidSliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
  ticks?: number[];
  ariaLabel?: string;
  accentColor?: string;
  disabled?: boolean;
  forceDropletOpen?: boolean;
  className?: string;
}

function clampPercent(value: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.max(0, Math.min(1, (value - min) / (max - min)));
}

export function LiquidSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  onCommit,
  ticks = [],
  ariaLabel,
  accentColor = 'var(--accent)',
  disabled = false,
  forceDropletOpen = false,
  className,
}: LiquidSliderProps) {
  const [isOpen, setIsOpen] = useState(forceDropletOpen);
  const latestValue = useRef(value);
  const changedSinceCommit = useRef(false);
  latestValue.current = value;

  useEffect(() => {
    setIsOpen(forceDropletOpen);
  }, [forceDropletOpen]);

  const commit = () => {
    if (!changedSinceCommit.current) return;
    changedSinceCommit.current = false;
    onCommit?.(latestValue.current);
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const next = Number(event.currentTarget.value);
    latestValue.current = next;
    changedSinceCommit.current = true;
    onChange(next);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLInputElement>) => {
    if (disabled || !event.isPrimary || event.button !== 0) return;
    setIsOpen(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Native range input handling remains available if pointer capture is unsupported.
    }
  };

  const handlePointerEnd = () => {
    if (!forceDropletOpen) setIsOpen(false);
    commit();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
      setIsOpen(true);
    }
  };

  const handleKeyUp = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
      if (!forceDropletOpen) setIsOpen(false);
      commit();
    }
  };

  const percentage = clampPercent(value, min, max) * 100;
  const style = { '--slider-accent': accentColor } as CSSProperties;
  const classNames = ['lg-glass-slider', isOpen ? 'is-liquid-open' : '', disabled ? 'is-disabled' : '', className || ''].filter(Boolean).join(' ');

  return (
    <div className={classNames} style={style}>
      <span className="lg-slider-track" aria-hidden="true">
        <span className="lg-slider-fill" style={{ width: `${percentage}%` }} />
      </span>
      {ticks.map((tick, index) => (
        <span
          className="lg-slider-tick"
          key={`${tick}-${index}`}
          aria-hidden="true"
          style={{ left: `${clampPercent(tick, min, max) * 100}%` }}
        />
      ))}
      <span className="lg-slider-thumb" aria-hidden="true" style={{ left: `${percentage}%` }}>
        <span className="lg-refract-backdrop" data-refract-bucket="droplet" />
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={ariaLabel}
        disabled={disabled}
        onChange={handleChange}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onBlur={() => {
          if (!forceDropletOpen) setIsOpen(false);
          commit();
        }}
      />
      <style>{`
        .lg-glass-slider .lg-slider-fill { background: var(--slider-accent, var(--accent)); }
        .lg-glass-slider .lg-slider-thumb > .lg-refract-backdrop { z-index: -1; }
        .lg-glass-slider.is-liquid-open .lg-slider-thumb { background: transparent; box-shadow: none; }
        .lg-glass-slider.is-liquid-open .lg-slider-thumb::before { padding: 0.95px; }
        .lg-glass-slider input[type="range"]:disabled { cursor: not-allowed; }
        .lg-glass-slider.is-disabled { opacity: 0.55; }
        :is(html[data-optical-tier="specular"], html[data-optical-tier="satin"]) .lg-glass-slider.is-liquid-open .lg-slider-thumb { background: rgba(255,255,255,0.32); box-shadow: none; }
        .lg-slider-track { overflow: hidden; }
      `}</style>
    </div>
  );
}

