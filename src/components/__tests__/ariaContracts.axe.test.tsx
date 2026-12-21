// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { InkCanvas } from '../../canvas/InkCanvas';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { inkDb } from '../../db/inkDb';
import { createDockGroup } from '../../store/dockLayout';
import { flushLibrary, newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import { resolveStudyWorkspace } from '../../store/workspaceModel';
import { LiquidSegmented, type LiquidSegmentOption } from '../../ui/glass/LiquidSegmented';
import { CommandPalette } from '../CommandPalette';
import { DockGroup } from '../DockGroup';
import { WorkspaceTabs } from '../LibraryView';
import { SettingsModal } from '../SettingsModal';
import { TopBar } from '../TopBar';

const noop = () => undefined;

const STRICT_ARIA_RULES = [
  'aria-allowed-attr',
  'aria-required-children',
  'aria-prohibited-attr',
  'nested-interactive',
] as const;

async function expectNoAriaContractViolations(container: HTMLElement) {
  const results = await axe(container, {
    runOnly: { type: 'rule', values: [...STRICT_ARIA_RULES] },
  });
  expect(results.violations).toEqual([]);
}

vi.hoisted(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value: () => null });
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal ??= function showModal() { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close ??= function close() { this.removeAttribute('open'); };
  }
});

beforeEach(async () => {
  useInkStore.setState(useInkStore.getInitialState(), true);
  await inkDb.open();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    media: '',
    onchange: null,
    addEventListener: noop,
    removeEventListener: noop,
    addListener: noop,
    removeListener: noop,
    dispatchEvent: () => false,
  }));
});

afterEach(async () => {
  cleanup();
  await flushLibrary();
  await inkDb.delete();
  vi.unstubAllGlobals();
});

describe('WCAG 2.2 Level A ARIA contract checks (vitest-axe)', () => {
  it('LiquidSegmented enforces data-* typing and passes axe with zero ARIA violations', async () => {
    const validOption: LiquidSegmentOption<number> = {
      value: 100,
      label: '标准 100%',
      dataProps: { 'data-ui-scale-option': '100' },
    };
    // @ts-expect-error LiquidSegmented dataProps must reject non-data-* attributes such as aria-pressed
    const invalidOption: LiquidSegmentOption<number> = { value: 110, label: '舒适', dataProps: { 'aria-pressed': 'true' } };
    void invalidOption;

    const { container } = render(
      <LiquidSegmented
        ariaLabel="界面缩放"
        value={100}
        onChange={noop}
        options={[
          validOption,
          { value: 110, label: '舒适 110%', dataProps: { 'data-ui-scale-option': '110' } },
          { value: 120, label: '大号 120%', dataProps: { 'data-ui-scale-option': '120' } },
        ]}
      />,
    );

    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios.map((radio) => radio.getAttribute('aria-pressed'))).toEqual([null, null, null]);
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    await expectNoAriaContractViolations(container);
  });

  it('SettingsModal Appearance tab passes axe with zero aria-allowed-attr violations', async () => {
    const { container } = render(<SettingsModal onClose={noop} />);
    const appearanceTab = screen.getByRole('tab', { name: '外观' });
    fireEvent.click(appearanceTab);

    const scaleButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-ui-scale-option]'));
    expect(scaleButtons).toHaveLength(3);
    expect(scaleButtons.every((button) => button.getAttribute('aria-pressed') === null)).toBe(true);
    await expectNoAriaContractViolations(container);
  });

  it('DockGroup closable tabs pass axe with zero aria-required-children or nested-interactive violations', async () => {
    const doc = newDocument('board', 'Study Space', 'study-space');
    const config = resolveStudyWorkspace(doc, [doc]);
    const group = createDockGroup('group-1', [
      { id: 'tab-1', kind: 'canvas', resourceId: config.resources[0].id, title: '全局画布' },
      { id: 'tab-2', kind: 'pdf', docId: 'pdf-1', title: '讲义.pdf' },
    ], 'tab-1');

    const { container } = render(
      <DockGroup
        group={group}
        workspaceId={doc.id}
        resources={config.resources}
        tabDetails={[{ title: '全局画布' }, { title: '讲义.pdf', sourceType: 'pdf' }]}
        focused
        browseOnly={false}
        onPopout={noop}
        renderTabActions={(_groupId, tab) => (
          <button type="button" className="study-dock-tab-close study-dock-tab-popout" aria-label={`弹出 ${tab.id}`}>
            弹出
          </button>
        )}
        onError={noop}
      >
        <div>窗格内容</div>
      </DockGroup>,
    );

    const nav = screen.getByRole('navigation', { name: '标签' });
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toContain('全局画布');
    expect(nav.querySelectorAll('button button')).toHaveLength(0);
    await expectNoAriaContractViolations(container);
  });

  it('WorkspaceTabs (LibraryView) passes axe with zero nested-interactive or aria-required-children violations', async () => {
    const board = newDocument('board', '几何复习', 'board-1');
    const pdf = newDocument('pdf', '线性代数.pdf', 'pdf-1');
    useInkStore.setState({
      documents: [board, pdf],
      openTabIds: [board.id, pdf.id],
      activeTabId: board.id,
    });

    const { container } = render(<WorkspaceTabs />);
    const nav = screen.getByRole('navigation', { name: '工作区标签页' });
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toContain('几何复习');
    expect(screen.getByRole('button', { name: '关闭 几何复习' })).toBeTruthy();
    await expectNoAriaContractViolations(container);
  });

  it('CommandPalette flattens role=option items and keeps recent actions outside listbox', async () => {
    const board = newDocument('board', '高等数学笔记', 'math-board');
    const pdf = newDocument('pdf', '微积分讲义.pdf', 'calc-pdf');
    await inkDb.documents.bulkPut([board, pdf]);
    useInkStore.setState({
      documents: [board, pdf],
      recentIds: [board.id, pdf.id],
      activeTabId: board.id,
    });

    const { container } = render(
      <CommandPalette
        actions={[{ label: '新建画布', keywords: 'new board', run: noop }]}
        onFilter={noop}
        onJump={noop}
        onClose={noop}
      />,
    );

    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(1);
    for (const option of options) {
      expect(option.querySelector('button, a, input, [tabindex]')).toBeNull();
    }
    fireEvent.mouseEnter(options[1]);
    expect(screen.getByRole('button', { name: '固定' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '移出最近打开' })).toBeTruthy();
    await expectNoAriaContractViolations(container);
  });

  it('InkCanvas exposes role=region with aria-label and passes axe', async () => {
    const { container } = render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <InkCanvas targetId="board:test-canvas" zoom={1} />
      </CanvasInteractionProvider>,
    );

    const canvas = screen.getByRole('region', { name: '墨迹画布' });
    expect(canvas.classList.contains('ink-canvas')).toBe(true);
    expect(canvas.getAttribute('role')).toBe('region');
    await expectNoAriaContractViolations(container);
  });

  it('TopBar omits aria-pressed on push/disclosure buttons and exposes accurate aria-pressed on toggle buttons', async () => {
    const pdf = newDocument('pdf', '量子力学.pdf', 'qm-pdf');
    pdf.pageCount = 12;
    useInkStore.setState({
      documents: [pdf],
      openTabIds: [pdf.id],
      activeTabId: pdf.id,
      workspaceSidebarOpen: true,
      clipMode: false,
      timeMachineOpen: false,
    });

    const renderTopBar = () => render(
      <TopBar
        document={pdf}
        activeReader={pdf}
        historyTarget={`pdf-page:${pdf.id}:1`}
        zoom={1}
        onZoomChange={noop}
        onFit={noop}
        onOpen={noop}
        onSettings={noop}
        onCloudAuth={noop}
        onAbout={noop}
        onExport={noop}
        onCommand={noop}
        onScratchpad={noop}
      />,
    );

    const { container, rerender } = renderTopBar();

    // Push buttons must omit aria-pressed
    for (const name of ['撤销 (Ctrl+Z)', '重做 (Ctrl+Y)', '搜索 (Ctrl+K / Ctrl+F)', '导出', '设置']) {
      const btn = screen.getByRole('button', { name });
      expect(btn.getAttribute('aria-pressed'), `push button "${name}" should omit aria-pressed`).toBeNull();
    }

    // Disclosure button must omit aria-pressed and expose aria-expanded
    const sidebarToggle = screen.getByRole('button', { name: '展开/收起工作区资料栏 (Ctrl+\\)' });
    expect(sidebarToggle.getAttribute('aria-pressed')).toBeNull();
    expect(sidebarToggle.getAttribute('aria-expanded')).toBe('true');

    // Toggle buttons must expose accurate aria-pressed
    const clipBtn = screen.getByRole('button', { name: '区域摘录' });
    const timeMachineBtn = screen.getByRole('button', { name: '时光机' });
    expect(clipBtn.getAttribute('aria-pressed')).toBe('false');
    expect(timeMachineBtn.getAttribute('aria-pressed')).toBe('false');

    useInkStore.setState({ clipMode: true, timeMachineOpen: true });
    rerender(
      <TopBar
        document={pdf}
        activeReader={pdf}
        historyTarget={`pdf-page:${pdf.id}:1`}
        zoom={1}
        onZoomChange={noop}
        onFit={noop}
        onOpen={noop}
        onSettings={noop}
        onCloudAuth={noop}
        onAbout={noop}
        onExport={noop}
        onCommand={noop}
        onScratchpad={noop}
      />,
    );
    expect(screen.getByRole('button', { name: '区域摘录' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '时光机' }).getAttribute('aria-pressed')).toBe('true');

    await expectNoAriaContractViolations(container);
  });
});
