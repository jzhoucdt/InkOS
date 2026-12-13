// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { flushLibrary, newDocument } from '../../store/library';
import { dispatchResourceJump } from '../../store/resourceAnchors';
import { openResourceAnchor } from '../../store/spatialLinkNavigation';
import { useInkStore } from '../../store/useInkStore';
import { addResourceToConfig, resolveStudyWorkspace } from '../../store/workspaceModel';
import type { WorkspaceResource } from '../../types/ink';
import { ImageWorkspace } from '../ImageWorkspace';

const workspaceId = 'images';
const resource: WorkspaceResource = { id: 'map', kind: 'image', label: '地图', blobId: 'e'.repeat(64), createdAt: 1 };
const revoke = vi.fn();

function Harness({ readOnly }: { readOnly: boolean }) {
  const map = useInkStore((state) => state.documents[0].workspace!.resources.find(({ id }) => id === resource.id)!);
  return <ImageWorkspace workspaceId={workspaceId} paneId="p0" resource={map} readOnly={readOnly} />;
}

beforeEach(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 1000, 500));
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:map';
    static revokeObjectURL = revoke;
  });
  useInkStore.setState(useInkStore.getInitialState(), true);
  const doc = newDocument('board', '地图册', workspaceId);
  doc.workspace = addResourceToConfig(resolveStudyWorkspace(doc, []), resource);
  await inkDb.open();
  await inkDb.documents.put(doc);
  await inkDb.blobs.put({ sha256: resource.blobId!, blob: new Blob(['map']) });
  useInkStore.setState({ documents: [doc], activeTabId: workspaceId, hydrated: true });
});

afterEach(async () => {
  cleanup();
  await flushLibrary();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(readOnly = false) {
  const view = render(<Harness readOnly={readOnly} />);
  const image = await screen.findByAltText('地图');
  Object.defineProperties(image, { naturalWidth: { value: 4000 }, naturalHeight: { value: 2000 } });
  fireEvent.load(image);
  return { ...view, image, plane: image.parentElement!, surface: image.parentElement!.parentElement! };
}

function drag(element: HTMLElement, x = 270, y = 150, endX = 510, endY = 270) {
  fireEvent.pointerDown(element, { pointerId: 1, button: 0, clientX: x, clientY: y });
  fireEvent.pointerMove(element, { pointerId: 1, clientX: (x + endX) / 2, clientY: (y + endY) / 2 });
  fireEvent.pointerUp(element, { pointerId: 1, clientX: endX, clientY: endY });
}

describe('image resource', () => {
  it('zooms around the pointer, pans, fits, resets to original pixels and revokes its object URL', async () => {
    const { surface, plane, image, unmount } = await show();
    expect(plane.style.width).toBe('960px');
    fireEvent.wheel(surface, { clientX: 500, clientY: 240, deltaY: -120 });
    expect(parseFloat(plane.style.width)).toBeGreaterThan(960);
    fireEvent.click(screen.getByLabelText('原始大小 (100%)'));
    expect(plane.style.width).toBe('4000px');
    fireEvent.click(screen.getByLabelText('缩小'));
    expect(plane.style.width).toBe('3200px');
    fireEvent.click(screen.getByLabelText('放大'));
    expect(plane.style.width).toBe('4000px');
    fireEvent.click(screen.getByLabelText('适应窗口'));
    drag(image);
    expect(plane.style.transform).toBe('translate(260px, 130px)');
    unmount();
    expect(revoke).toHaveBeenCalledWith('blob:map');
  });

  it('persists normalized ink, highlight and pin annotations only on their image', async () => {
    const { image, container } = await show();
    for (const label of ['手写标注', '高亮区域', '添加图钉']) {
      fireEvent.click(screen.getByLabelText(label));
      drag(image);
    }
    await flushLibrary();
    const resources = (await inkDb.documents.get(workspaceId))!.workspace!.resources;
    expect(resources[0].annotations).toBeUndefined();
    expect(resources[1].annotations?.map(({ kind }) => kind)).toEqual(['ink', 'highlight', 'pin']);
    expect(resources[1].annotations?.[0].points).toEqual([{ x: 0.25, y: 0.25 }, { x: 0.375, y: 0.375 }, { x: 0.5, y: 0.5 }]);
    expect(container.querySelectorAll('[data-annotation]')).toHaveLength(3);
    fireEvent.click(screen.getByLabelText('撤销标注'));
    expect(container.querySelectorAll('[data-annotation]')).toHaveLength(2);
  });

  it('links a reverse-dragged region to a canvas note and refocuses the image at the exact source region', async () => {
    const { image, plane, container } = await show();
    fireEvent.click(screen.getByLabelText('框选并链接到画布'));
    drag(image, 510, 270, 270, 150);
    await waitFor(() => expect(useInkStore.getState().spatialLinks).toHaveLength(1));
    const [link] = useInkStore.getState().spatialLinks;
    expect(link).toMatchObject({ from: { kind: 'note', targetId: 'board:images' }, to: {
      kind: 'image-region', resourceId: resource.id, bbox: { minX: 0.25, minY: 0.25, maxX: 0.5, maxY: 0.5 },
    } });
    await act(async () => { expect(await openResourceAnchor(workspaceId, link.to)).toBe(true); });
    expect(plane.style.width).toBe('3040px');
    const rect = container.querySelector('.image-region.is-pulsing')!;
    expect(rect.getAttribute('width')).toBe('760');
    expect(rect.getAttribute('height')).toBe('380');
    vi.useFakeTimers();
    try {
      act(() => dispatchResourceJump(workspaceId, 'p0', link.to));
      act(() => vi.advanceTimersByTime(1850));
      expect(container.querySelector('.image-region')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('permits viewing without exposing editing tools in read-only panes', async () => {
    const { image } = await show(true);
    expect(screen.queryByLabelText('手写标注')).toBeNull();
    drag(image);
    expect(useInkStore.getState().spatialLinks).toHaveLength(0);
  });
});
