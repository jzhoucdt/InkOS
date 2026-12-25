// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Popover } from '../../components/Popover';
import {
  getNativeWebPaneOverlayFreezeCount,
  useNativeWebPaneOverlayFreeze,
  useNativeWebPaneOverlayFrozen,
} from '../nativePaneOverlayFreeze';

function Overlay({ active }: { active: boolean }) {
  useNativeWebPaneOverlayFreeze(active);
  return <span data-testid="overlay-state">{String(useNativeWebPaneOverlayFrozen())}</span>;
}

afterEach(() => {
  cleanup();
  expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
});

describe('native WebPane overlay freeze registry', () => {
  it('ref-counts overlapping overlays and cleans up when they close or unmount', () => {
    const view = render(<><Overlay active /><Overlay active /></>);
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(2);
    expect(screen.getAllByTestId('overlay-state')[0].textContent).toBe('true');

    view.rerender(<><Overlay active={false} /><Overlay active /></>);
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(1);
    view.rerender(<Overlay active={false} />);
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
    expect(screen.getByTestId('overlay-state').textContent).toBe('false');
  });

  it('registers a Popover only while its menu is open', async () => {
    render(<Popover label="更多操作" trigger={<span>menu</span>}><button type="button">item</button></Popover>);
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '更多操作' })); });
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '更多操作' })); });
    expect(getNativeWebPaneOverlayFreezeCount()).toBe(0);
  });
});

