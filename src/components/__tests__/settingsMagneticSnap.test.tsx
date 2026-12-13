// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useInkStore } from '../../store/useInkStore';
import { SettingsModal } from '../SettingsModal';

vi.mock('../Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

it('displays a magnetic snap switch and updates the preference in both directions', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useInkStore.setState(useInkStore.getInitialState(), true);
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);

  try {
    await act(() => root.render(<SettingsModal onClose={vi.fn()} />));
    const inputTab = Array.from(mount.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent === '触控笔与输入');
    expect(inputTab).toBeDefined();
    await act(() => inputTab!.click());

    const label = Array.from(mount.querySelectorAll('label')).find((item) => item.textContent === '图形与直线轻微磁吸');
    const toggle = label?.control as HTMLInputElement | undefined;
    expect(toggle?.getAttribute('role')).toBe('switch');
    expect(toggle?.checked).toBe(true);

    await act(() => toggle!.click());
    expect(toggle?.checked).toBe(false);
    expect(useInkStore.getState().magneticSnapEnabled).toBe(false);

    await act(() => toggle!.click());
    expect(toggle?.checked).toBe(true);
    expect(useInkStore.getState().magneticSnapEnabled).toBe(true);
  } finally {
    await act(() => root.unmount());
    mount.remove();
    await useInkStore.getState().flushPersistence();
    vi.unstubAllGlobals();
  }
});
