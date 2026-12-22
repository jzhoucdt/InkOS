import type { CSSProperties } from 'react';
import './brandMark.css';

export type BrandMarkVariant = 'canvas' | 'folven' | 'day';

const BRAND_MARK_ASSETS: Record<BrandMarkVariant, { light: string; dark: string }> = {
  canvas: {
    light: '/icons/folven-canvas-symbol-light.svg',
    dark: '/icons/folven-canvas-symbol-dark.svg',
  },
  folven: {
    light: '/icons/folven-mark-symbol-light.svg',
    dark: '/icons/folven-mark-symbol-dark.svg',
  },
  day: {
    light: '/icons/folven-day-symbol-light.svg',
    dark: '/icons/folven-day-symbol-dark.svg',
  },
};

export interface BrandMarkProps {
  variant: BrandMarkVariant;
  size?: number;
  alt?: string;
  className?: string;
  style?: CSSProperties;
}

/**
 * Theme-aware Direction K frameless vector brand mark.
 * Renders both light and dark editions so theme switching via
 * `html.dark` or `[data-theme="dark"]` happens instantaneously in CSS.
 */
export function BrandMark({
  variant,
  size = 24,
  alt = '',
  className,
  style,
}: BrandMarkProps) {
  const assets = BRAND_MARK_ASSETS[variant];
  const decorative = alt === '';
  return (
    <span
      className={className ? `fv-brand-mark ${className}` : 'fv-brand-mark'}
      data-brand-variant={variant}
      aria-hidden={decorative ? 'true' : undefined}
      style={{ width: size, height: size, ...style }}
    >
      <img
        src={assets.light}
        alt={decorative ? '' : alt}
        width={size}
        height={size}
        draggable={false}
        className="fv-brand-mark-img fv-brand-mark-light"
      />
      <img
        src={assets.dark}
        alt=""
        width={size}
        height={size}
        draggable={false}
        aria-hidden="true"
        className="fv-brand-mark-img fv-brand-mark-dark"
      />
    </span>
  );
}
