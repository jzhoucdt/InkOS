export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface WorkspaceExpandPayload {
  rect: RectLike;
  title?: string;
  coverDataUrl?: string | null;
  borderRadius?: number;
  sourceKind?: 'card' | 'init-card';
}

export const WORKSPACE_EXPAND_DURATION_MS = 260;
export const WORKSPACE_EXPAND_SAFETY_TIMEOUT_MS = 460;

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false);
}

function isValidRect({ left, top, width, height }: RectLike): boolean {
  return Number.isFinite(left) && Number.isFinite(top) && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

export function computeFlipTransform(from: RectLike, to: RectLike) {
  if (!isValidRect(from) || !isValidRect(to)) return null;
  const translateX = from.left - to.left;
  const translateY = from.top - to.top;
  if (!Number.isFinite(translateX) || !Number.isFinite(translateY)) return null;
  const scaleX = Math.min(1000, Math.max(0.001, from.width / to.width));
  const scaleY = Math.min(1000, Math.max(0.001, from.height / to.height));
  return { translateX, translateY, scaleX, scaleY, transform: `translate3d(${translateX}px, ${translateY}px, 0) scale(${scaleX}, ${scaleY})` };
}

interface WorkspaceExpandTransition extends WorkspaceExpandPayload {
  id: number;
}

let activeTransition: WorkspaceExpandTransition | null = null;
let transitionId = 0;
let safetyTimeout: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function subscribeWorkspaceExpandTransition(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getWorkspaceExpandTransition() {
  return activeTransition;
}

export function clearWorkspaceExpandTransition(id?: number) {
  if (!activeTransition || (id !== undefined && activeTransition.id !== id)) return;
  clearTimeout(safetyTimeout);
  safetyTimeout = undefined;
  activeTransition = null;
  notify();
}

export function triggerWorkspaceExpandTransition(payload: WorkspaceExpandPayload): boolean {
  if (prefersReducedMotion() || !isValidRect(payload.rect)) return false;
  const { left, top, width, height } = payload.rect;
  const id = ++transitionId;
  activeTransition = { ...payload, rect: { left, top, width, height }, id };
  clearTimeout(safetyTimeout);
  safetyTimeout = setTimeout(() => clearWorkspaceExpandTransition(id), WORKSPACE_EXPAND_SAFETY_TIMEOUT_MS);
  notify();
  return true;
}
