// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { createDocRefSpatialLink, getEffectiveSpatialLinks, layoutSpatialBadges } from '../../store/spatialLinks';
import { useInkStore } from '../../store/useInkStore';
import type { PdfClipCard, SpatialLink, Stroke } from '../../types/ink';
import { SpatialLinkLayer } from '../SpatialLinkLayer';
import spatialLinkStyles from '../spatialLink.css?raw';

vi.mock('../../store/spatialLinks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/spatialLinks')>();
  return { ...actual, getEffectiveSpatialLinks: vi.fn(actual.getEffectiveSpatialLinks), layoutSpatialBadges: vi.fn(actual.layoutSpatialBadges) };
});

const targetId = 'pdf-page:study:1';
const remoteTarget = 'board:study';
const bbox = { minX: 50, minY: 70, maxX: 90, maxY: 100 };
const link: SpatialLink = {
  id: 'link', workspaceId: 'study', kind: 'link', label: 'Definition', createdAt: 0,
  from: { docId: 'study', targetId, bbox, kind: 'pdf-region' },
  to: { docId: 'study', targetId: remoteTarget, bbox, kind: 'canvas-selection' },
};
const docs = [newDocument('pdf', 'Study', 'study')];
const workspaceResources = [{ kind: 'pdf' as const, id: 'study', docId: 'study', label: 'Study', createdAt: 0 }];

describe('spatial link badges', () => {
  let root: Root;
  let mount: HTMLDivElement;
  const jump = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useInkStore.setState({ ...useInkStore.getInitialState(), spatialLinks: [link] }, true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    act(() => root.render(<SpatialLinkLayer targetId={targetId} workspaceId="study" resources={workspaceResources}
      allDocs={docs} frameWidth={800} frameHeight={600} zoom={2} onBadgeClick={jump} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    mount.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const badge = () => document.querySelector<HTMLElement>('[data-spatial-link-badge="link"]')!;
  const pointer = (type: string, clientX: number, clientY: number, target: EventTarget = badge(), pointerId = 1) => target.dispatchEvent(new PointerEvent(type, {
    pointerId, pointerType: 'mouse', clientX, clientY, button: 0, bubbles: true, cancelable: true,
  }));

  it('labels document endpoints and leaves managed references to their cards', () => {
    const managed = createDocRefSpatialLink('study', {
      id: 'reference', targetId, docId: 'study', titleSnapshot: 'Old title', x: 50, y: 70,
      width: 160, height: 96, createdAt: 1, updatedAt: 1,
    });
    act(() => useInkStore.setState({ spatialLinks: [{ ...link, label: undefined, to: managed.to }, managed] }));
    expect(badge().getAttribute('aria-label')).toBe('跳转到关联 Study');
    expect(mount.querySelector(`[data-spatial-link-badge="${managed.id}"]`)).toBeNull();
    act(() => { badge().click(); vi.advanceTimersByTime(320); });
    expect(jump).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: link.id }), managed.to);
  });

  it('keeps unrelated stroke and clip updates out of the badge layout', () => {
    const stroke: Stroke = {
      id: 'unrelated-stroke', targetId: remoteTarget, layerId: 'main', points: [], bbox,
      brush: useInkStore.getState().activeBrushPreset, cluster_id: null, dirty: true, createdAt: 0, updatedAt: 0,
    };
    const clip: PdfClipCard = {
      id: 'unrelated-clip', targetId: remoteTarget, x: 0, y: 0, width: 50, height: 50,
      sourceDocId: 'study', sourcePage: 2, sourceRect: bbox, imageDataUrl: '', createdAt: 0,
    };
    const effectiveCalls = vi.mocked(getEffectiveSpatialLinks).mock.calls.length;
    const layoutCalls = vi.mocked(layoutSpatialBadges).mock.calls.length;
    act(() => useInkStore.setState({ strokesByTarget: { [remoteTarget]: [stroke] } }));
    act(() => useInkStore.setState({ clipsByTarget: { [remoteTarget]: [clip] } }));
    expect(getEffectiveSpatialLinks).toHaveBeenCalledTimes(effectiveCalls);
    expect(layoutSpatialBadges).toHaveBeenCalledTimes(layoutCalls);
    act(() => useInkStore.setState({ clipsByTarget: { [remoteTarget]: [{ ...clip, sourcePage: 1 }] } }));
    expect(layoutSpatialBadges).toHaveBeenCalledTimes(layoutCalls + 1);
  });

  it('persists a five-pixel drag in target units and jumps on a shorter gesture', () => {
    const capture = vi.fn();
    Object.assign(badge(), { setPointerCapture: capture });
    const label = badge().querySelector('.spatial-badge-label')!;
    act(() => {
      expect(pointer('pointerdown', 130, 160, label)).toBe(false);
      pointer('pointermove', 133, 163, document.body);
    });
    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    expect(badge().dataset.dragging).toBeUndefined();
    act(() => {
      pointer('lostpointercapture', 133, 163, label);
      pointer('pointercancel', 133, 163, document.body, 2);
      pointer('pointermove', 133, 164, document.body);
    });
    expect(badge().dataset.dragging).toBe('true');
    act(() => pointer('pointerup', 133, 164, document.body));
    expect(useInkStore.getState().spatialLinks[0].from.badgeOffset).toEqual({ dx: 1.5, dy: 2 });
    act(() => vi.advanceTimersByTime(350));
    expect(jump).not.toHaveBeenCalled();
    act(() => {
      pointer('pointerdown', 130, 160);
      pointer('pointerup', 133, 160);
      vi.advanceTimersByTime(350);
    });
    expect(jump).toHaveBeenCalledExactlyOnceWith(useInkStore.getState().spatialLinks[0], link.to);
  });

  it('clears cancelled drags and follows the next pointer if capture fails', () => {
    const capture = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      throw new DOMException('Pointer capture unavailable', 'NotFoundError');
    });
    Object.assign(badge(), { setPointerCapture: capture });
    act(() => {
      pointer('pointerdown', 130, 160);
      pointer('pointermove', 139, 168);
      pointer('lostpointercapture', 139, 168);
      pointer('pointerup', 139, 168);
    });
    expect(badge().dataset.dragging).toBeUndefined();
    expect(useInkStore.getState().spatialLinks[0].from.badgeOffset).toBeUndefined();
    act(() => {
      pointer('pointerdown', 130, 160);
      pointer('pointermove', 142, 166, document.body);
      pointer('pointerup', 142, 166, document.body);
      vi.advanceTimersByTime(350);
    });
    expect(capture).toHaveBeenCalledTimes(2);
    expect(useInkStore.getState().spatialLinks[0].from.badgeOffset).toEqual({ dx: 6, dy: 3 });
    expect(jump).not.toHaveBeenCalled();
  });

  it.each(['理想气体内能', '理想气体内能变化'])('keeps %s unobstructed when badge actions appear', (name) => {
    const style = document.createElement('style');
    // jsdom does not update the CSS :hover state when pointer events are dispatched.
    style.textContent = spatialLinkStyles.replaceAll('.spatial-badge:hover', '.spatial-badge[data-test-hover]');
    document.head.append(style);
    try {
      act(() => useInkStore.setState({ spatialLinks: [{ ...link, label: name }] }));
      const element = badge();
      const actions = element.querySelector<HTMLElement>('.spatial-badge-actions')!;
      expect(getComputedStyle(actions).display).toBe('none');
      element.setAttribute('data-test-hover', '');
      expect(getComputedStyle(actions).display).toBe('flex');
      expect(getComputedStyle(actions).position).toBe('absolute');
      expect(getComputedStyle(actions).left).toBe('100%');
      expect(element.querySelector('.spatial-badge-label')?.textContent).toBe(name);
      expect(parseFloat(element.style.width)).toBeGreaterThanOrEqual(18 + 10 + 3 + name.length * 13.2);

      act(() => {
        pointer('pointerdown', 130, 160);
        pointer('pointerup', 1000, 160, document.body);
      });
      expect(element.dataset.actionsSide).toBe('left');
      expect(getComputedStyle(actions).right).toBe('100%');
    } finally {
      style.remove();
    }
  });

  it('renames a double-clicked badge without following the link', () => {
    act(() => {
      pointer('pointerdown', 130, 160);
      pointer('pointerup', 130, 160);
      badge().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    const input = badge().querySelector('input')!;
    expect(input.value).toBe('Definition');
    input.value = '  Updated label  ';
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(useInkStore.getState().spatialLinks[0].label).toBe('Updated label');
    act(() => vi.advanceTimersByTime(350));
    expect(jump).not.toHaveBeenCalled();
  });

  it('starts reboxing the badge endpoint and commits only on that target', () => {
    act(() => badge().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const rebox = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((button) => button.textContent === '重框选关联范围')!;
    act(() => rebox.click());
    const newBox = { minX: 11, minY: 20, maxX: 30, maxY: 40 };
    expect(useInkStore.getState().reboxingLink).toEqual({ linkId: link.id, side: 'from', targetId });
    expect(useInkStore.getState().commitSpatialLinkRebox(remoteTarget, newBox)).toBe(false);
    act(() => { expect(useInkStore.getState().commitSpatialLinkRebox(targetId, newBox)).toBe(true); });
    expect(useInkStore.getState().spatialLinks[0]).toMatchObject({ from: { bbox: newBox }, to: link.to });
    expect(useInkStore.getState().reboxingLink).toBeNull();
  });
});
