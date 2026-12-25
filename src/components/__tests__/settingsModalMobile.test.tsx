// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { APP_VERSION } from '../../runtime/appUpdater';
import { defaultWorkspaceSettings } from '../../store/libraryState';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';

const { mountSpringLensMock } = vi.hoisted(() => ({
  mountSpringLensMock: vi.fn(),
}));

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../CloudStorageManager', () => ({ CloudStorageManager: () => null }));
vi.mock('../ExternalDriveModal', () => ({ ExternalDriveSettingsSection: () => null }));
vi.mock('../../ui/glass/glassEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ui/glass/glassEngine')>();
  return {
    ...actual,
    mountSpringLens: mountSpringLensMock,
  };
});

function createMockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const mql = {
    media: '(width < 40rem)',
    get matches() { return matches; },
    addEventListener: vi.fn((type: string, cb: (event: MediaQueryListEvent) => void) => {
      if (type === 'change') listeners.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: (event: MediaQueryListEvent) => void) => {
      if (type === 'change') listeners.delete(cb);
    }),
  };
  const stub = vi.fn((query: string) => ({
    ...mql,
    media: query,
    get matches() { return query === '(width < 40rem)' ? matches : false; },
  }));
  vi.stubGlobal('matchMedia', stub);
  return {
    setMatches(next: boolean) {
      matches = next;
      const event = { matches: next, media: '(width < 40rem)' } as MediaQueryListEvent;
      for (const listener of listeners) listener(event);
    },
  };
}

beforeEach(async () => {
  await inkDb.open();
  useInkStore.setState(useInkStore.getInitialState(), true);
  useInkStore.setState({ workspaceSettings: { ...defaultWorkspaceSettings } });
  mountSpringLensMock.mockReset();
  mountSpringLensMock.mockReturnValue({
    sync: vi.fn(),
    setLiquidPreview: vi.fn(),
    destroy: vi.fn(),
  });
});

afterEach(async () => {
  cleanup();
  await useInkStore.getState().flushPersistence();
  await inkDb.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SettingsModal mobile vs desktop layout', () => {
  it('configures horizontal tablist, spring lens, pinned top-right close button, scrollIntoView, and about version metadata on mobile', () => {
    createMockMatchMedia(true);
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const onClose = vi.fn();

    const { container } = render(<SettingsModal onClose={onClose} />);

    const tablist = screen.getByRole('tablist', { name: '设置分类' });
    expect(tablist.getAttribute('aria-orientation')).toBe('horizontal');

    expect(mountSpringLensMock).toHaveBeenCalledWith(
      tablist,
      expect.objectContaining({
        axis: 'x',
        trackPointer: false,
      }),
    );

    const closeButtons = screen.getAllByRole('button', { name: '关闭' });
    expect(closeButtons).toHaveLength(1);
    expect(container.querySelector('.settings-rail-head .ink-dialog-close-btn')).toBe(closeButtons[0]);
    expect(container.querySelector('.settings-header .ink-dialog-close-btn')).toBeNull();
    fireEvent.click(closeButtons[0]);
    expect(onClose).toHaveBeenCalledOnce();

    expect(container.querySelector('footer.settings-rail-version')).toBeNull();

    scrollIntoView.mockClear();
    const syncTab = screen.getByRole('tab', { name: '云同步与服务器' });
    fireEvent.click(syncTab);
    expect(scrollIntoView).toHaveBeenCalledWith({ inline: 'nearest', block: 'nearest' });

    const aboutTab = screen.getByRole('tab', { name: '关于与许可证' });
    fireEvent.click(aboutTab);
    const panel = screen.getByRole('tabpanel');
    expect(panel.textContent).toContain(`v${APP_VERSION}`);
    expect(panel.textContent).toContain('AGPL-3.0');
    expect(panel.querySelector('.folven-beta-badge')?.textContent).toBe('Beta');
  });

  it('preserves vertical tablist, pointer-tracked spring lens, content-header close button, and rail footer on desktop', () => {
    createMockMatchMedia(false);
    const onClose = vi.fn();

    const { container } = render(<SettingsModal onClose={onClose} />);

    const tablist = screen.getByRole('tablist', { name: '设置分类' });
    expect(tablist.getAttribute('aria-orientation')).toBe('vertical');

    expect(mountSpringLensMock).toHaveBeenCalledWith(
      tablist,
      expect.objectContaining({
        axis: 'y',
        trackPointer: true,
      }),
    );

    const closeButtons = screen.getAllByRole('button', { name: '关闭' });
    expect(closeButtons).toHaveLength(1);
    expect(container.querySelector('.settings-header .ink-dialog-close-btn')).toBe(closeButtons[0]);
    expect(container.querySelector('.settings-rail-head .ink-dialog-close-btn')).toBeNull();

    const footer = container.querySelector('footer.settings-rail-version');
    expect(footer).not.toBeNull();
    expect(footer?.textContent).toContain(`v${APP_VERSION}`);
  });

  it('switches cleanly between desktop and mobile across the 40rem breakpoint without losing the active tab', () => {
    const media = createMockMatchMedia(false);
    const { container } = render(<SettingsModal initialTab="sync" onClose={vi.fn()} />);

    const tablist = screen.getByRole('tablist', { name: '设置分类' });
    expect(tablist.getAttribute('aria-orientation')).toBe('vertical');
    expect(screen.getByRole('tab', { name: '云同步与服务器' }).getAttribute('aria-selected')).toBe('true');

    act(() => {
      media.setMatches(true);
    });

    expect(tablist.getAttribute('aria-orientation')).toBe('horizontal');
    expect(screen.getByRole('tab', { name: '云同步与服务器' }).getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('.settings-rail-head .ink-dialog-close-btn')).not.toBeNull();
    expect(container.querySelector('.settings-header .ink-dialog-close-btn')).toBeNull();
    expect(mountSpringLensMock).toHaveBeenLastCalledWith(
      tablist,
      expect.objectContaining({ axis: 'x', trackPointer: false }),
    );

    act(() => {
      media.setMatches(false);
    });

    expect(tablist.getAttribute('aria-orientation')).toBe('vertical');
    expect(screen.getByRole('tab', { name: '云同步与服务器' }).getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('.settings-header .ink-dialog-close-btn')).not.toBeNull();
    expect(container.querySelector('.settings-rail-head .ink-dialog-close-btn')).toBeNull();
    expect(mountSpringLensMock).toHaveBeenLastCalledWith(
      tablist,
      expect.objectContaining({ axis: 'y', trackPointer: true }),
    );
  });
});
