// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPersonalGlyphBank, getCachedPersonalGlyphBank } from '../../engine/personalGlyphBank';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

describe('personal handwriting settings', () => {
  let mount: HTMLDivElement;
  let root: Root;

  const section = () => mount.querySelector('.ink-glyph-settings')!;
  const button = (label: string, scope: ParentNode = mount) => Array.from(scope.querySelectorAll('button')).find((item) =>
    (item.getAttribute('aria-label') ?? item.textContent?.trim()) === label)!;
  const click = async (label: string) => act(() => button(label).click());
  const expectSamples = async (char: string, count: number) => {
    await act(async () => {
      await vi.waitFor(() => expect(getCachedPersonalGlyphBank()[char]?.length ?? 0).toBe(count));
    });
  };

  async function draw(char: string, paths: number[][][]) {
    const pad = mount.querySelector<SVGSVGElement>(`svg[aria-label="书写 ${char}"]`)!;
    vi.spyOn(pad, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 112));
    await act(() => {
      for (const points of paths) {
        points.forEach(([clientX, clientY, pressure], index) => {
          const type = index === 0 ? 'pointerdown' : index === points.length - 1 ? 'pointerup' : 'pointermove';
          pad.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, clientY, pointerId: 1, pointerType: 'pen', pressure }));
        });
      }
    });
    return pad;
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await clearPersonalGlyphBank();
    useInkStore.setState(useInkStore.getInitialState(), true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    await act(() => root.render(<SettingsModal onClose={vi.fn()} />));
    await click('OCR 与 Math Notes');
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await useInkStore.getState().flushPersistence();
    await clearPersonalGlyphBank();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows all three character groups and updates the automatic learning switch', async () => {
    const setting = Array.from(mount.querySelectorAll('label')).find((label) =>
      label.textContent === '从日常书写自动学习数字与字母笔迹')!;
    const toggle = document.getElementById(setting.htmlFor) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(() => toggle.click());
    expect(useInkStore.getState().workspaceSettings.autoLearnHandwriting).toBe(false);
    expect(section().textContent).toContain('已学习 0 / 67 个字符 · 0 份笔迹');
    expect(button('清空全部').disabled).toBe(true);
    expect(section().querySelectorAll('.ink-glyph-tile')).toHaveLength(15);
    await click('小写 a–z');
    expect(button('小写 a–z').getAttribute('aria-selected')).toBe('true');
    expect(section().querySelectorAll('.ink-glyph-tile')).toHaveLength(26);
    expect(button('采集 i')).toBeDefined();
    await click('大写 A–Z');
    expect(section().querySelectorAll('.ink-glyph-tile')).toHaveLength(26);
    expect(button('采集 I')).toBeDefined();
  });

  it('captures multiple strokes with pressure, previews samples and supports all deletion actions', async () => {
    const plus = [[[150, 25, 0.2], [151, 47, 0.3], [150, 69, 0.3]], [[129, 47, 0.5], [150, 46, 0.5], [172, 47, 0.7]]];
    await click('采集 +');
    expect(button('保存笔迹').disabled).toBe(true);
    expect(button('删除该字符').disabled).toBe(true);
    const pad = await draw('+', plus);
    expect(pad.querySelectorAll('polyline')).toHaveLength(2);
    await click('重写');
    expect(pad.querySelectorAll('polyline')).toHaveLength(0);
    await draw('+', plus);
    await click('保存笔迹');
    await expectSamples('+', 1);
    const sample = getCachedPersonalGlyphBank()['+'][0];
    expect(sample.source).toBe('manual');
    expect(sample.paths).toHaveLength(2);
    expect(sample.paths[0][0].p).toBeLessThan(sample.paths[1][0].p);
    expect(button('采集 +').textContent).toContain('×1');
    expect(button('采集 +').querySelector('.ink-glyph-thumbnail')).not.toBeNull();

    await draw('+', plus);
    await click('保存笔迹');
    await expectSamples('+', 2);
    await click('删除第 1 份笔迹');
    await expectSamples('+', 1);
    expect(getCachedPersonalGlyphBank()['+'][0].id).not.toBe(sample.id);
    await click('删除该字符');
    await expectSamples('+', 0);
    expect(button('删除该字符').disabled).toBe(true);

    await draw('+', plus);
    await click('保存笔迹');
    await expectSamples('+', 1);
    await click('收起');
    expect(mount.querySelector('.ink-glyph-pad')).toBeNull();
    await click('清空全部');
    await expectSamples('+', 0);
    expect(button('清空全部').disabled).toBe(true);
    expect(section().querySelector('[role="status"]')?.textContent).toBe('已清空全部个人笔迹。');
  });
});
