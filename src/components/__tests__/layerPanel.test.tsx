// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newDocument } from '../../store/library';
import { selectActiveLayers, useInkStore } from '../../store/useInkStore';
import type { CanvasImage } from '../../types/ink';
import { LayerPanel } from '../LayerPanel';
import { Popover } from '../Popover';

const board = newDocument('board', 'Board', 'layers');
const targetId = 'board:layers';

describe('layer panel', () => {
  let mount: HTMLDivElement;
  let root: Root;

  const rows = () => Array.from(mount.querySelectorAll<HTMLElement>('[data-layer-id]')).map((row) => row.dataset.layerId);
  const button = (label: string, within: ParentNode = mount) => Array.from(within.querySelectorAll('button')).find((item) =>
    (item.getAttribute('aria-label') ?? item.textContent?.trim()) === label)!;
  const click = async (label: string, within: ParentNode = mount) => act(() => button(label, within).click());

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const image: CanvasImage = {
      id: 'image', targetId, x: 0, y: 0, width: 50, height: 50, createdAt: 0, imageDataUrl: 'data:image/png;base64,aW5r',
    };
    useInkStore.setState({ ...useInkStore.getInitialState(), documents: [board], activeTabId: board.id,
      imagesByTarget: { [targetId]: [image] } }, true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    await act(() => root.render(<Popover label="打开图层" trigger="图层"><LayerPanel
      ownerDocId={board.id} resourceKind="canvas" targetId={targetId} /></Popover>));
    await click('打开图层');
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.unstubAllGlobals();
  });

  it('folds empty automatic layers and keeps layer adjustments in auto mode', async () => {
    expect(rows()).toEqual(['tool:gel', 'tool:images']);
    expect(button('显示空图层 (8)')).toBeDefined();
    expect(mount.querySelector('[data-layer-id="tool:gel"]')?.textContent).toContain('当前');
    expect(mount.querySelector('input[aria-label="图片底图 不透明度"]')).toBeNull();
    await click('图片底图 不透明度 100%');
    const slider = mount.querySelector<HTMLInputElement>('input[aria-label="图片底图 不透明度"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '42');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('隐藏 图片底图');
    await click('锁定 图片底图');

    expect(button('自动').getAttribute('aria-pressed')).toBe('true');
    expect(button('删除 图片底图').disabled).toBe(true);
    expect(selectActiveLayers(useInkStore.getState()).find(({ id }) => id === 'tool:images')).toMatchObject({
      opacity: 0.42, locked: true, visible: false,
    });
  });

  it('creates and reorders a manual layer, cancels or commits rename, and returns to auto', async () => {
    await click('新建图层');
    const customId = rows()[0]!;
    expect(customId).toMatch(/^custom:/);
    expect(button('手动').getAttribute('aria-pressed')).toBe('true');

    const rename = async (name: string, key: 'Enter' | 'Escape') => {
      await click('重命名 图层 1');
      const input = mount.querySelector<HTMLInputElement>('input[aria-label="重命名 图层 1"]')!;
      input.value = name;
      await act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key })); });
    };
    await rename('Discarded name', 'Escape');
    expect(button('重命名 图层 1')).toBeDefined();
    await rename('Reading marks', 'Enter');
    expect(button('重命名 Reading marks')).toBeDefined();

    const row = mount.querySelector<HTMLElement>(`[data-layer-id="${customId}"]`)!;
    await click('下移图层', row);
    expect(rows().slice(0, 2)).toEqual(['ai-notes', customId]);

    await click('自动');
    expect(rows()).toEqual([customId, 'tool:gel', 'tool:images']);
  });

  it.each(['pdf', 'docx'] as const)('shows the base layer for a %s resource', async (resourceKind) => {
    await act(() => root.render(<LayerPanel ownerDocId={board.id} resourceKind={resourceKind} targetId={targetId} />));
    expect(rows()).toContain('base');
  });
});
