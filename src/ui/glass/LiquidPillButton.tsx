import type { ButtonHTMLAttributes, CSSProperties } from 'react';
import type { RefractBucketId } from './LiquidSurface';

export type LiquidPillVariant = 'ghost' | 'subtle' | 'prominent' | 'danger';
export type LiquidPillSize = 'sm' | 'md' | 'lg';
interface LiquidPillButtonBaseProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'aria-labelledby'> {
  variant?: LiquidPillVariant;
  size?: LiquidPillSize;
  active?: boolean;
  bucket?: RefractBucketId;
}

type LiquidPillButtonAccessibleName =
  | { 'aria-label': string; 'aria-labelledby'?: string }
  | { 'aria-label'?: string; 'aria-labelledby': string };

export type LiquidPillButtonProps =
  | (LiquidPillButtonBaseProps & {
      iconOnly?: false;
      'aria-label'?: string;
      'aria-labelledby'?: string;
    })
  | (LiquidPillButtonBaseProps & {
      iconOnly: true;
    } & LiquidPillButtonAccessibleName);

export function LiquidPillButton({
  variant = 'subtle', size = 'md', iconOnly = false, active = false, bucket, className, children, type = 'button', ...props
}: LiquidPillButtonProps) {
  const classNames = [
    'lg-control', 'lg-pill-button', variant === 'prominent' && 'lg-btn-prominent',
    `is-${variant}`, `is-${size}`, iconOnly && 'is-icon-only', active && 'is-active', className,
  ].filter(Boolean).join(' ');
  const dimensions = size === 'sm' ? { height: 28, padding: iconOnly ? 7 : '0 11px', fontSize: 11.5 }
    : size === 'lg' ? { height: 40, padding: iconOnly ? 11 : '0 17px', fontSize: 14 }
      : { height: 34, padding: iconOnly ? 9 : '0 14px', fontSize: 12.5 };
  const bucketKey = bucket ? bucket.replace(/^lg-refract-/, '') : undefined;
  const buttonStyle: CSSProperties = {
    ...dimensions,
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7,
    position: 'relative', isolation: 'isolate', overflow: 'hidden', borderRadius: 9999,
    border: variant === 'ghost' ? '1px solid transparent' : '0.5px solid var(--lg-outer-border)',
    background: variant === 'prominent' ? 'var(--lg-prominent-bg)' : variant === 'subtle' ? 'var(--lg-control-bg)' : 'transparent',
    color: variant === 'prominent' ? 'var(--lg-prominent-fg, var(--fv-accent-text-on, #fff))' : variant === 'danger' ? 'var(--danger)' : 'var(--ink-text-primary)',
    boxShadow: variant === 'prominent' ? 'inset 0 0.5px 0 rgba(255,255,255,0.36), 0 1px 3px rgba(0,0,0,0.12)' : 'none',
    cursor: props.disabled ? 'not-allowed' : 'pointer', font: 'inherit', fontSize: dimensions.fontSize,
    opacity: props.disabled ? 0.55 : 1, whiteSpace: 'nowrap',
  };
  return (
    <button {...props} type={type} className={classNames} style={{ ...buttonStyle, ...props.style }} aria-pressed={active || undefined}>
      {bucketKey && <span className="lg-refract-backdrop" data-refract-bucket={bucketKey} aria-hidden="true" />}
      {children}
    </button>
  );
}

export const LiquidButton = LiquidPillButton;
