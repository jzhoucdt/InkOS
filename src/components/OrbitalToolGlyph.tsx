import type { ReactElement } from 'react';
import type { InkTool } from '../types/ink';

type GlyphKind = InkTool | 'undo' | 'redo' | 'eyedropper' | 'mirror' | 'more' | 'collapse';

interface OrbitalToolGlyphProps {
  kind: GlyphKind;
  size?: number;
  color?: string;
}

const lasso = <>
  <path vectorEffect="non-scaling-stroke" d="M4.6 14.7C2.7 13.6 1.5 11.8 1.5 9.5c0-3.7 3.9-6.8 8.5-6.8s8.5 2.9 8.5 6.5c0 3.7-3.7 6.1-8.2 6.1" strokeDasharray="2.45 2.6" />
  <path vectorEffect="non-scaling-stroke" d="M12.5 18c-2.8.2-5.1-1.6-5.1-3.5 0-2.6-3.4-2.8-3.4-.7 0 1.7 2.5 2.3 4.6 1.7" />
</>;

const glyphs: Record<GlyphKind, ReactElement> = {
  gel: <path vectorEffect="non-scaling-stroke" d="M2 18l1.3-5.3L13.5 2.5a2.1 2.1 0 0 1 3 0l1 1a2.1 2.1 0 0 1 0 3L7.3 16.7 2 18Zm1.3-5.3 4 4M11.8 4.2l4 4M2 18l-.5.5" />,
  fountain: <>
    <path vectorEffect="non-scaling-stroke" d="m1.8 18.2 3.1-10 7.2-3.1 2.8 2.8-3.1 7.2-10 3.1Zm8.9-14.5 2.4-2.3 5.5 5.5-2.3 2.4-5.6-5.6ZM2 18l5.8-5.8" />
    <circle vectorEffect="non-scaling-stroke" cx="8.8" cy="11.2" r="1.35" />
  </>,
  ballpoint: <path vectorEffect="non-scaling-stroke"
    d="M3 17l2-5L14 3a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2l-9 9-5 2Zm2-5 3 3M12 5l3 3M3 17l-1 1M8 5l3.5-3.5L13 3" />,
  pencil: <path vectorEffect="non-scaling-stroke"
    d="M1.8 18.2l1.6-6L13.8 1.8l4.4 4.4L7.8 16.6l-6 1.6Zm1.6-6 4.4 4.4M5.6 14.4l7.5-7.5M10.9 4.7l4.4 4.4" />,
  highlighter: <>
    <path vectorEffect="non-scaling-stroke" d="m6.3 9.7 7.4-7.5a1.2 1.2 0 0 1 1.7 0l2.4 2.4a1.2 1.2 0 0 1 0 1.7l-7.5 7.4-4-4Zm0 0L4 12l4 4 2.3-2.3M5 13l-3.3 3.4V18h3.1l2.6-2.6" />
    <path vectorEffect="non-scaling-stroke" d="M9.8 18h8" stroke="#d49b31" />
  </>,
  engineering: <path vectorEffect="non-scaling-stroke"
    d="M2 18 6 12l8-8 2 2-8 8-6 4Zm4-6 2 2M12 6l-1.5-1.5 3-3L18 6l-3 3-1.5-1.5M8 18h2m2 0h2m2 0h2" />,
  neon: <path vectorEffect="non-scaling-stroke"
    d="M2 16l8-8 2 2-8 8-2-2ZM14.5 1.5q0 4 4 4-4 0-4 4 0-4-4-4 4 0 4-4ZM5 3v4M3 5h4m8 7v4m-2-2h4" />,
  eraser: <path vectorEffect="non-scaling-stroke" d="m2.3 11 8.5-8.5a1.8 1.8 0 0 1 2.5 0l4.2 4.2a1.8 1.8 0 0 1 0 2.5L9 17.7H6.5l-4.2-4.2a1.8 1.8 0 0 1 0-2.5Zm4-4 6.7 6.7m-4 4h9" />,
  shape: <g transform="rotate(-27 10 10)">
    <rect vectorEffect="non-scaling-stroke" x="2.3" y="5" width="15.4" height="10" rx="2.2" />
    <path vectorEffect="non-scaling-stroke" d="M6.5 7.8v4.4m3.5-4.4v4.4m3.5-4.4v4.4" />
  </g>,
  lasso,
  'select-lasso': lasso,
  'select-rect': <rect vectorEffect="non-scaling-stroke" x="2" y="3.5" width="16" height="13" rx="2" strokeDasharray="2.6 2" />,
  note: <path vectorEffect="non-scaling-stroke" d="M2.8 6.5V3h14.4v3.5M10 3v14.4M6.7 17.4h6.6" />,
  clip: <path vectorEffect="non-scaling-stroke" d="M5 1.8V14a1 1 0 0 0 1 1h12.2M1.8 5H14a1 1 0 0 1 1 1v12.2M8 9h4m-4 3h2" />,
  pan: <path vectorEffect="non-scaling-stroke" d="M10 2v16M2 10h16M7 5l3-3 3 3M7 15l3 3 3-3M5 7l-3 3 3 3M15 7l3 3-3 3" />,
  laser: <>
    <path vectorEffect="non-scaling-stroke" d="M2 18 13 7m0-5v1.5M16 4l1.5-1.5M16.5 7H18M16 10l1.5 1.5M10 4 8.5 2.5" />
    <circle cx="13" cy="7" r="1.6" fill="currentColor" stroke="none" />
  </>,
  undo: <path vectorEffect="non-scaling-stroke" d="M7 3 1.9 8.1 7 13.2M2 8.1h8.6c4.6 0 7.4 2.7 7.4 7.2v1.4" />,
  redo: <path vectorEffect="non-scaling-stroke" d="m13 3 5.1 5.1-5.1 5.1m5-5.1H9.4C4.8 8.1 2 10.8 2 15.3v1.4" />,
  eyedropper: <path vectorEffect="non-scaling-stroke" d="m9 4.7 6.3 6.3m-4.8-4.8 3.8-3.8a2.3 2.3 0 1 1 3.3 3.3l-3.8 3.8M10.3 6l-7.2 7.2c-.9.9-.5 2-.8 3L1.7 18.3l2.1-.6c1-.3 2.1.1 3-.8l7.2-7.2" />,
  mirror: <path vectorEffect="non-scaling-stroke" d="M2 6.5h15.8L14 2.7m4 10.8H2.2L6 17.3" />,
  more: <g fill="currentColor" stroke="none">
    <circle cx="4.5" cy="10" r="1.5" />
    <circle cx="10" cy="10" r="1.5" />
    <circle cx="15.5" cy="10" r="1.5" />
  </g>,
  collapse: <path vectorEffect="non-scaling-stroke" d="M4 7l6 6 6-6" />,
};

export function OrbitalToolGlyph({ kind, size = kind === 'undo' || kind === 'redo' ? 24 : 20, color }: OrbitalToolGlyphProps) {
  return <svg width={size} height={size} viewBox="0 0 20 20" color={color} fill="none" stroke="currentColor"
    strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ display: 'block', flex: 'none' }}>
    {glyphs[kind]}
  </svg>;
}
