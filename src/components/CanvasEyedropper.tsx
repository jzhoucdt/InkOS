import { useCallback, useEffect, useRef, useState } from 'react';
import type * as React from 'react';
import { createPortal } from 'react-dom';
import { sampleInkColorAtClientPoint } from '../canvas/inkEyedropper';
import { contrastTextColor, rgbToHex } from './colorWheelPalette';
import './opticalColorPopover.css';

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

const GRID = 11;
const LOUPE_SIZE = GRID * 9;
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
  for (const element of document.elementsFromPoint?.(x, y) ?? []) {
    if (ignored(element)) continue;
    const color = parseCssColor(getComputedStyle(element).backgroundColor);
    if (color && color.a >= 0.5) return `rgb(${color.r}, ${color.g}, ${color.b})`;
  }
  const fallback = workspace && parseCssColor(getComputedStyle(workspace).backgroundColor);
  if (fallback) return `rgb(${fallback.r}, ${fallback.g}, ${fallback.b})`;
  return getComputedStyle(document.documentElement).getPropertyValue('--ink-canvas').trim() || '#FFFFFF';
}

function drawLayer(context: CanvasRenderingContext2D, source: HTMLCanvasElement | HTMLImageElement,
  workspace: Element | null, x: number, y: number, size: number) {
  if (ignored(source) || (source instanceof HTMLImageElement && !source.complete)) return false;
  const bounds = source.getBoundingClientRect();
  const width = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const height = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  if (!width || !height || !bounds.width || !bounds.height) return false;
  let left = bounds.left;
  let top = bounds.top;
  let right = bounds.right;
  let bottom = bounds.bottom;
  if (right <= x || bottom <= y || left >= x + size || top >= y + size) return false;
  const style = getComputedStyle(source);
  let opacity = 1;
  for (let node: Element | null = source; node; node = node.parentElement) {
    const layer = node === source ? style : getComputedStyle(node);
    if (layer.display === 'none' || layer.visibility === 'hidden') return false;
    opacity *= Number(layer.opacity || '1');
    if (opacity <= 0) return false;
    if (node !== source && /hidden|clip|scroll|auto/.test(layer.overflow)) {
      const clip = node.getBoundingClientRect();
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
    if (node === workspace) break;
  }
  let drawnWidth = bounds.width;
  let drawnHeight = bounds.height;
  if (style.objectFit === 'contain' || style.objectFit === 'cover') {
    const scale = (style.objectFit === 'contain' ? Math.min : Math.max)(bounds.width / width, bounds.height / height);
    drawnWidth = width * scale;
    drawnHeight = height * scale;
  }
  const originX = bounds.left + (bounds.width - drawnWidth) / 2;
  const originY = bounds.top + (bounds.height - drawnHeight) / 2;
  left = Math.max(left, originX, x);
  top = Math.max(top, originY, y);
  right = Math.min(right, originX + drawnWidth, x + size);
  bottom = Math.min(bottom, originY + drawnHeight, y + size);
  if (right <= left || bottom <= top) return false;
  context.globalAlpha = opacity;
  context.globalCompositeOperation = style.mixBlendMode === 'multiply' || style.mixBlendMode === 'screen'
    ? style.mixBlendMode : 'source-over';
  context.imageSmoothingEnabled = false;
  if (size === 1) {
    if (x < left || y < top) return false;
    const sourceX = Math.floor((x - originX) * width / drawnWidth);
    const sourceY = Math.floor((y - originY) * height / drawnHeight);
    context.drawImage(source, sourceX, sourceY, 1, 1, 0, 0, 1, 1);
    return true;
  }
  context.drawImage(source, (left - originX) * width / drawnWidth, (top - originY) * height / drawnHeight,
    (right - left) * width / drawnWidth, (bottom - top) * height / drawnHeight,
    left - x, top - y, right - left, bottom - top);
  return true;
}

function sampleWorkspace(canvas: HTMLCanvasElement, x: number, y: number): string | null {
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
  const workspace = document.querySelector('.ink-workspace');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.globalAlpha = 1;
  context.globalCompositeOperation = 'source-over';
  context.fillStyle = backgroundAt(x, y, workspace);
  const size = canvas.width;
  const offset = size === 1 ? 0 : size / 2;
  context.fillRect(0, 0, size, size);
  let pixels = context.getImageData(0, 0, size, size);
  const sources = workspace?.querySelectorAll<HTMLCanvasElement | HTMLImageElement>('canvas, img') ?? [];
  for (const source of sources) {
    try {
      if (!drawLayer(context, source, workspace, x - offset, y - offset, size)) continue;
      pixels = context.getImageData(0, 0, size, size);
    } catch {
      canvas.width = size;
      context.putImageData(pixels, 0, 0);
    }
  }
  if (size !== 1) return null;
  const data = pixels.data;
  return rgbToHex(data[0], data[1], data[2]);
}

export function CanvasEyedropper({ active, onPick, onCancel }: CanvasEyedropperProps) {
  const lens = useRef<HTMLCanvasElement>(null);
  const probe = useRef<HTMLCanvasElement | null>(null);
  const frame = useRef(0);
  const pointer = useRef<number | null>(null);
  const [sample, setSample] = useState<Sample | null>(null);
  const callbacks = useRef({ onPick, onCancel });
  callbacks.current = { onPick, onCancel };

  const clear = useCallback(() => {
    cancelAnimationFrame(frame.current);
    pointer.current = null;
    setSample(null);
  }, []);
  const cancel = useCallback(() => {
    clear();
    callbacks.current.onCancel();
  }, [clear]);

  useEffect(() => {
    if (!active) return clear();
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('blur', cancel);
      cancelAnimationFrame(frame.current);
    };
  }, [active, clear, cancel]);

  if (!active) return null;

  function read(x: number, y: number, magnify = false) {
    const pigment = sampleInkColorAtClientPoint(x, y);
    if (magnify && lens.current) {
      try {
        sampleWorkspace(lens.current, x, y);
      } catch {
        lens.current.width = GRID;
      }
    }
    if (pigment) return pigment;
    try {
      if (!probe.current) {
        probe.current = document.createElement('canvas');
        probe.current.width = probe.current.height = 1;
      }
      return sampleWorkspace(probe.current, x, y);
    } catch {
      return null;
    }
  }

  function preview({ clientX: x, clientY: y, pointerId }: React.PointerEvent) {
    if (pointer.current !== null && pointer.current !== pointerId) return;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const hex = read(x, y, true);
      setSample(hex ? { x, y, hex } : null);
    });
  }

  function cancelPointer(event: React.PointerEvent) {
    if (pointer.current === event.pointerId) cancel();
  }

  function commit(event: React.PointerEvent) {
    clear();
    const hex = read(event.clientX, event.clientY);
    if (hex) callbacks.current.onPick(hex);
    else callbacks.current.onCancel();
  }

  const offset = (coordinate: number, size: number, limit: number, before: boolean) => {
    const low = coordinate - LOUPE_OFFSET - size;
    const high = coordinate + LOUPE_OFFSET;
    const position = (before ? low >= 8 : high + size > limit - 8) ? low : high;
    return Math.max(8, Math.min(position, limit - size - 8));
  };
  return createPortal(<div className="ink-eyedropper-layer" data-ink-eyedropper="" role="application" aria-label="画布吸管取色：点击取色，Esc 取消"
    onPointerDown={(event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.button === 2) {
        const swallow = (menu: MouseEvent) => menu.preventDefault();
        window.addEventListener('contextmenu', swallow, { capture: true, once: true });
        window.setTimeout(() => window.removeEventListener('contextmenu', swallow, true), 400);
        return cancel();
      }
      if (pointer.current !== null || event.button !== 0) return;
      if (event.pointerType !== 'touch') return commit(event);
      pointer.current = event.pointerId;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      preview(event);
    }}
    onPointerMove={preview}
    onPointerUp={(event) => {
      event.preventDefault();
      event.stopPropagation();
      if (pointer.current !== event.pointerId) return;
      commit(event);
    }}
    onPointerCancel={(event) => { if (pointer.current === event.pointerId) clear(); }} onLostPointerCapture={cancelPointer}
    onPointerLeave={() => { if (pointer.current === null) clear(); }}
    onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); cancel(); }}
    onWheel={(event) => event.stopPropagation()}>
    <div className="ink-loupe" aria-hidden="true" style={sample ? {
      left: offset(sample.x, LOUPE_SIZE, window.innerWidth, false), top: offset(sample.y, LOUPE_SIZE + 32, window.innerHeight, true),
      ['--loupe-color' as string]: sample.hex, ['--loupe-cell' as string]: `${LOUPE_SIZE / GRID}px`,
    } : { display: 'none' }}>
      <div className="ink-loupe-ring" style={{ width: LOUPE_SIZE, height: LOUPE_SIZE }}>
        <canvas ref={lens} width={GRID} height={GRID} />
        <span className="ink-loupe-center" />
      </div>
      <div className="ink-loupe-hex" style={{ color: sample ? contrastTextColor(sample.hex) : undefined }}>{sample?.hex}</div>
    </div>
  </div>, document.body);
}
