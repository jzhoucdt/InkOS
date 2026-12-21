import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { ROUTED_WHEEL_EVENT, type WheelInput } from '../canvas/wheelRouter';
import { resizeSplit, type DockNode, type DockSplitNode, type DockTabGroupNode } from '../store/dockLayout';
import { LiquidSurface } from '../ui/glass/LiquidSurface';

const splitDetents = [33, 50, 67];
const detentTolerance = 1e-6;

interface Frame {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Divider {
  split: DockSplitNode;
  index: number;
  frame: Frame;
  extent: number;
}

function layoutFrames(root: DockNode) {
  const groups: { group: DockTabGroupNode; frame: Frame; isLowerPane: boolean }[] = [];
  const dividers: Divider[] = [];

  function visit(node: DockNode, frame: Frame, isLowerPane: boolean) {
    if (node.type === 'group') {
      groups.push({ group: node, frame, isLowerPane });
      return;
    }
    const horizontal = node.direction === 'horizontal';
    const extent = horizontal ? frame.width : frame.height;
    let offset = horizontal ? frame.left : frame.top;
    node.children.forEach((child, index) => {
      const size = (node.sizes[index] / 100) * extent;
      visit(child, horizontal ? { ...frame, left: offset, width: size } : { ...frame, top: offset, height: size },
        isLowerPane || (!horizontal && index > 0));
      offset += size;
      if (index < node.children.length - 1) {
        dividers.push({
          split: node, index, extent,
          frame: horizontal ? { ...frame, left: offset, width: 0 } : { ...frame, top: offset, height: 0 },
        });
      }
    });
  }

  visit(root, { left: 0, top: 0, width: 100, height: 100 }, false);
  return { groups, dividers };
}

function frameStyle({ left, top, width, height }: Frame): CSSProperties {
  return { left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` };
}

interface ResizeDrag {
  pointerId: number;
  split: DockSplitNode;
  index: number;
  start: number;
  extent: number;
  sizes: number[];
}

function resizedSizes(split: DockSplitNode, index: number, delta: number) {
  const sizes = split.sizes.slice();
  sizes[index] += delta;
  sizes[index + 1] -= delta;
  const next = resizeSplit(split, split.id, index, sizes);
  return next.type === 'split' ? next.sizes : split.sizes;
}

function pairPercentages(sizes: number[], index: number) {
  const left = sizes[index] / (sizes[index] + sizes[index + 1]) * 100;
  return [left, 100 - left] as const;
}

function replaceSplitSizes(node: DockNode, splitId: string, sizes: number[]): DockNode {
  if (node.type === 'group') return node;
  if (node.id === splitId) return { ...node, sizes };
  const children = node.children.map((child) => replaceSplitSizes(child, splitId, sizes));
  return children.some((child, index) => child !== node.children[index]) ? { ...node, children } : node;
}

interface DockViewportProps {
  root: DockNode;
  preset?: string;
  layoutReadOnly?: boolean;
  renderGroup(group: DockTabGroupNode, isLowerPane: boolean): ReactNode;
  onResize(splitId: string, dividerIndex: number, sizes: number[]): void;
}

/**
 * Geometry follows the recursive split tree. Group frames share a stable parent so a
 * neighboring split or collapse never reparents and remounts an existing document view.
 */
export const DockViewport = memo(function DockViewport({ root, preset, layoutReadOnly = false, renderGroup, onResize }: DockViewportProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<ResizeDrag | null>(null);
  const frameRequest = useRef(0);
  const equalizeTimer = useRef<number | undefined>(undefined);
  const dialTimer = useRef<number | undefined>(undefined);
  const pendingDialSizes = useRef(new WeakMap<DockSplitNode, number[]>());
  const [live, setLive] = useState<ResizeDrag | null>(null);
  const [equalizing, setEqualizing] = useState(false);
  const [dialCoupled, setDialCoupled] = useState<string | null>(null);
  const layout = useMemo(() => layoutFrames(root), [root]);
  const { groups, dividers } = useMemo(() => live ? layoutFrames(replaceSplitSizes(root, live.split.id, live.sizes)) : layout,
    [layout, live, root]);
  const groupViews = useMemo(() => new Map(layout.groups.map(({ group, isLowerPane }) => [group.id, renderGroup(group, isLowerPane)])),
    [layout, renderGroup]);

  useLayoutEffect(() => () => {
    cancelAnimationFrame(frameRequest.current);
    window.clearTimeout(equalizeTimer.current);
    window.clearTimeout(dialTimer.current);
  }, []);

  function pointerStart(event: PointerEvent<HTMLDivElement>, { split, index, extent }: Divider) {
    if (event.button !== 0 || drag.current) return;
    const viewportBounds = viewport.current?.getBoundingClientRect();
    const horizontal = split.direction === 'horizontal';
    const pixels = (horizontal ? viewportBounds?.width : viewportBounds?.height) ?? 0;
    if (pixels <= 0 || extent <= 0) return;
    event.preventDefault();
    window.clearTimeout(equalizeTimer.current);
    setEqualizing(false);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = {
      pointerId: event.pointerId, split, index, extent: pixels * extent / 100, sizes: split.sizes,
      start: horizontal ? event.clientX : event.clientY,
    };
    setLive({ ...drag.current });
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const coordinate = current.split.direction === 'horizontal' ? event.clientX : event.clientY;
    current.sizes = resizedSizes(current.split, current.index, (coordinate - current.start) / current.extent * 100);
    if (frameRequest.current) return;
    frameRequest.current = requestAnimationFrame(() => {
      frameRequest.current = 0;
      if (drag.current) setLive({ ...drag.current });
    });
  }

  function finish(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    cancelAnimationFrame(frameRequest.current);
    frameRequest.current = 0;
    setLive(null);
    if (commit && current.sizes !== current.split.sizes) onResize(current.split.id, current.index, current.sizes);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function resizeWithKey(event: KeyboardEvent<HTMLDivElement>, { split, index }: Divider) {
    const horizontal = split.direction === 'horizontal';
    const sign = event.key === (horizontal ? 'ArrowLeft' : 'ArrowUp') ? -1 :
      event.key === (horizontal ? 'ArrowRight' : 'ArrowDown') ? 1 : 0;
    if (!sign) return;
    event.preventDefault();
    onResize(split.id, index, resizedSizes(split, index, sign * 3));
  }

  function equalize({ split, index }: Divider) {
    if (drag.current) return;
    const sizes = resizedSizes(split, index, (split.sizes[index + 1] - split.sizes[index]) / 2);
    if (sizes === split.sizes) return;
    setEqualizing(true);
    window.clearTimeout(equalizeTimer.current);
    equalizeTimer.current = window.setTimeout(() => setEqualizing(false), 300);
    onResize(split.id, index, sizes);
  }

  function resizeWithDial(event: Event, input: WheelInput, { split, index }: Divider) {
    const direction = Math.sign(input.deltaY || input.deltaX || 0);
    if (!direction || drag.current) return;
    event.preventDefault();
    event.stopPropagation();
    const sizes = pendingDialSizes.current.get(split) ?? split.sizes;
    const [percent] = pairPercentages(sizes, index);
    const detent = direction > 0
      ? splitDetents.find((value) => value > percent + detentTolerance)
      : splitDetents.filter((value) => value < percent - detentTolerance).at(-1);
    const desired = input.shiftKey ? percent + direction * 2 : detent ?? percent;
    const pairSize = sizes[index] + sizes[index + 1];
    const next = resizedSizes({ ...split, sizes }, index, (desired - percent) / 100 * pairSize);
    if (next !== sizes) {
      pendingDialSizes.current.set(split, next);
      onResize(split.id, index, next);
    }
    setDialCoupled(`${split.id}:${index}`);
    window.clearTimeout(dialTimer.current);
    dialTimer.current = window.setTimeout(() => setDialCoupled(null), 420);
  }

  function bindDial(element: HTMLDivElement | null, divider: Divider) {
    if (!element) return;
    const routedWheel = (event: Event) => {
      const input = (event as CustomEvent<WheelInput>).detail;
      if (input) resizeWithDial(event, input, divider);
    };
    element.addEventListener(ROUTED_WHEEL_EVENT, routedWheel);
    return () => element.removeEventListener(ROUTED_WHEEL_EVENT, routedWheel);
  }

  return <div ref={viewport} className={`study-pane-grid${equalizing ? ' is-equalizing' : ''}`} data-layout={preset}>
    {groups.map(({ group, frame }) => <div key={group.id} className="study-dock-frame"
      data-resource-id={group.tabs.find(({ id }) => id === group.activeTabId)?.resourceId}
      data-left-edge={frame.left === 0 ? 'true' : undefined}
      data-right-edge={frame.left + frame.width >= 99.9 ? 'true' : undefined}
      data-bottom-edge={frame.top + frame.height >= 99.9 ? 'true' : undefined}
      style={frameStyle(frame)}>
      {groupViews.get(group.id)}
    </div>)}
    {!layoutReadOnly && dividers.map((divider) => {
      const { split, frame, index } = divider;
      const horizontal = split.direction === 'horizontal';
      const resizing = live?.split.id === split.id && live.index === index;
      const key = `${split.id}:${index}`;
      const [left, right] = pairPercentages(split.sizes, index);
      const ratio = `${Math.round(left)}% · ${Math.round(right)}%`;
      return <div key={key} ref={(element) => bindDial(element, divider)} role="separator" tabIndex={0}
        aria-label={horizontal ? '调整窗格宽度' : '调整窗格高度'}
        aria-orientation={horizontal ? 'vertical' : 'horizontal'} aria-valuenow={Math.round(split.sizes[index])} aria-valuetext={ratio}
        className={`study-dock-divider dock-resizer${resizing ? ' is-dragging' : ''}${dialCoupled === key ? ' is-dial-coupled' : ''}`}
        data-wheel-zone="split-divider" data-dock-direction={split.direction} data-dock-split-id={split.id}
        data-dock-divider-index={index} data-dragging={resizing || undefined} style={frameStyle(frame)}
        onPointerDown={(event) => pointerStart(event, divider)} onPointerMove={pointerMove}
        onPointerUp={(event) => finish(event, true)} onPointerCancel={(event) => finish(event, false)}
        onLostPointerCapture={(event) => finish(event, false)} onKeyDown={(event) => resizeWithKey(event, divider)}
        onDoubleClick={() => equalize(divider)}>
        <span className="dock-divider-pill lg-control" aria-hidden="true" />
        <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="dock-divider-ratio" aria-hidden="true">
          {ratio}
        </LiquidSurface>
      </div>;
    })}
  </div>;
});
