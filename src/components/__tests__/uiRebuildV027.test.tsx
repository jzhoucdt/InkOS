// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { accentTokens, DEFAULT_ACCENT, effectiveAccent } from '../../config/suiteConfig';
import { useAppTheme } from '../../store/useAppTheme';
import { createStudyWorkspace, flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { InkDocument } from '../../types/ink';
import { Dialog } from '../Dialog';
import { LibraryView } from '../LibraryView';
import { TopBar } from '../TopBar';

const noop = () => undefined;

function ThemeProbe() {
  useAppTheme();
  return <output aria-label="theme-probe" />;
}

describe('v0.2.7 UI 重构 · 材质层级与可访问性', () => {
  let mount: HTMLDivElement;
  let root: Root;
  let addedDialogMethods: string[];

  beforeEach(async () => {
    useInkStore.setState(useInkStore.getInitialState(), true);
    await inkDb.open();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: noop, removeEventListener: noop }));
    addedDialogMethods = [];
    const dialogPrototype = HTMLDialogElement.prototype;
    for (const [method, open] of [['showModal', true], ['close', false]] as const) {
      if (method in dialogPrototype) continue;
      Object.defineProperty(dialogPrototype, method, { configurable: true, value(this: HTMLDialogElement) { this.open = open; } });
      addedDialogMethods.push(method);
    }
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await flushLibrary();
    await useInkStore.getState().flushPersistence();
    await inkDb.delete();
    mount.remove();
    document.documentElement.classList.remove('dark');
    delete document.documentElement.dataset.theme;
    for (const method of addedDialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(children: ReactNode) {
    await act(() => root.render(<CanvasInteractionProvider onOpenPdf={noop}>{children}</CanvasInteractionProvider>));
  }

  function buttonByLabel(label: string, scope: ParentNode = mount) {
    return [...scope.querySelectorAll<HTMLButtonElement>('button')].find((el) =>
      el.getAttribute('aria-label') === label || el.textContent?.trim() === label);
  }

  it('TopBar 挂 L1 面板材质，保留工具栏 aria，命令面板入口是可点的原生按钮（笔可达）', async () => {
    const doc: InkDocument = { ...newDocument('board', '画布一', 'doc-topbar'), title: '画布一' };
    useInkStore.setState({ documents: [doc] });

    const onCommand = vi.fn();
    await render(<TopBar document={doc} zoom={1} historyTarget={`board:${doc.id}`}
      onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop}
      onAbout={noop} onExport={noop} onCommand={onCommand} onScratchpad={noop} />);

    const header = mount.querySelector<HTMLElement>('header.ink-top-bar');
    expect(header).toBeDefined();
    expect(header?.classList.contains('ink-material-l1')).toBe(true);
    expect(header?.getAttribute('aria-label')).toBe('工作区工具栏');

    const command = [...mount.querySelectorAll<HTMLButtonElement>('button')]
      .find((el) => /Ctrl\+K/.test(el.getAttribute('aria-label') ?? ''));
    expect(command, '命令面板触发按钮存在').toBeDefined();
    expect(command?.tagName).toBe('BUTTON');
    await act(() => command!.click());
    expect(onCommand).toHaveBeenCalledTimes(1);
  });

  it('Dialog 挂 L3 模态材质，保留标题与关闭按钮 aria', async () => {
    await render(<Dialog title="设置" onClose={noop}>
      <p>面板内容</p>
    </Dialog>);

    const dialog = mount.querySelector<HTMLElement>('.ink-dialog');
    expect(dialog).toBeDefined();
    expect(dialog?.classList.contains('ink-material-l3')).toBe(true);
    expect(dialog?.textContent).toContain('设置');
    const close = buttonByLabel('关闭', dialog!);
    expect(close).toBeDefined();
    expect(close?.tagName).toBe('BUTTON');
  });

  it('首页工作区卡片挂 L1 面板材质，保留打开按钮 aria，不再出现“白板”字样', async () => {
    const ws = await createStudyWorkspace('材料力学推导', null);
    await flushLibrary();

    await render(<LibraryView filter={{ kind: 'all' }} onFilter={noop} onOpen={noop}
      onExport={noop} onSync={noop} onCloudAuth={noop} />);

    const card = mount.querySelector<HTMLElement>('.ink-library-workspace-card');
    expect(card).toBeDefined();
    expect(card?.classList.contains('ink-material-l1')).toBe(true);

    const open = buttonByLabel(`打开 ${ws.title}`, card!);
    expect(open).toBeDefined();
    expect(mount.textContent).not.toContain('白板');
  });

  it('uses monochrome defaults and preserves custom accent colors', () => {
    expect(effectiveAccent('light', DEFAULT_ACCENT)).toBe('#0A0A0A');
    expect(effectiveAccent('dark', DEFAULT_ACCENT)).toBe('#ECEDEF');
    expect(accentTokens('dark', DEFAULT_ACCENT)).toBeNull();
    expect(effectiveAccent('dark', '#2266AA')).toBe('#2266AA');
    expect(accentTokens('dark', '#2266AA')?.['--accent']).toBe('#2266AA');
  });

  it('明暗主题切换跟随 store 并落到根节点 .dark；设置写入持久化偏好', async () => {
    await render(<ThemeProbe />);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');

    await act(() => useInkStore.getState().setThemeSettings({ mode: 'dark' }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(useInkStore.getState().themeSettings.mode).toBe('dark');

    await act(() => useInkStore.getState().setThemeSettings({ mode: 'light' }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');

    await act(() => useInkStore.getState().flushPersistence());
    const persisted = await inkDb.kv.get('settings');
    expect(persisted).toBeDefined();
    expect((persisted?.value as { themeSettings: { mode: string } }).themeSettings.mode).toBe('light');
  });
});
