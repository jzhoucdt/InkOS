import { useEffect, useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { mountSpringLens } from './glassEngine';

export interface LiquidSegmentOption<T> {
  value: T;
  label: ReactNode;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
  dataProps?: Record<`data-${string}`, string>;
}

export interface LiquidSegmentedProps<T> {
  options: Array<LiquidSegmentOption<T>>;
  value: T;
  onChange: (value: T) => void;
  compact?: boolean;
  stretch?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function LiquidSegmented<T>({ options, value, onChange, compact = false, stretch = false, ariaLabel, className }: LiquidSegmentedProps<T>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const changeRef = useRef(onChange);
  const optionsRef = useRef(options);
  changeRef.current = onChange;
  optionsRef.current = options;

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const lens = mountSpringLens(root, {
      lensSelector: ':scope > .lg-segmented-lens',
      activeSelector: '[aria-checked="true"]',
      onDragSelect: (element) => {
        const index = Number(element.dataset.optionIndex);
        const option = optionsRef.current[index];
        if (option && !option.disabled) changeRef.current(option.value);
      },
    });
    return () => lens?.destroy();
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    for (let offset = 1; offset <= options.length; offset++) {
      const next = (index + direction * offset + options.length) % options.length;
      if (!options[next]?.disabled) {
        onChange(options[next].value);
        rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
        return;
      }
    }
  };

  return (
    <div ref={rootRef} className={['lg-segmented', className, compact && 'is-compact', stretch && 'is-stretch'].filter(Boolean).join(' ')} role="radiogroup" aria-label={ariaLabel}>
      <span className="lg-sel-lens lg-segmented-lens" aria-hidden="true" />
      {options.map((option, index) => (
        <button
          key={String(option.value)}
          type="button"
          role="radio"
          aria-checked={Object.is(value, option.value)}
          aria-label={option.ariaLabel}
          title={option.title}
          disabled={option.disabled}
          data-option-index={index}
          {...option.dataProps}
          onClick={() => onChange(option.value)}
          onKeyDown={(event) => onKeyDown(event, index)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
