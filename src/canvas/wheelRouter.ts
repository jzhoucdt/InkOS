import type { WheelZoomSensitivity } from '../types/ink';

export const ROUTED_WHEEL_EVENT = 'inkos:routed-wheel';

export type WheelInput = Pick<WheelEvent,
  'deltaX' | 'deltaY' | 'deltaMode' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'clientX' | 'clientY'>;

interface PointerPosition { x: number; y: number; time: number }

export interface PenWheelState {
  lastPenHover: PointerPosition | null;
  lastMouseMove: PointerPosition | null;
}

const wheelZones = [
  ['color-wheel', '[data-wheel-zone="color-wheel"]'],
  ['pen-wheel', '[data-wheel-zone="pen-wheel"]'],
  ['pdf-viewport', '.pdf-viewport'],
  ['ink-canvas', '.ink-canvas[data-target-id]'],
] as const;
const penWheelControls = '[data-wheel-slot], [data-hub-zone], .rpw-orb';

function findWheelZone(target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  for (const [kind, selector] of wheelZones) {
    const element = target.closest(selector);
    if (element) return { kind, element };
  }
  return null;
}

export function classifyWheelZone(target: EventTarget | null): typeof wheelZones[number][0] | null {
  return findWheelZone(target)?.kind ?? null;
}

export function normalizeWheelDelta(delta: number, deltaMode: number, pagePx = 240): number {
  return delta * (deltaMode === 1 ? 16 : deltaMode === 2 ? pagePx : 1);
}

const wheelZoomFactors: Record<WheelZoomSensitivity, number> = {
  fine: 0.00042,
  normal: 0.0007,
  fast: 0.0012,
};

export function computeWheelZoomScale(deltaY: number, sensitivity: WheelZoomSensitivity = 'normal', clampPx = 400): number {
  if (!Number.isFinite(deltaY)) return 1;
  const clamped = Math.max(-clampPx, Math.min(clampPx, deltaY));
  return Math.exp(-clamped * (wheelZoomFactors[sensitivity] ?? wheelZoomFactors.normal));
}

let pendingSelectionWheelEdit: (() => void) | undefined;

export function flushSelectionWheelEdit(except?: () => void): void {
  if (pendingSelectionWheelEdit !== except) pendingSelectionWheelEdit?.();
}

export function beginSelectionWheelEdit(flush: () => void): void {
  flushSelectionWheelEdit(flush);
  pendingSelectionWheelEdit = flush;
}

export function endSelectionWheelEdit(flush: () => void): void {
  if (pendingSelectionWheelEdit === flush) pendingSelectionWheelEdit = undefined;
}

export type IntentZoneId = 'Z1' | 'Z2' | 'Z3' | 'Z4' | 'Z5' | 'Z6' | 'Z7' | 'Z8' | 'Z9' | 'Z10';

export interface IntentZone {
  id: IntentZoneId;
  label: string;
  selector: string;
  dwellMs: number;
  maxVelocityPx: number;
}

export const INTENT_ZONES: readonly IntentZone[] = [
  { id: 'Z8', label: '色扇', selector: '[data-wheel-zone="color-wheel"], .rpw-orb', dwellMs: 0, maxVelocityPx: Infinity },
  { id: 'Z7', label: '笔轮属性', selector: '[data-hub-zone]', dwellMs: 0, maxVelocityPx: Infinity },
  { id: 'Z6', label: '笔轮槽位', selector: '[data-wheel-slot], [data-wheel-zone="pen-wheel"]', dwellMs: 0, maxVelocityPx: Infinity },
  { id: 'Z10', label: '时光机与图层', selector: '[data-wheel-zone="time-machine"], [data-wheel-zone="layer-panel"], .tm-timeline, [data-layer-id]', dwellMs: 0, maxVelocityPx: Infinity },
  { id: 'Z9', label: '空间链接与遮挡胶带', selector: '[data-spatial-link-badge], [data-wheel-zone="mask-tape"]', dwellMs: 100, maxVelocityPx: Infinity },
  { id: 'Z5', label: '分屏中缝', selector: '[data-wheel-zone="split-divider"], .dock-resizer, .study-dock-divider', dwellMs: 120, maxVelocityPx: 2 },
  { id: 'Z4', label: 'PDF 页边距', selector: '[data-wheel-zone="pdf-margin"], .pdf-margin-handle', dwellMs: 120, maxVelocityPx: 2 },
  { id: 'Z2', label: '选区与笔画', selector: '[data-wheel-zone="selection"], .ink-selection-interior, .ink-selection-box', dwellMs: 0, maxVelocityPx: Infinity },
  { id: 'Z3', label: '文档正文', selector: '.pdf-viewport, .docx-viewport', dwellMs: 0, maxVelocityPx: Infinity },
  { id: 'Z1', label: '画布', selector: '.ink-canvas[data-target-id]', dwellMs: 0, maxVelocityPx: Infinity },
];

export interface DialIntentInput {
  target: EventTarget | null;
  velocityPxPerFrame?: number;
  dwellMs?: number;
  hasSelection?: boolean;
  barrel1?: boolean;
  shiftKey?: boolean;
}

export interface DialIntentResult {
  zone: IntentZone | null;
  zoneId: IntentZoneId | null;
  allowed: boolean;
  reason: 'immediate' | 'dwell' | 'velocity' | 'selection' | 'modifier' | 'unknown';
}

export function classifyIntentZone(target: EventTarget | null): IntentZone | null {
  if (!(target instanceof Element)) return null;
  for (const zone of INTENT_ZONES) {
    if (target.closest(zone.selector)) return zone;
  }
  return null;
}

export function evaluateDialIntent(input: DialIntentInput): DialIntentResult {
  const zone = classifyIntentZone(input.target);
  if (!zone) return { zone: null, zoneId: null, allowed: false, reason: 'unknown' };
  if (zone.id === 'Z2' && input.hasSelection) return { zone, zoneId: zone.id, allowed: true, reason: 'selection' };
  if (zone.id === 'Z2') {
    if ((input.dwellMs ?? 0) < 250) return { zone, zoneId: zone.id, allowed: false, reason: 'dwell' };
    if (!input.barrel1) return { zone, zoneId: zone.id, allowed: false, reason: 'modifier' };
    return { zone, zoneId: zone.id, allowed: true, reason: 'selection' };
  }
  const velocity = input.velocityPxPerFrame ?? 0;
  if (velocity >= zone.maxVelocityPx) return { zone, zoneId: zone.id, allowed: false, reason: 'velocity' };
  if ((input.dwellMs ?? 0) < zone.dwellMs) return { zone, zoneId: zone.id, allowed: false, reason: 'dwell' };
  return { zone, zoneId: zone.id, allowed: true, reason: zone.dwellMs ? 'dwell' : 'immediate' };
}

type HitTest = (x: number, y: number) => Element | null;
type PointerObservation = Pick<PointerEvent, 'type' | 'pointerType' | 'clientX' | 'clientY' | 'timeStamp'> &
  Partial<Pick<PointerEvent, 'pressure' | 'buttons' | 'pointerId'>>;

function isPenContact(event: PointerObservation): boolean {
  if (event.pointerType !== 'pen') return false;
  return event.type === 'pointerdown' || (event.buttons !== undefined && (event.buttons & 1) !== 0) ||
    (event.pressure !== undefined && event.pressure > 0 && event.pressure !== 0.5);
}

export function resolveWheelTarget(event: Pick<WheelEvent, 'target'>, state: PenWheelState,
  hitTest: HitTest = (x, y) => document.elementFromPoint(x, y)): EventTarget | null {
  const pen = state.lastPenHover;
  if (pen && (!state.lastMouseMove || pen.time > state.lastMouseMove.time)) {
    return hitTest(pen.x, pen.y) ?? event.target;
  }
  return event.target;
}

function dispatchRoutedWheel(target: Element, event: WheelEvent, pen: PointerPosition): boolean {
  return target.dispatchEvent(new CustomEvent<WheelInput>(ROUTED_WHEEL_EVENT, {
    bubbles: true, cancelable: true,
    detail: { deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode,
      ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey,
      clientX: pen.x, clientY: pen.y },
  }));
}

export function createPenWheelRouter(hitTest?: HitTest) {
  const state: PenWheelState = { lastPenHover: null, lastMouseMove: null };
  const sampleX = new Float64Array(4);
  const sampleY = new Float64Array(4);
  const sampleTime = new Float64Array(4);
  let sampleCount = 0;
  let sampleIndex = 0;
  let dwellTarget: Element | null = null;
  let dwellStart = 0;
  let lastDwellX = 0;
  let lastDwellY = 0;
  let penInContact = false;
  let penBarrel1Active = false;
  let activeTouchCount = 0;
  const activeTouches = new Set<number>();
  let lastVelocity = 0;

  const velocity = () => {
    if (sampleCount < 2) return 0;
    const firstIndex = (sampleIndex - sampleCount + 4) % 4;
    const lastIndex = (sampleIndex + 3) % 4;
    const elapsed = Math.max(1, sampleTime[lastIndex] - sampleTime[firstIndex]);
    return Math.hypot(sampleX[lastIndex] - sampleX[firstIndex], sampleY[lastIndex] - sampleY[firstIndex]) / elapsed * 16.67;
  };

  const observePointer = (event: PointerObservation): void => {
    const { clientX: x, clientY: y, timeStamp: time } = event;
    if (event.pointerType === 'pen') {
      if (event.type === 'pointerup' || event.type === 'pointercancel') {
        penInContact = false;
        penBarrel1Active = false;
        if (Number.isFinite(x) && Number.isFinite(y)) state.lastPenHover = { x, y, time };
        dwellTarget = null;
        dwellStart = time;
        sampleCount = 0;
        lastVelocity = 0;
      } else {
        if (isPenContact(event)) penInContact = true;
        if (event.buttons !== undefined) penBarrel1Active = (event.buttons & 2) !== 0;
      }
    } else if (event.pointerType === 'touch') {
      const id = event.pointerId ?? -1;
      if (event.type === 'pointerdown') activeTouches.add(id);
      if (event.type === 'pointerup' || event.type === 'pointercancel') activeTouches.delete(id);
      activeTouchCount = activeTouches.size;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (event.pointerType === 'pen') {
      if (event.type === 'pointermove') {
        state.lastPenHover = { x, y, time };
        if (penInContact) {
          dwellTarget = null;
          dwellStart = time;
          return;
        }
        sampleX[sampleIndex] = x;
        sampleY[sampleIndex] = y;
        sampleTime[sampleIndex] = time;
        sampleIndex = (sampleIndex + 1) % 4;
        sampleCount = Math.min(sampleCount + 1, 4);
        lastVelocity = velocity();
        const target = hitTest?.(x, y) ?? (typeof document !== 'undefined' ? document.elementFromPoint(x, y) : null);
        const targetZone = classifyIntentZone(target);
        const zoneTarget = target instanceof Element && targetZone ? target.closest(targetZone.selector) : target;
        if (zoneTarget !== dwellTarget || Math.hypot(x - lastDwellX, y - lastDwellY) > 6) {
          dwellTarget = zoneTarget;
          dwellStart = time;
          lastDwellX = x;
          lastDwellY = y;
        }
      }
    } else if (event.pointerType === 'mouse' && event.type === 'pointermove') {
      const last = state.lastMouseMove;
      if (!last || Math.hypot(x - last.x, y - last.y) > 2) state.lastMouseMove = { x, y, time };
    }
  };

  const route = (event: WheelEvent): boolean => {
    if (penInContact || activeTouchCount >= 2) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return true;
    }
    if (event.defaultPrevented) return false;
    if (event.ctrlKey && event.target instanceof Element && event.target.closest('.pdf-thumbnail-scroll')) return false;
    const target = resolveWheelTarget(event, state, hitTest);
    if (!(target instanceof Element)) return false;
    const zone = classifyIntentZone(target);
    if (zone) {
      const dwellMs = Math.max(0, event.timeStamp - dwellStart);
      const intent = evaluateDialIntent({ target, velocityPxPerFrame: lastVelocity, dwellMs,
        hasSelection: target.matches('[data-wheel-zone="selection"], .ink-selection-interior, .ink-selection-box') ||
          Boolean(target.closest('[data-selection-active="true"]')),
        barrel1: penBarrel1Active || event.shiftKey, shiftKey: event.shiftKey });
      if (!intent.allowed) return false;
    }
    const pen = state.lastPenHover;
    if (!pen) return false;
    if (target === event.target) {
      // Margin and divider controls consume only pen input admitted by their intent guards.
      if (zone?.id !== 'Z4' && zone?.id !== 'Z5') return false;
      if (state.lastMouseMove && pen.time <= state.lastMouseMove.time) return false;
      if (dispatchRoutedWheel(target, event, pen)) return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    const legacyZone = findWheelZone(target);
    if (!legacyZone && !zone) return false;
    if (legacyZone && legacyZone.element === findWheelZone(event.target)?.element && event.target instanceof Element) {
      const selector = legacyZone.kind === 'pdf-viewport' ? '.ink-canvas[data-target-id]' :
        legacyZone.kind === 'pen-wheel' ? penWheelControls : null;
      if (!selector || target.closest(selector) === event.target.closest(selector)) return false;
    }
    event.preventDefault();
    event.stopPropagation();
    dispatchRoutedWheel(target, event, pen);
    return true;
  };

  return {
    observePointer,
    route,
    getState: () => ({ ...state, penInContact, activeTouchCount, velocityPxPerFrame: lastVelocity,
      dwellMs: Math.max(0, (state.lastPenHover?.time ?? 0) - dwellStart) }),
  };
}

let uninstall: (() => void) | undefined;

export function installGlobalWheelRouter(): () => void {
  if (uninstall) return uninstall;
  const router = createPenWheelRouter();
  const pointerEvents = ['pointermove', 'pointerdown', 'pointerup', 'pointercancel', 'pointerenter'] as const;
  for (const type of pointerEvents) window.addEventListener(type, router.observePointer, true);
  window.addEventListener('wheel', router.route, { capture: true, passive: false });
  uninstall = () => {
    for (const type of pointerEvents) window.removeEventListener(type, router.observePointer, true);
    window.removeEventListener('wheel', router.route, true);
    uninstall = undefined;
  };
  return uninstall;
}
