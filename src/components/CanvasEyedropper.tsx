import { useCallback, useEffect, useRef, useState } from 'react';
import type * as React from 'react';
import { createPortal } from 'react-dom';
import { contrastTextColor, rgbToHex } from './colorWheelPalette';
import './radialColorWheel.css';

export interface CanvasEyedropperProps {
  active: boolean;
  onPick(hex: string): void;
  onCancel(): void;
}

interface Sample {
  x: number;
  y: number;
  hex: string;
}

const LOUPE_SIZE = 76;
const LOUPE_OFFSET = 26;

/** Parses `rgb()` / `rgba()` computed colors; returns null for transparent or unknown syntax. */
function parseCssColor(value: string): { r: number; g: number; b: number; a: number } | null {
  const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/i.exec(value);
  if (!match) return null;
  const alphaRaw = match[4];
  const a = alphaRaw === undefined ? 1 : alphaRaw.endsWith('%') ? Number.parseFloat(alphaRaw) / 100 : Number.parseFloat(alphaRaw);
  return a > 0 ? { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a } : null;
}

function ignored(element: Element): boolean {
  return Boolean(element.closest('[data-ink-eyedropper], [data-ink-pen-ui]'));
}

/** First opaque-ish background under the point, falling back to the workspace and canvas token. */
function backgroundAt(x: number, y: number, workspace: Element | null): string {
  for (const element of document.elementsFromPoint(x, y)) {
    if (ignored(element)) continue;
    const color = parseCssColor(getComputedStyle(element).backgroundColor);
    if (color && color.a >= 0.5) return `rgb(${color.r}, ${color.g}, ${color.b})`;
  }
  const fallback = workspace && parseCssColor(getComputedStyle(workspace).backgroundColor);
  if (fallback) return `rgb(${fallback.r}, ${fallback.g}, ${fallback.b})`;
  return getComputedStyle(document.documentElement).getPropertyValue('--ink-canvas').trim() || '#FFFFFF';
}

/** Effective opacity of `element` including ancestors up to (excluding) the workspace. */
function effectiveOpacity(element: Element, stop: Element | null): number {
  let opacity = 1;
  for (let node: Element | null = element; node && node !== stop; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return 0;
    opacity *= Number.parseFloat(style.opacity || '1');
    if (opacity <= 0.001) return 0;
  }
  return opacity;
}

/** Maps a client point to source pixels for a canvas or image, honoring `object-fit` for images. */
function sourcePixel(element: HTMLCanvasElement | HTMLImageElement, rect: DOMRect, x: number, y: number): { sx: number; sy: number } | null {
  const width = element instanceof HTMLCanvasElement ? element.width : element.naturalWidth;
  const height = element instanceof HTMLCanvasElement ? element.height : element.naturalHeight;
  if (!width || !height || rect.width <= 0 || rect.height <= 0) return null;
  let left = rect.left, top = rect.top, drawnWidth = rect.width, drawnHeight = rect.height;
  if (element instanceof HTMLImageElement) {
    const fit = getComputedStyle(element).objectFit;
    if (fit === 'contain' || fit === 'cover') {
      const scale = (fit === 'contain' ? Math.min : Math.max)(rect.width / width, rect.height / height);
      drawnWidth = width * scale;
      drawnHeight = height * scale;
      left += (rect.width - drawnWidth) / 2;
      top += (rect.height - drawnHeight) / 2;
    }
  }
  const sx = Math.floor(((x - left) / drawnWidth) * width);
  const sy = Math.floor(((y - top) / drawnHeight) * height);
  return sx >= 0 && sy >= 0 && sx < width && sy < height ? { sx, sy } : null;
}

function createProbe(): CanvasRenderingContext2D | null {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  return canvas.getContext('2d', { willReadFrequently: true });
}

/**
 * Composites every visible workspace `<canvas>` / `<img>` under the point, in DOM paint order,
 * over the background color, into a 1×1 probe. Tainted sources are skipped.
 */
function sampleWorkspace(x: number, y: number, probeRef: { current: CanvasRenderingContext2D | null }): string | null {
  const workspace = document.querySelector('.ink-workspace');
  let ctx = probeRef.current ?? (probeRef.current = createProbe());
  if (!ctx) return null;
  const read = (context: CanvasRenderingContext2D) => {
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return rgbToHex(r, g, b);
  };
  ctx.globalAlpha = 1;
  ctx.fillStyle = backgroundAt(x, y, workspace);
  ctx.fillRect(0, 0, 1, 1);
  let color = read(ctx);
  if (!workspace) return color;
  for (const element of workspace.querySelectorAll<HTMLCanvasElement | HTMLImageElement>('canvas, img')) {
    if (ignored(element)) continue;
    if (element instanceof HTMLImageElement && !element.complete) continue;
    const rect = element.getBoundingClientRect();
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) continue;
    const pixel = sourcePixel(element, rect, x, y);
    const opacity = pixel ? effectiveOpacity(element, workspace) : 0;
    if (!pixel || opacity <= 0) continue;
    try {
      ctx.globalAlpha = opacity;
      ctx.drawImage(element, pixel.sx, pixel.sy, 1, 1, 0, 0, 1, 1);
      color = read(ctx);
    } catch {
      // A cross-origin source taints the probe (SecurityError): start a fresh probe from the last good color.
      const fresh = createProbe();
      if (!fresh) return color;
      probeRef.current = ctx = fresh;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
    }
  }
  return color;
}

/** Full-viewport pixel picker for canvases, PDF pages, and images inside `.ink-workspace`. */
export function CanvasEyedropper({ active, onPick, onCancel }: CanvasEyedropperProps) {
  const probe = useRef<CanvasRenderingContext2D | null>(null);
  const frame = useRef(0);
  const touchPointer = useRef<number | null>(null);
  const [sample, setSample] = useState<Sample | null>(null);
  const callbacks = useRef({ onPick, onCancel });
  callbacks.current = { onPick, onCancel };

  const sampleAt = useCallback((x: number, y: number) => {
    const hex = sampleWorkspace(x, y, probe) ?? '#000000';
    setSample({ x, y, hex });
    return hex;
  }, []);

  const schedule = useCallback((x: number, y: number) => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => sampleAt(x, y));
  }, [sampleAt]);

  useEffect(() => {
    if (!active) {
      setSample(null);
      touchPointer.current = null;
      return;
    }
    const keydown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      callbacks.current.onCancel();
    };
    window.addEventListener('keydown', keydown, true);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      cancelAnimationFrame(frame.current);
    };
  }, [active]);

  if (!active) return null;

  const commit = (x: number, y: number) => {
    cancelAnimationFrame(frame.current);
    callbacks.current.onPick(sampleAt(x, y));
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.button === 2) {
      // The layer unmounts before `contextmenu` fires, so swallow that one menu here.
      const swallow = (menu: MouseEvent) => menu.preventDefault();
      window.addEventListener('contextmenu', swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('contextmenu', swallow, { capture: true }), 400);
      callbacks.current.onCancel();
      return;
    }
    if (e.pointerType === 'touch') {
      // Fingers hide the target: preview while the finger moves, commit on lift.
      touchPointer.current = e.pointerId;
      e.currentTarget.setPointerCapture(e.pointerId);
      schedule(e.clientX, e.clientY);
      return;
    }
    commit(e.clientX, e.clientY);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (touchPointer.current !== e.pointerId) return;
    touchPointer.current = null;
    commit(e.clientX, e.clientY);
  };

  const loupe = sample && (() => {
    const flipX = sample.x + LOUPE_OFFSET + LOUPE_SIZE > window.innerWidth - 8;
    const flipY = sample.y - LOUPE_OFFSET - LOUPE_SIZE - 30 < 8;
    const left = flipX ? sample.x - LOUPE_OFFSET - LOUPE_SIZE : sample.x + LOUPE_OFFSET;
    const top = flipY ? sample.y + LOUPE_OFFSET : sample.y - LOUPE_OFFSET - LOUPE_SIZE - 26;
    return <div className="ink-loupe" style={{ left, top, width: LOUPE_SIZE, ['--loupe-color' as string]: sample.hex }} aria-hidden="true">
      <div className="ink-loupe-ring lg-lens" style={{ width: LOUPE_SIZE, height: LOUPE_SIZE }}>
        <span className="lg-refract-backdrop" data-refract-bucket="compass" aria-hidden="true" />
        <div className="ink-loupe-core" style={{ background: sample.hex }} />
        <span className="ink-loupe-cross ink-loupe-cross-h" style={{ background: contrastTextColor(sample.hex) }} />
        <span className="ink-loupe-cross ink-loupe-cross-v" style={{ background: contrastTextColor(sample.hex) }} />
      </div>
      <div className="ink-loupe-hex lg-control">
        <span className="lg-refract-backdrop" data-refract-bucket="pill-lg" aria-hidden="true" />
        <span className="ink-loupe-dot" style={{ background: sample.hex }} />{sample.hex}
      </div>
    </div>;
  })();

  return createPortal(<div className="ink-eyedropper-layer" data-ink-eyedropper="" role="application" aria-label="画布吸管取色：点击取色，Esc 取消"
    onPointerDown={onPointerDown}
    onPointerMove={(e) => schedule(e.clientX, e.clientY)}
    onPointerUp={onPointerUp}
    onPointerCancel={() => { touchPointer.current = null; }}
    onPointerLeave={() => { if (touchPointer.current === null) setSample(null); }}
    onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); callbacks.current.onCancel(); }}
    onWheel={(e) => e.stopPropagation()}>
    {loupe}
  </div>, document.body);
}
