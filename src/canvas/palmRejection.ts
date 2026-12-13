import type { StylusSettings } from '../types/ink';
import type { Point } from './geometry';
import { isPenContact } from './stylusButtons';

type PenEvent = Pick<PointerEvent, 'pointerType' | 'pointerId' | 'type' | 'buttons' | 'button' | 'pressure'>;
type TouchEventPoint = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>;
type TouchSettings = Pick<StylusSettings, 'palmRejection' | 'allowMouseAndTouchDraw'>;

/** Shared by sibling canvas surfaces so a palm on the next page cannot draw there. */
export class PalmRejectionController {
  private readonly pens = new Set<number>();
  private readonly touchCancellations = new Set<() => void>();
  private cooldownUntil = -Infinity;

  constructor(private readonly cooldownMs = 350) {}

  onPenContact(cancelTouch: () => void): () => void {
    this.touchCancellations.add(cancelTouch);
    return () => { this.touchCancellations.delete(cancelTouch); };
  }

  observe(event: PenEvent, now = performance.now()): void {
    if (event.pointerType !== 'pen') return;
    const active = this.pens.has(event.pointerId);
    if (isPenContact(event, active)) {
      if (active) return;
      this.pens.add(event.pointerId);
      for (const cancel of this.touchCancellations) cancel();
    } else if (this.pens.delete(event.pointerId)) {
      this.cooldownUntil = now + this.cooldownMs;
    }
  }

  reset(): void {
    this.pens.clear();
    this.cooldownUntil = -Infinity;
  }

  get penActive(): boolean { return this.pens.size > 0; }

  route(event: Pick<PointerEvent, 'pointerType'>, settings: TouchSettings, now = performance.now()) {
    if (event.pointerType !== 'touch') return 'tool';
    // Freeze the camera under a writing nib. After lift, navigation can resume immediately.
    if (this.penActive) return 'ignore';
    if (now < this.cooldownUntil || settings.palmRejection || !settings.allowMouseAndTouchDraw) return 'navigate';
    return 'tool';
  }
}

/** One gesture per viewport, in CSS pixels. The surviving finger continues without a jump. */
export class TouchNavigation {
  private readonly fingers = new Map<number, Point>();

  get size(): number { return this.fingers.size; }
  has(id: number): boolean { return this.fingers.has(id); }
  end(id: number): boolean { return this.fingers.delete(id); }
  clear(): void { this.fingers.clear(); }

  start({ pointerId, clientX, clientY }: TouchEventPoint): boolean {
    if (this.size >= 2) return false;
    this.fingers.set(pointerId, { x: clientX, y: clientY });
    return true;
  }

  move({ pointerId, clientX, clientY }: TouchEventPoint) {
    const previous = this.fingers.get(pointerId);
    if (!previous) return null;
    const dx = clientX - previous.x;
    const dy = clientY - previous.y;
    this.fingers.set(pointerId, { x: clientX, y: clientY });
    if (this.size === 1) return { kind: 'pan' as const, dx, dy };

    const [first, second] = this.fingers.keys();
    const other = this.fingers.get(first === pointerId ? second : first)!;
    const before = Math.hypot(previous.x - other.x, previous.y - other.y);
    const after = Math.hypot(clientX - other.x, clientY - other.y);
    return {
      kind: 'pinch' as const,
      anchor: { clientX: (previous.x + other.x) / 2, clientY: (previous.y + other.y) / 2 },
      scale: before < 1 || after < 1 ? 1 : after / before,
      dx: dx / 2, dy: dy / 2,
    };
  }
}
