// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PdfWorkspace } from '../../pdf/PdfWorkspace';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';
import { TopBar } from '../TopBar';

vi.mock('../../pdf/pdfLoader', () => ({ loadPdf: vi.fn() }));
vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const targetId = 'board:radial-studio';
const noop = () => undefined;

function findButton(scope: ParentNode, label: string) {
  return Array.from(scope.querySelectorAll('button')).find((button) =>
    (button.getAttribute('aria-label') ?? button.textContent?.trim()) === label);
}

describe('pen UI and workspace entry points', () => {
  let mount: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    useInkStore.setState(useInkStore.getInitialState(), true);
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    await useInkStore.getState().flushPersistence();
    mount.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('offers the three UI scales in Settings → 外观 and applies 120%', async () => {
    await act(() => root.render(<SettingsModal onClose={noop} />));
    const appearance = Array.from(mount.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === '外观')!;
    await act(() => appearance.click());
    expect(appearance.getAttribute('aria-selected')).toBe('true');

    const options = Array.from(mount.querySelectorAll<HTMLButtonElement>('[role="tabpanel"] button[data-ui-scale-option]'));
    expect(options.map((option) => [option.dataset.uiScaleOption, option.textContent, option.getAttribute('aria-checked'), option.getAttribute('aria-pressed')])).toEqual([
      ['100', '标准 100%', 'false', null],
      ['110', '舒适 110%（推荐）', 'true', null],
      ['120', '大号 120%', 'false', null],
    ]);

    await act(() => options[2].click());

    expect(useInkStore.getState().themeSettings.uiScale).toBe(120);
    expect(options.map((option) => option.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
  });

  it('omits stylus diagnostics and sample PDF actions from the board toolbar and its overflow menu', async () => {
    const board = newDocument('board', 'Radial Studio', 'radial-studio');
    await act(async () => root.render(<TopBar document={board} historyTarget={targetId} zoom={1}
      onZoomChange={noop} onFit={noop} onOpen={noop} onSettings={noop} onCloudAuth={noop}
      onAbout={noop} onExport={noop} onCommand={noop} onScratchpad={noop} />));
    const removedActions = () => Array.from(mount.querySelectorAll('button, [role="menuitem"]')).filter((item) =>
      [item.getAttribute('aria-label'), item.getAttribute('title'), item.textContent].some((label) => /触控笔诊断|示例 PDF/.test(label ?? '')));
    expect(removedActions()).toHaveLength(0);

    const more = findButton(mount, '更多操作')!;
    await act(async () => more.click());
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const menu = mount.querySelector('[role="group"][aria-label="更多操作"]')!;
    expect(findButton(menu, '导入 PDF / DOCX / .inkos')).toBeDefined();
    expect(removedActions()).toHaveLength(0);
  });

  it('offers opening a PDF from the empty workspace without a sample PDF action', async () => {
    const open = vi.fn();
    await act(async () => root.render(<PdfWorkspace source={null} zoom={1} setZoom={noop} registerFit={noop} onOpen={open} />));
    const openPdf = findButton(mount, '打开 PDF');
    expect(openPdf).toBeDefined();
    expect(findButton(mount, '示例 PDF')).toBeUndefined();
    await act(async () => openPdf!.click());
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('places the stylus diagnostics HUD in advanced input settings and defaults it to off', async () => {
    await act(async () => root.render(<SettingsModal onClose={noop} onToggleStylusHud={noop} />));
    const inputTab = findButton(mount.querySelector('[role="tablist"]')!, '触控笔与输入')!;
    await act(async () => inputTab.click());
    expect(inputTab.getAttribute('aria-selected')).toBe('true');
    const panel = mount.querySelector('[role="tabpanel"]')!;
    const heading = Array.from(panel.querySelectorAll('h3')).find((item) => item.textContent === '高级调试');
    const section = heading?.closest('section');
    expect(section).toBeTruthy();
    const label = Array.from(section!.querySelectorAll('label')).find((item) => item.textContent === '触控笔诊断 HUD');
    const toggle = section!.querySelector<HTMLInputElement>('input[type="checkbox"][role="switch"]');
    expect(toggle).not.toBeNull();
    expect(label?.control).toBe(toggle);
    expect(toggle!.checked).toBe(false);
  });
});
