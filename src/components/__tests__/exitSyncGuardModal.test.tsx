// @vitest-environment jsdom
import { act } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExitDirtyState } from '../../sync/exitSyncGuard';
import { ExitSyncGuardModal } from '../ExitSyncGuardModal';

const waitLabel = '等待同步完成并自动退出（推荐）';
const nowLabel = '立即退出（下次打开继续同步）';
const clean: ExitDirtyState = { pendingSyncOps: 0, hasActiveUploads: false, dirtyLocalPersistence: false };
const missing = (['showModal', 'close'] as const).filter((method) => !(method in HTMLDialogElement.prototype));

beforeEach(() => {
  vi.useFakeTimers();
  for (const method of missing) {
    Object.defineProperty(HTMLDialogElement.prototype, method, {
      configurable: true, value(this: HTMLDialogElement) { this.open = method === 'showModal'; },
    });
  }
});

afterEach(() => {
  cleanup();
  for (const method of missing) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
  vi.useRealTimers();
});

async function mountGuard(initial: Partial<ExitDirtyState>) {
  const dirty = { ...clean, ...initial };
  const unlisten = vi.fn();
  const invoke = vi.fn(async (_command: string) => {});
  const listen = vi.fn(async (_event: string, _handler: () => void) => unlisten);
  const deps = {
    listen: (handler: () => void) => listen('app-close-requested', handler),
    exit: () => invoke('exit_app'),
    readState: vi.fn(async () => ({ ...dirty })),
    flush: vi.fn(async () => { dirty.dirtyLocalPersistence = false; }),
    push: vi.fn(async () => {}),
    persistPending: vi.fn(async (_state: ExitDirtyState) => {}),
  };
  const view = render(<ExitSyncGuardModal {...deps} />);
  const requestClose = () => act(async () => { listen.mock.calls.at(-1)![1](); });
  await requestClose();
  function expectExit() {
    expect(unlisten).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('exit_app');
    expect(unlisten).toHaveBeenCalledBefore(invoke);
  }
  return { ...deps, dirty, requestClose, expectExit, unlisten, invoke, view, listener: listen };
}

async function click(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe('desktop exit guard', () => {
  it('silently unlistens before invoking exit_app once for a clean window', async () => {
    const guard = await mountGuard({});
    await guard.requestClose();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(guard.flush).not.toHaveBeenCalled();
    guard.expectExit();
  });

  it.each([
    { pendingSyncOps: 3 },
    { hasActiveUploads: true },
    { dirtyLocalPersistence: true },
  ])('offers exactly three actions and cancels without exiting for %o', async (state) => {
    const guard = await mountGuard(state);
    await guard.requestClose();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([waitLabel, nowLabel, '取消']);
    await click('取消');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(guard.unlisten).not.toHaveBeenCalled();
    expect(guard.invoke).not.toHaveBeenCalled();
    await guard.requestClose();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('flushes before pushing, tracks progress during the push, and waits for the last file upload', async () => {
    const guard = await mountGuard({ pendingSyncOps: 4, hasActiveUploads: true, dirtyLocalPersistence: true });
    let complete!: () => void;
    guard.push.mockImplementation(() => new Promise<void>((resolve) => { complete = resolve; }));
    await click(waitLabel);
    expect(guard.flush).toHaveBeenCalledBefore(guard.push);
    const bar = screen.getByRole('progressbar');
    const start = Number(bar.getAttribute('aria-valuenow'));
    guard.dirty.pendingSyncOps = 2;
    await advance(1000);
    expect(screen.getByRole('status').textContent).toContain('2 条更改待同步');
    expect(Number(bar.getAttribute('aria-valuenow'))).toBeGreaterThan(start);
    guard.dirty.pendingSyncOps = 0;
    await act(async () => { complete(); });
    expect(screen.getByRole('status').textContent).toContain('文件上传中');
    expect(guard.invoke).not.toHaveBeenCalled();
    guard.dirty.hasActiveUploads = false;
    await advance(500);
    guard.expectExit();
    expect(guard.persistPending).not.toHaveBeenCalled();
  });

  it('pushes operations created by flushing a previously local-only edit', async () => {
    const guard = await mountGuard({ dirtyLocalPersistence: true });
    guard.flush.mockImplementation(async () => { Object.assign(guard.dirty, clean, { pendingSyncOps: 1 }); });
    guard.push.mockImplementation(async () => { guard.dirty.pendingSyncOps = 0; });
    await click(waitLabel);
    expect(guard.push).toHaveBeenCalledOnce();
    guard.expectExit();
  });

  it('persists the latest count after 45 seconds even when the sync request hangs', async () => {
    const guard = await mountGuard({ pendingSyncOps: 6 });
    guard.push.mockImplementation(() => new Promise<void>(() => {}));
    await click(waitLabel);
    guard.dirty.pendingSyncOps = 2;
    await advance(44_999);
    expect(guard.invoke).not.toHaveBeenCalled();
    await advance(1);
    expect(guard.persistPending).toHaveBeenCalledExactlyOnceWith({ ...clean, pendingSyncOps: 2 });
    expect(guard.persistPending).toHaveBeenCalledBefore(guard.unlisten);
    guard.expectExit();
  });

  it('flushes and records unfinished work before immediate exit', async () => {
    const guard = await mountGuard({ pendingSyncOps: 3, dirtyLocalPersistence: true });
    await click(nowLabel);
    expect(guard.flush).toHaveBeenCalledBefore(guard.persistPending);
    expect(guard.persistPending).toHaveBeenCalledBefore(guard.unlisten);
    expect(guard.push).not.toHaveBeenCalled();
    guard.expectExit();
  });

  it.each(['取消', nowLabel])('ignores late sync completion after selecting %s during a push', async (action) => {
    const guard = await mountGuard({ pendingSyncOps: 3 });
    let complete!: () => void;
    guard.push.mockImplementation(() => new Promise<void>((resolve) => { complete = resolve; }));
    await click(waitLabel);
    await click(action);
    guard.dirty.pendingSyncOps = 0;
    complete();
    await advance(46_000);
    if (action === nowLabel) guard.expectExit();
    else {
      expect(guard.invoke).not.toHaveBeenCalled();
      expect(guard.persistPending).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });

  it.each(['persistPending', 'flush'] as const)('keeps the window open if %s fails', async (step) => {
    const guard = await mountGuard({ pendingSyncOps: 2 });
    guard[step].mockRejectedValueOnce(new Error('disk full'));
    await click(nowLabel);
    expect(screen.getByRole('alert').textContent).toContain('保存失败');
    expect(guard.unlisten).not.toHaveBeenCalled();
    expect(guard.invoke).not.toHaveBeenCalled();
    await click(nowLabel);
    guard.expectExit();
  });

  it('re-arms the close listener after a failed native exit', async () => {
    const guard = await mountGuard({ pendingSyncOps: 1 });
    guard.invoke.mockRejectedValueOnce(new Error('native command failed'));
    await click(nowLabel);
    expect(guard.listener).toHaveBeenCalledTimes(2);
    await click('取消');
    Object.assign(guard.dirty, clean);
    await guard.requestClose();
    expect(guard.unlisten).toHaveBeenCalledTimes(2);
    expect(guard.invoke).toHaveBeenCalledTimes(2);
    expect(guard.unlisten.mock.invocationCallOrder[1]).toBeLessThan(guard.invoke.mock.invocationCallOrder[1]);
  });

  it('stops polling and removes the listener when unmounted', async () => {
    const guard = await mountGuard({ hasActiveUploads: true });
    await click(waitLabel);
    guard.view.unmount();
    await advance(46_000);
    expect(guard.unlisten).toHaveBeenCalledOnce();
    expect(guard.invoke).not.toHaveBeenCalled();
  });
});
