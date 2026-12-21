// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogoutConfirmModals, requestAccountLogout, SessionRevokedGate } from '../LogoutConfirmModals';

const pendingTitle = '还有未上传的更改';
const cacheTitle = '是否清空本机缓存的数据？';
const waitLabel = '等待同步完成';
const skipLabel = '跳过同步，继续退出';
const wipeLabel = '清空本机缓存并退出';
const keepLabel = '保留本机缓存并退出';
const dialogMethods = (['showModal', 'close'] as const).filter((method) => !(method in HTMLDialogElement.prototype));

beforeEach(() => {
  for (const method of dialogMethods) {
    Object.defineProperty(HTMLDialogElement.prototype, method, {
      configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal'; },
    });
  }
});

afterEach(() => {
  cleanup();
  for (const method of dialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
});

async function openLogout(count: number) {
  const countPending = vi.fn().mockResolvedValue(count);
  const flushPending = vi.fn<ComponentProps<typeof LogoutConfirmModals>['flushPending']>().mockResolvedValue(undefined);
  const onLogout = vi.fn<ComponentProps<typeof LogoutConfirmModals>['onLogout']>().mockResolvedValue(undefined);
  render(<LogoutConfirmModals countPending={countPending} flushPending={flushPending} onLogout={onLogout} />);
  await act(async () => { requestAccountLogout(); });
  return { countPending, flushPending, onLogout };
}

async function click(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}

describe('account logout confirmation', () => {
  it('delegates to the safe offline wizard when supplied by the app', async () => {
    const onRequestOfflineDetach = vi.fn();
    const countPending = vi.fn();
    const onLogout = vi.fn();
    render(<LogoutConfirmModals countPending={countPending} flushPending={vi.fn()} onLogout={onLogout} onRequestOfflineDetach={onRequestOfflineDetach} />);
    await act(async () => { requestAccountLogout(); });
    expect(onRequestOfflineDetach).toHaveBeenCalledOnce();
    expect(countPending).not.toHaveBeenCalled();
    expect(onLogout).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('skips the pending dialog with an empty queue and cancels without logging out', async () => {
    const { countPending, flushPending, onLogout } = await openLogout(0);
    expect(countPending).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog', { name: pendingTitle })).toBeNull();
    expect(screen.getByRole('dialog', { name: cacheTitle })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }));
    await click('取消');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(flushPending).not.toHaveBeenCalled();
    expect(onLogout).not.toHaveBeenCalled();
  });

  it('shows the pending count, updates progress and advances after the upload finishes', async () => {
    const { flushPending, onLogout } = await openLogout(4);
    let updateProgress!: (remaining: number) => void;
    let resolveFlush!: () => void;
    flushPending.mockImplementation((update) => new Promise((resolve) => {
      updateProgress = update;
      resolveFlush = resolve;
    }));

    expect(screen.getByRole('dialog', { name: pendingTitle })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('4 项');
    await click(waitLabel);
    expect(screen.getByRole<HTMLProgressElement>('progressbar', { name: '同步进度' }).value).toBe(0);
    act(() => updateProgress(2));
    expect(screen.getByRole('status').textContent).toContain('2 项');
    expect(screen.getByRole<HTMLProgressElement>('progressbar').value).toBe(50);
    expect(screen.queryByRole('dialog', { name: cacheTitle })).toBeNull();
    await act(async () => { resolveFlush(); });
    expect(screen.getByRole('dialog', { name: cacheTitle })).toBeTruthy();
    expect(onLogout).not.toHaveBeenCalled();
  });

  it('reports a sync failure and lets the user skip to the cache choice', async () => {
    const { flushPending, onLogout } = await openLogout(2);
    flushPending.mockRejectedValueOnce(new Error('offline'));
    await click(waitLabel);
    expect(screen.getByRole('alert').textContent).toContain('同步未完成');
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
    await click(skipLabel);
    expect(screen.getByRole('dialog', { name: cacheTitle })).toBeTruthy();
    expect(onLogout).not.toHaveBeenCalled();
  });

  it.each([skipLabel, '取消'])('ignores a late upload callback after %s', async (action) => {
    const { flushPending, onLogout } = await openLogout(1);
    let finish!: () => void;
    let signal!: AbortSignal;
    flushPending.mockImplementation((update, syncSignal) => new Promise((resolve) => {
      signal = syncSignal;
      finish = () => { update(0); resolve(); };
    }));
    await click(waitLabel);
    await click(action);
    expect(signal.aborted).toBe(true);
    await act(async () => { finish(); });
    expect(screen.queryByRole('dialog', { name: pendingTitle })).toBeNull();
    expect(Boolean(screen.queryByRole('dialog', { name: cacheTitle }))).toBe(action === skipLabel);
    expect(onLogout).not.toHaveBeenCalled();
  });

  it.each([
    [wipeLabel, 'wipe'],
    [keepLabel, 'keep-locked'],
  ] as const)('submits the chosen cache disposition for %s', async (button, disposition) => {
    const { flushPending, onLogout } = await openLogout(3);
    await click(skipLabel);
    expect(flushPending).not.toHaveBeenCalled();
    const choice = screen.getByRole('button', { name: button });
    const description = document.getElementById(choice.getAttribute('aria-describedby') ?? '');
    expect(description?.textContent).toContain(disposition === 'wipe' ? '公共设备建议清空' : '仅再次登录当前账号');
    await click(button);
    expect(onLogout).toHaveBeenCalledExactlyOnceWith(disposition);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('session revoked gate', () => {
  it('offers reauthentication as its only action', () => {
    const onLogin = vi.fn();
    render(<SessionRevokedGate onLogin={onLogin} />);
    expect(screen.getByRole('main', { name: '登录已失效' }).classList.contains('ink-session-revoked-gate')).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: '登录已失效' }));
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '重新登录' }));
    expect(onLogin).toHaveBeenCalledOnce();
  });
});
