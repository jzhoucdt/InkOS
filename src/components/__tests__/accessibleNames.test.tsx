// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInteractionProvider } from '../../canvas/canvasInteraction';
import { useInkStore } from '../../store/useInkStore';
import { LibraryView } from '../LibraryView';
import { itemLabel, RadialPenWheel, type WheelItem } from '../RadialPenWheel';
import { AppSwitcher } from '../SuiteControls';

const noop = () => undefined;

describe('WCAG 2.2 SC 2.5.3 accessible name alignment', () => {
  beforeEach(() => {
    localStorage.clear();
    useInkStore.setState(useInkStore.getInitialState(), true);
    useInkStore.setState({ documents: [], folders: [], libraryReady: true });
  });

  afterEach(() => {
    cleanup();
  });

  it('starts the suite switcher trigger accessible name with the visible brand text 素幅', () => {
    render(<AppSwitcher />);
    const trigger = screen.getByRole('button', { name: '素幅，织野应用切换' });
    expect(trigger.classList.contains('fv-suite-trigger')).toBe(true);
    expect(trigger.textContent?.trim()).toBe('素幅');
    expect(trigger.getAttribute('aria-label')?.startsWith('素幅')).toBe(true);
  });

  it('derives the library global search button accessible name from visible text and hides kbd hint', () => {
    render(
      <CanvasInteractionProvider onOpenPdf={noop}>
        <LibraryView
          filter={{ kind: 'all' }}
          onFilter={noop}
          onOpen={noop}
          onExport={noop}
          onSync={noop}
          onCloudAuth={noop}
          onCommand={noop}
        />
      </CanvasInteractionProvider>,
    );

    const searchButtons = screen.getAllByRole('button', { name: '全局搜索' });
    const commandButton = searchButtons.find((btn) => btn.classList.contains('lib-search-command'));
    expect(commandButton).toBeTruthy();
    expect(commandButton!.hasAttribute('aria-label')).toBe(false);
    expect(commandButton!.getAttribute('aria-keyshortcuts')).toBe('Control+K');

    const kbd = commandButton!.querySelector('kbd');
    expect(kbd).toBeTruthy();
    expect(kbd!.getAttribute('aria-hidden')).toBe('true');
    expect(kbd!.textContent).toBe('Ctrl K');
  });

  it('formats brush itemLabel with a space before pt so visible stroke size matches as a discrete token', () => {
    const defaultBrush: WheelItem = {
      slotId: 'slot-1',
      type: 'brush',
      preset: {
        id: 'ballpoint',
        name: '圆珠笔',
        kind: 'ballpoint',
        color: '#202124',
        size: 2.4,
        opacity: 1,
        smoothing: 0.28,
      },
    };
    const customBrush: WheelItem = {
      slotId: 'slot-2',
      type: 'brush',
      preset: {
        id: 'custom-pen',
        name: '笔记主笔',
        kind: 'gel',
        color: '#1d4ed8',
        size: 1.8,
        opacity: 1,
        smoothing: 0.25,
      },
    };
    const eraserBrush: WheelItem = {
      slotId: 'slot-3',
      type: 'brush',
      preset: {
        id: 'eraser',
        name: '橡皮',
        kind: 'eraser',
        color: '#ffffff',
        size: 16,
        opacity: 1,
        smoothing: 0,
      },
    };

    expect(itemLabel(defaultBrush)).toBe('圆珠笔 2.4 pt');
    expect(itemLabel(customBrush)).toBe('笔记主笔 · 签字笔 1.8 pt');
    expect(itemLabel(eraserBrush)).toBe('橡皮 16px');
  });

  it('exposes formatted stroke sizes as discrete tokens in rendered RadialPenWheel ToolSlot accessible names', () => {
    render(
      <CanvasInteractionProvider onOpenPdf={vi.fn()}>
        <div className="ink-workspace" style={{ position: 'relative' }}>
          <canvas className="ink-canvas" width={800} height={600} />
          <RadialPenWheel historyTarget="board:a11y" />
        </div>
      </CanvasInteractionProvider>,
    );

    const brushSlots = Array.from(document.querySelectorAll<HTMLButtonElement>('button.orb-slot')).filter(
      (btn) => btn.querySelector('b') !== null,
    );
    expect(brushSlots.length).toBeGreaterThan(0);

    for (const slotButton of brushSlots) {
      const visibleSize = slotButton.querySelector('b')!.textContent!.trim();
      const accessibleName = slotButton.getAttribute('aria-label') ?? '';
      expect(accessibleName).toContain(`${visibleSize} pt`);
      expect(accessibleName.split(/\s+/)).toContain(visibleSize);
    }
  });
});
