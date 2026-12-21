import { getHardwareProfile } from '../../runtime/hardwareProfile';
import { enterWritingFreeze, exitWritingFreeze } from '../../runtime/writingFreeze';

export const SPRINGS = {
  SNAPPY: { omega: 28, zeta: 0.78 }, SLIDE: { omega: 23, zeta: 0.72 }, DRAG: { omega: 36, zeta: 0.88 },
  FLUID: { omega: 16, zeta: 0.62 }, PRESS: { omega: 18, zeta: 0.6 }, HOVER_X: { omega: 17, zeta: 0.42 },
  HOVER_Y: { omega: 12, zeta: 0.34 }, SETTLING: { omega: 11, zeta: 0.88 },
} as const;

export function stepSpring(state: { x: number; v: number }, target: number, omega: number, zeta: number, dt: number): boolean {
  const d = state.x - target;
  if (zeta > 0.9995) {
    const b = state.v + omega * d;
    const e = Math.exp(-omega * dt);
    state.x = target + (d + b * dt) * e;
    state.v = (state.v - omega * b * dt) * e;
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const b = (state.v + zeta * omega * d) / wd;
    const e = Math.exp(-zeta * omega * dt);
    const x = (d * Math.cos(wd * dt) + b * Math.sin(wd * dt)) * e;
    state.x = target + x;
    state.v = e * wd * (b * Math.cos(wd * dt) - d * Math.sin(wd * dt)) - zeta * omega * x;
  }
  const active = Math.abs(state.x - target) >= 0.08 || Math.abs(state.v) >= 0.08;
  if (!active) { state.x = target; state.v = 0; }
  return active;
}

export function stepUnitSpring(state: { x: number; v: number }, target: number, omega: number, zeta: number, dt: number): boolean {
  const d = state.x - target;
  if (zeta > 0.9995) {
    const b = state.v + omega * d;
    const e = Math.exp(-omega * dt);
    state.x = target + (d + b * dt) * e;
    state.v = (state.v - omega * b * dt) * e;
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const b = (state.v + zeta * omega * d) / wd;
    const e = Math.exp(-zeta * omega * dt);
    const x = (d * Math.cos(wd * dt) + b * Math.sin(wd * dt)) * e;
    state.x = target + x;
    state.v = e * wd * (b * Math.cos(wd * dt) - d * Math.sin(wd * dt)) - zeta * omega * x;
  }
  const active = Math.abs(state.x - target) >= 5e-4 || Math.abs(state.v) >= 0.004;
  if (!active) { state.x = target; state.v = 0; }
  return active;
}

export function sdRoundRect(px: number, py: number, hx: number, hy: number, radius: number): number {
  const dx = Math.abs(px) - (hx - radius);
  const dy = Math.abs(py) - (hy - radius);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
}

export interface RefractBucket {
  id: string; width: number; height: number; radius: number; bevel: number; bend: number; blur: number; zoom: number; ringInner?: number;
}
export const REFRACT_BUCKETS: RefractBucket[] = [
  { id: 'lg-refract-lens', width: 32, height: 12, radius: 6, bevel: 4, bend: 3.33, blur: 0.3, zoom: 1.04 },
  { id: 'lg-refract-droplet', width: 24, height: 16, radius: 8, bevel: 6.1, bend: 5.63, blur: 0.2, zoom: 1.08 },
  { id: 'lg-refract-pill-sm', width: 48, height: 16, radius: 8, bevel: 3.6, bend: 2.4, blur: 0.9, zoom: 1 },
  { id: 'lg-refract-pill-lg', width: 80, height: 16, radius: 8, bevel: 3.25, bend: 2.25, blur: 1, zoom: 1 },
  { id: 'lg-refract-orb', width: 24, height: 24, radius: 12, bevel: 7.5, bend: 4.5, blur: 0.4, zoom: 1.04 },
  { id: 'lg-refract-compass', width: 72, height: 72, radius: 36, bevel: 9.27, bend: 4.36, blur: 0.25, zoom: 1, ringInner: 0 },
  { id: 'lg-refract-sidebar', width: 64, height: 128, radius: 5.69, bevel: 5.16, bend: 2.58, blur: 1.2, zoom: 1 },
  { id: 'lg-refract-card', width: 72, height: 40, radius: 5.66, bevel: 4.63, bend: 2.31, blur: 1.2, zoom: 1 },
];

const originalBucketSizes: Record<string, { width: number; height: number }> = {
  'lg-refract-lens': { width: 96, height: 36 },
  'lg-refract-droplet': { width: 64, height: 42 },
  'lg-refract-pill-sm': { width: 160, height: 40 },
  'lg-refract-pill-lg': { width: 320, height: 42 },
  'lg-refract-orb': { width: 64, height: 64 },
  'lg-refract-compass': { width: 264, height: 264 },
  'lg-refract-sidebar': { width: 248, height: 520 },
  'lg-refract-card': { width: 280, height: 150 },
};
const originalBucketScales: Record<string, number> = {
  'lg-refract-lens': 14.08,
  'lg-refract-droplet': 22.05,
  'lg-refract-pill-sm': 8.39,
  'lg-refract-pill-lg': 9.75,
  'lg-refract-orb': 17.47,
  'lg-refract-compass': 22.83,
  'lg-refract-sidebar': 12.52,
  'lg-refract-card': 10.92,
};

export interface DisplacementField { width: number; height: number; scale: number; offsets: Float32Array; dataURL: string | null }
export function computeGlisseDisplacementField(bucket: RefractBucket): DisplacementField {
  const width = Math.max(2, Math.round(bucket.width));
  const height = Math.max(2, Math.round(bucket.height));
  const originalSize = originalBucketSizes[bucket.id];
  const horizontalScale = originalSize ? originalSize.width / width : 1;
  const verticalScale = originalSize ? originalSize.height / height : 1;
  const hx = width / 2 * horizontalScale;
  const hy = height / 2 * verticalScale;
  const radius = Math.min(bucket.radius * horizontalScale, hx, hy);
  const offsets = new Float32Array(width * height * 2);
  let maxHorizontalDisplacement = 0.001;
  let maxVerticalDisplacement = 0.001;
  const sdf = (px: number, py: number) => {
    const outer = sdRoundRect(px, py, hx, hy, radius);
    return bucket.ringInner && bucket.ringInner > 0
      ? Math.max(outer, bucket.ringInner * horizontalScale - Math.hypot(px, py))
      : outer;
  };
  const invZoomPull = bucket.zoom > 1 ? 1 - 1 / bucket.zoom : 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const px = (x + 0.5 - width / 2) * horizontalScale;
    const py = (y + 0.5 - height / 2) * verticalScale;
    const d = sdf(px, py);
    if (d >= 0) continue;
    const gx = sdf(px + 1, py) - d; const gy = sdf(px, py + 1) - d; const glen = Math.hypot(gx, gy) || 1;
    const t = Math.max(0, Math.min(1, -d / (bucket.bevel * horizontalScale)));
    const pull = bucket.bend * horizontalScale * (1 - Math.sqrt(Math.max(0, (2 - t) * t)));
    const aa = Math.min(1, -d / 1.4);
    const ox = (-gx / glen * pull - px * invZoomPull) * aa;
    const oy = (-gy / glen * pull - py * invZoomPull) * aa;
    const i = (y * width + x) * 2; offsets[i] = ox; offsets[i + 1] = oy;
    maxHorizontalDisplacement = Math.max(maxHorizontalDisplacement, Math.abs(ox));
    maxVerticalDisplacement = Math.max(maxVerticalDisplacement, Math.abs(oy));
  }
  const maxDisplacement = Math.max(maxHorizontalDisplacement, maxVerticalDisplacement);
  const computedScale = Math.max(maxDisplacement * 2, 1);
  const scale = originalBucketScales[bucket.id] ?? Number(computedScale.toFixed(2));
  if (originalBucketScales[bucket.id]) {
    const strengthCompensation = scale / computedScale;
    for (let i = 0; i < offsets.length; i += 1) offsets[i] *= strengthCompensation;
  }
  let dataURL: string | null = null;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const image = ctx.createImageData(width, height);
      for (let i = 0; i < width * height; i++) {
        image.data[i * 4] = Math.max(0, Math.min(255, Math.round((offsets[i * 2] / scale + 0.5) * 255)));
        image.data[i * 4 + 1] = Math.max(0, Math.min(255, Math.round((offsets[i * 2 + 1] / scale + 0.5) * 255)));
        image.data[i * 4 + 2] = 128; image.data[i * 4 + 3] = 255;
      }
      ctx.putImageData(image, 0, 0);
      dataURL = canvas.toDataURL('image/png');
    }
  }
  return { width, height, scale, offsets, dataURL };
}

export function createGlisseRefractionMap(options: Omit<RefractBucket, 'id' | 'blur'> & { blur?: number }): DisplacementField {
  return computeGlisseDisplacementField({ id: 'custom', blur: 0, ...options });
}

const displacementFields = new Map<string, DisplacementField>();
function getDisplacementField(bucket: RefractBucket): DisplacementField {
  let field = displacementFields.get(bucket.id);
  if (!field) {
    field = computeGlisseDisplacementField(bucket);
    displacementFields.set(bucket.id, field);
  }
  return field;
}
export function getRefractScales(): Readonly<Record<string, number>> {
  const scales: Record<string, number> = {};
  for (const bucket of REFRACT_BUCKETS) scales[bucket.id] = getDisplacementField(bucket).scale;
  return scales;
}
export function resetRefractionFilterCacheForTest(): void {
  displacementFields.clear();
}
export function mountRefractionFilters(): void {
  const svg = document.getElementById('lg-svg-defs'); if (!svg) return;
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  for (const bucket of REFRACT_BUCKETS) {
    const map = getDisplacementField(bucket);
    if (!map.dataURL) continue;
    const filter = document.createElementNS(defs.namespaceURI, 'filter');
    filter.setAttribute('id', bucket.id); filter.setAttribute('x', '0%'); filter.setAttribute('y', '0%');
    filter.setAttribute('width', '100%'); filter.setAttribute('height', '100%'); filter.setAttribute('color-interpolation-filters', 'sRGB');
    const blur = document.createElementNS(defs.namespaceURI, 'feGaussianBlur');
    blur.setAttribute('in', 'SourceGraphic'); blur.setAttribute('stdDeviation', String(bucket.blur)); blur.setAttribute('result', 'soft');
    const image = document.createElementNS(defs.namespaceURI, 'feImage'); image.setAttribute('href', map.dataURL); image.setAttribute('preserveAspectRatio', 'none'); image.setAttribute('result', 'dispMap');
    const displacement = document.createElementNS(defs.namespaceURI, 'feDisplacementMap');
    displacement.setAttribute('in', 'soft'); displacement.setAttribute('in2', 'dispMap'); displacement.setAttribute('scale', String(map.scale)); displacement.setAttribute('xChannelSelector', 'R'); displacement.setAttribute('yChannelSelector', 'G');
    filter.append(blur, image, displacement); defs.append(filter);
  }
  svg.replaceChildren(defs);
}
function ensureRefractionFiltersMounted(): void {
  if (typeof document === 'undefined') return;
  const svg = document.getElementById('lg-svg-defs');
  if (!svg || svg.childElementCount > 0) return;
  mountRefractionFilters();
}
export type OpticalTier = 'full' | 'specular' | 'satin';
export function detectDefaultTier(): OpticalTier {
  const profile = getHardwareProfile();
  if (profile.tier === 'constrained' || profile.prefersReducedTransparency || profile.softwareRenderer) {
    return 'satin';
  }
  if (profile.engine !== 'chromium') {
    return 'specular';
  }
  return 'full';
}
function applyOpticalTier(tier: OpticalTier): void {
  document.documentElement.dataset.opticalTier = tier;
  telemetry.tier = tier;
  if (tier === 'full') ensureRefractionFiltersMounted();
  emitTelemetry();
}
export function setOpticalTier(tier: OpticalTier, _options: { source?: 'default' | 'user' } = {}): void {
  void _options;
  applyOpticalTier(tier);
}
export function getOpticalTier(): OpticalTier { return (document.documentElement.dataset.opticalTier as OpticalTier) || 'full'; }

export interface GlassTelemetry { lockState: string; tier: OpticalTier; fps: number; frameMs: number; activeRafs: number; blurAreaPct: number; writing: boolean; proximityActive: boolean }
const telemetry: GlassTelemetry = { lockState: 'GLASS_LIVE', tier: 'full', fps: 120, frameMs: 0, activeRafs: 0, blurAreaPct: 0, writing: false, proximityActive: false };
const listeners = new Set<(value: Readonly<GlassTelemetry>) => void>();
function emitTelemetry(): void { listeners.forEach((listener) => listener(telemetry)); }
export function subscribeGlassTelemetry(listener: (value: Readonly<GlassTelemetry>) => void): () => void { listeners.add(listener); listener(telemetry); return () => listeners.delete(listener); }
export function getGlassTelemetry(): Readonly<GlassTelemetry> { return telemetry; }
export function computeBlurCoveragePct(): number {
  const total = (window.innerWidth || 1) * (window.innerHeight || 1);
  const area = [...document.querySelectorAll('.ws-capsule, .compass-root, .pane-tab-strip')].reduce((sum, element) => {
    const rect = element.getBoundingClientRect(); return sum + Math.max(0, rect.width) * Math.max(0, rect.height);
  }, 0);
  telemetry.blurAreaPct = Math.min(25, Number((area / total * 100).toFixed(1))); return telemetry.blurAreaPct;
}
function distToRect(x: number, y: number, rect: DOMRect): number { return Math.hypot(Math.max(rect.left - x, 0, x - rect.right), Math.max(rect.top - y, 0, y - rect.bottom)); }
interface CachedProximityTarget {
  element: HTMLElement;
  rect: DOMRect;
  circle: boolean;
}
let cachedProximityTargets: CachedProximityTarget[] = [];
let interactionFrame: number | undefined;
let pendingProximity: { clientX: number; clientY: number } | null = null;
const scheduleGlassFrame = (callback: FrameRequestCallback): number => typeof requestAnimationFrame === 'function'
  ? requestAnimationFrame(callback)
  : window.setTimeout(() => callback(performance.now()), 16);
const cancelGlassFrame = (frame: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
  else window.clearTimeout(frame);
};
function cacheProximityRects(): void {
  cachedProximityTargets = [...document.querySelectorAll<HTMLElement>('[data-lg-proximity-target], .rpw-root, .compass-root, .ws-capsule')]
    .map((element) => ({ element, rect: element.getBoundingClientRect(), circle: element.matches('.rpw-root, .compass-root') }));
}
function applyProximity(clientX: number, clientY: number): void {
  let active = false;
  cachedProximityTargets.forEach(({ element, rect, circle }) => {
    const near = rect.width > 0 && (circle
      ? Math.hypot(clientX - (rect.left + rect.width / 2), clientY - (rect.top + rect.height / 2)) < Math.max(rect.width, rect.height) / 2 + 44
      : distToRect(clientX, clientY, rect) < 44);
    element.classList.toggle('is-proximity-faded', near); active ||= near;
  });
  telemetry.proximityActive = active;
}
export function updateProximity(clientX: number, clientY: number): void {
  if (!telemetry.writing || unlockTimer !== undefined || !cachedProximityTargets.length) return;
  pendingProximity = { clientX, clientY };
  requestInteractionFrame();
}
function cancelInteractionFrame(): void {
  if (interactionFrame !== undefined) cancelGlassFrame(interactionFrame);
  interactionFrame = undefined;
  pendingProximity = null;
}
export function clearProximity(): void {
  cancelInteractionFrame();
  const targets = cachedProximityTargets.length
    ? cachedProximityTargets.map(({ element }) => element)
    : [...document.querySelectorAll<HTMLElement>('.is-proximity-faded')];
  targets.forEach((element) => element.classList.remove('is-proximity-faded'));
  telemetry.proximityActive = false;
}
let unlockTimer: ReturnType<typeof setTimeout> | undefined;
let motionUnlockTimer: ReturnType<typeof setTimeout> | undefined;
let motionActive = false;
const MOTION_RELEASE_MS = 210;
function requestInteractionFrame(): void {
  if (interactionFrame !== undefined || !pendingProximity) return;
  interactionFrame = scheduleGlassFrame(() => {
    interactionFrame = undefined;
    const next = pendingProximity;
    pendingProximity = null;
    if (next) applyProximity(next.clientX, next.clientY);
  });
}
export function enterMotionLock(): void {
  clearTimeout(motionUnlockTimer);
  motionUnlockTimer = undefined;
  if (motionActive) return;
  motionActive = true;
  document.documentElement.dataset.glassMotion = 'active';
}
export function pulseGlassMotion(): void {
  enterMotionLock();
  if (!telemetry.writing || unlockTimer !== undefined) exitMotionLock();
}
export function exitMotionLock(): void {
  clearTimeout(motionUnlockTimer);
  motionUnlockTimer = setTimeout(() => {
    motionActive = false;
    delete document.documentElement.dataset.glassMotion;
    motionUnlockTimer = undefined;
    cancelInteractionFrame();
  }, MOTION_RELEASE_MS);
}
export function enterWritingLock(clientX?: number, clientY?: number): void {
  enterWritingFreeze();
  clearTimeout(unlockTimer);
  unlockTimer = undefined;
  enterMotionLock();
  if (!telemetry.writing || cachedProximityTargets.some(({ element }) => !element.isConnected)) {
    cacheProximityRects();
    window.addEventListener('resize', cacheProximityRects);
  }
  telemetry.writing = true; telemetry.lockState = 'GLASS_INK_LOCK'; document.documentElement.dataset.inkLock = 'writing';
  if (Number.isFinite(clientX) && Number.isFinite(clientY)) updateProximity(clientX as number, clientY as number);
  emitTelemetry();
}
let lastFrame = 0; const frameSamples: number[] = [];
export function recordInkFrame(now: number, clientX?: number, clientY?: number): void {
  if (Number.isFinite(clientX) && Number.isFinite(clientY)) updateProximity(clientX as number, clientY as number);
  if (lastFrame && now > lastFrame) { frameSamples.push(now - lastFrame); if (frameSamples.length > 24) frameSamples.shift(); const avg = frameSamples.reduce((a, b) => a + b, 0) / frameSamples.length; telemetry.frameMs = Number(avg.toFixed(1)); telemetry.fps = Math.min(240, Math.round(1000 / avg)); }
  lastFrame = now; emitTelemetry();
}
export function exitWritingLock(): void {
  if (!telemetry.writing || unlockTimer !== undefined) return;
  exitWritingFreeze();
  cancelInteractionFrame();
  exitMotionLock();
  unlockTimer = setTimeout(() => {
    unlockTimer = undefined;
    telemetry.writing = false;
    telemetry.lockState = 'GLASS_LIVE';
    telemetry.activeRafs = 0;
    telemetry.frameMs = 0;
    lastFrame = 0;
    frameSamples.length = 0;
    delete document.documentElement.dataset.inkLock;
    window.removeEventListener('resize', cacheProximityRects);
    clearProximity();
    cachedProximityTargets = [];
    computeBlurCoveragePct();
    emitTelemetry();
  }, 200);
}
export function installGlassMotionListeners(): () => void {
  const onScroll = (event: Event) => {
    const target = event.target;
    if (target instanceof Element && target.closest('.pdf-scroll')) pulseGlassMotion();
  };
  const onWheel = (event: WheelEvent) => {
    if (event.target instanceof Element && event.target.closest('.pdf-scroll, .ink-canvas')) pulseGlassMotion();
  };
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('wheel', onWheel, { capture: true, passive: true });
  return () => {
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('wheel', onWheel, true);
  };
}
export function installKeyboardFocusGuard(): () => void {
  const key = (event: KeyboardEvent) => { if (event.key === 'Tab' || event.key.startsWith('Arrow')) document.documentElement.classList.add('is-kbd-nav'); };
  const pointer = () => document.documentElement.classList.remove('is-kbd-nav');
  window.addEventListener('keydown', key, true); window.addEventListener('pointerdown', pointer, true);
  return () => { window.removeEventListener('keydown', key, true); window.removeEventListener('pointerdown', pointer, true); document.documentElement.classList.remove('is-kbd-nav'); };
}
export function installCursorLight(): () => void {
  const move = (event: PointerEvent) => {
    if (telemetry.writing || !(event.target instanceof Element)) return;
    const host = event.target.closest<HTMLElement>('.lg-control, .lg-lens, .lg-btn-prominent, .lg-sel-lens'); if (!host) return;
    const rect = host.getBoundingClientRect(); if (!rect.width || !rect.height) return;
    host.style.setProperty('--mx', `${((event.clientX - rect.left) / rect.width * 100).toFixed(1)}%`); host.style.setProperty('--my', `${((event.clientY - rect.top) / rect.height * 100).toFixed(1)}%`);
  };
  window.addEventListener('pointermove', move, { passive: true }); return () => window.removeEventListener('pointermove', move);
}
export function measureRelativeBox(container: HTMLElement, target: HTMLElement): { x: number; y: number; w: number; h: number } {
  let x = 0; let y = 0; let current: HTMLElement | null = target;
  while (current && current !== container && current !== document.body) { x += current.offsetLeft; y += current.offsetTop; current = current.offsetParent as HTMLElement | null; }
  if (current === container) return { x, y, w: target.offsetWidth, h: target.offsetHeight };
  const outer = container.getBoundingClientRect(); const inner = target.getBoundingClientRect();
  const sx = container.offsetWidth ? outer.width / container.offsetWidth : 1; const sy = container.offsetHeight ? outer.height / container.offsetHeight : 1;
  return { x: (inner.left - outer.left) / sx + container.scrollLeft, y: (inner.top - outer.top) / sy + container.scrollTop, w: inner.width / sx, h: inner.height / sy };
}
export function mountSpringLens(container: HTMLElement, options: {
  lensSelector?: string;
  activeSelector?: string;
  itemSelector?: string;
  axis?: 'x' | 'y';
  trackPointer?: boolean;
  onDragSelect?: (itemEl: HTMLElement) => void;
} = {}) {
  const lens = container.querySelector<HTMLElement>(options.lensSelector || ':scope > .lg-seg, :scope > .lg-sel-lens, :scope > .lg-segmented-lens');
  if (!lens) return null;
  const axis = options.axis || 'x';
  const trackPointer = options.trackPointer !== false;
  const position = { x: { x: 0, v: 0 }, y: { x: 0, v: 0 }, w: { x: 0, v: 0 }, h: { x: 0, v: 0 } };
  let target: { x: number; y: number; w: number; h: number } | null = null;
  let frame = 0;
  let lastTime = 0;
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let dragging = false;
  let pressed = false;
  let pointerId: number | null = null;
  let pointerStart = { x: 0, y: 0 };
  let lastDragItem: HTMLElement | null = null;
  let suppressClick = false;
  const activeSelector = options.activeSelector || '[aria-pressed="true"], [aria-checked="true"], [aria-current="page"], .is-active';
  const getActive = () => container.querySelector<HTMLElement>(activeSelector);
  const getItems = () => [...container.querySelectorAll<HTMLElement>(options.itemSelector || 'button:not(:disabled)')];
  const setOpen = (open: boolean) => lens.classList.toggle('is-liquid-open', open);
  const cancelFrame = () => { if (frame) cancelAnimationFrame(frame); frame = 0; };
  const prefersReducedMotion = () => getHardwareProfile().prefersReducedMotion;
  const snapTo = (box: { x: number; y: number; w: number; h: number }) => {
    for (const key of ['x', 'y', 'w', 'h'] as const) { position[key].x = box[key]; position[key].v = 0; }
    cancelFrame();
    lastTime = 0;
    lens.style.width = `${box.w}px`;
    lens.style.height = `${box.h}px`;
    lens.style.transform = `translate3d(${box.x}px, ${box.y}px, 0)`;
    setOpen(false);
  };
  const paint = (now: number) => {
    frame = 0;
    if (!target) return;
    const active = getActive();
    if (active && !dragging) target = measureRelativeBox(container, active);
    if (prefersReducedMotion()) {
      snapTo(target);
      return;
    }
    const dt = lastTime ? Math.min(0.04, Math.max(0.004, (now - lastTime) / 1000)) : 1 / 60;
    lastTime = now;
    const omega = dragging ? SPRINGS.DRAG.omega : pressed ? SPRINGS.PRESS.omega : SPRINGS.SLIDE.omega;
    const zeta = dragging ? SPRINGS.DRAG.zeta : pressed ? SPRINGS.PRESS.zeta : SPRINGS.SLIDE.zeta;
    const travelW = axis === 'x' ? 0.12 : 0.32;
    const travelH = axis === 'x' ? 0.32 : 0.12;
    const next = {
      x: stepSpring(position.x, target.x, omega, zeta, dt),
      y: stepSpring(position.y, target.y, omega, zeta, dt),
      w: stepSpring(position.w, target.w * (dragging ? 1 + travelW : pressed ? 1.04 : 1), omega, zeta, dt),
      h: stepSpring(position.h, target.h * (dragging ? 1 + travelH : pressed ? 1.04 : 1), omega, zeta, dt),
    };
    lens.style.width = `${position.w.x}px`;
    lens.style.height = `${position.h.x}px`;
    lens.style.transform = `translate3d(${position.x.x}px, ${position.y.x}px, 0)`;
    const moving = next.x || next.y || next.w || next.h;
    if (moving) {
      setOpen(true);
      frame = requestAnimationFrame(paint);
    } else {
      lastTime = 0;
      if (!dragging && !pressed) setOpen(false);
    }
  };
  const sync = (animate = true) => {
    const active = getActive();
    if (!active) return;
    target = measureRelativeBox(container, active);
    if (!animate || prefersReducedMotion()) {
      snapTo(target);
    } else if (!frame) frame = requestAnimationFrame(paint);
  };
  const setLiquidPreview = (open: boolean) => setOpen(open);
  const onClick = () => sync(true);
  const itemAt = (x: number, y: number) => getItems().find((item) => {
    if (item.matches(':disabled,[aria-disabled="true"]')) return false;
    const rect = item.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  });
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    const item = (event.target.closest<HTMLElement>(activeSelector) || event.target.closest<HTMLElement>('button'));
    if (!item || !container.contains(item) || item.matches(':disabled,[aria-disabled="true"]')) return;
    pointerId = event.pointerId;
    pointerStart = { x: event.clientX, y: event.clientY };
    lastDragItem = null;
    dragging = false;
    pressed = true;
    suppressClick = false;
    if (prefersReducedMotion()) {
      const box = measureRelativeBox(container, item);
      target = box;
      snapTo(box);
      return;
    }
    setOpen(true);
    if (!frame) frame = requestAnimationFrame(paint);
    pressTimer = setTimeout(() => { if (pointerId !== null) setOpen(true); }, 90);
  };
  const onPointerMove = (event: PointerEvent) => {
    if (pointerId !== event.pointerId) return;
    const item = itemAt(event.clientX, event.clientY);
    if (!item) return;
    if (!dragging && Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 7) {
      dragging = true;
      suppressClick = true;
      if (pressTimer) clearTimeout(pressTimer);
      if (!prefersReducedMotion()) setOpen(true);
    }
    if (!dragging) return;
    const box = measureRelativeBox(container, item);
    target = box;
    if (lastDragItem !== item) options.onDragSelect?.(item);
    lastDragItem = item;
    if (prefersReducedMotion()) {
      snapTo(box);
    } else if (!frame) frame = requestAnimationFrame(paint);
  };
  const onPointerUp = (event: PointerEvent) => {
    if (pointerId !== event.pointerId) return;
    if (pressTimer) clearTimeout(pressTimer);
    pointerId = null;
    pressed = false;
    if (dragging) {
      dragging = false;
      sync(true);
      setTimeout(() => { suppressClick = false; }, 0);
    } else {
      setTimeout(() => setOpen(false), 120);
    }
  };
  const onClickCapture = (event: MouseEvent) => { if (suppressClick) { event.preventDefault(); event.stopPropagation(); } };
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => sync(true)) : null;
  const mutations = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => sync(true)) : null;
  observer?.observe(container);
  mutations?.observe(container, { subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-checked', 'aria-current', 'data-active', 'disabled'] });
  container.addEventListener('click', onClick);
  if (trackPointer) {
    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('click', onClickCapture, true);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  }
  sync(false);
  return {
    sync,
    setLiquidPreview,
    destroy() {
      cancelFrame();
      if (pressTimer) clearTimeout(pressTimer);
      observer?.disconnect();
      mutations?.disconnect();
      container.removeEventListener('click', onClick);
      if (trackPointer) {
        container.removeEventListener('pointerdown', onPointerDown);
        container.removeEventListener('click', onClickCapture, true);
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      }
      setOpen(false);
    },
  };
}
