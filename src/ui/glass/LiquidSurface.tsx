import type { CSSProperties, ElementType, HTMLAttributes, ReactNode, Ref } from 'react';
import type { RefractBucket } from './glassEngine';

export type RefractBucketId = RefractBucket['id'];
export type LiquidSurfaceTier = 'surface' | 'control' | 'lens' | 'modal';
type SurfaceTag = 'div' | 'section' | 'aside' | 'nav' | 'header' | 'footer';

export interface LiquidSurfaceProps extends HTMLAttributes<HTMLElement> {
  tier?: LiquidSurfaceTier;
  bucket?: RefractBucketId;
  darkTone?: boolean;
  as?: SurfaceTag;
  children?: ReactNode;
  ref?: Ref<HTMLElement>;
  'data-glass-tone'?: string;
}

export function LiquidSurface({
  tier = 'surface', bucket, darkTone = false, as = 'div', className, style, children, ref, ...props
}: LiquidSurfaceProps) {
  const Tag = as as ElementType;
  const surfaceStyle: CSSProperties = { ...style };
  const bucketKey = bucket ? bucket.replace(/^lg-refract-/, '') : undefined;
  return (
    <Tag
      {...props}
      ref={ref}
      className={[`lg-${tier}`, bucketKey && 'has-refract-backdrop', className].filter(Boolean).join(' ')}
      data-glass-tone={darkTone ? 'dark' : props['data-glass-tone']}
      style={surfaceStyle}
    >
      {bucketKey && (
        <span
          className="lg-refract-backdrop"
          data-refract-bucket={bucketKey}
          aria-hidden="true"
        />
      )}
      {children}
    </Tag>
  );
}
