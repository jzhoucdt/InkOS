// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import { newDocument } from '../../store/library';
import { useInkStore } from '../../store/useInkStore';
import type { SnapshotKind, WorkspaceSnapshot } from '../../types/ink';
import { TimeMachineDrawer, type TimeMachineRestoreStatus } from '../TimeMachineDrawer';

const doc = newDocument('board', '热学笔记', 'time-machine-drawer');

function snapshot(id: string, label: string, kind: SnapshotKind, createdAt: number): WorkspaceSnapshot {
  return {
    id, workspaceId: doc.id, kind, label, createdAt,
    summary: {
      strokesDelta: kind === 'manual' ? 2 : 0, notesDelta: 0, clipsDelta: 0, linksDelta: 0,
      totalStrokes: 2, totalNotes: 0, totalClips: 0, totalLinks: 0,
    },
    payload: {
      rootDoc: { id: doc.id }, childDocs: [], strokesByTarget: {}, notesByTarget: {},
      clipsByTarget: {}, imagesByTarget: {}, spatialLinks: [],
    },
  };
}

describe('Time Machine drawer', () => {
  let mount: HTMLDivElement;
  let root: Root;
  const onRestore = vi.fn();
  const onClose = vi.fn();
  const backups = Array.from({ length: 5 }, (_, i) => snapshot(`backup-${i}`, `版本 ${i}`, i === 4 ? 'safety' : 'auto', i));

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await inkDb.open();
    useInkStore.setState(useInkStore.getInitialState(), true);
    onRestore.mockClear();
    onClose.mockClear();
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    await inkDb.delete();
    mount.remove();
    vi.unstubAllGlobals();
  });

  async function render(snapshots: WorkspaceSnapshot[]) {
    await inkDb.workspaceSnapshots.bulkPut(snapshots);
    await act(async () => {
      root.render(<TimeMachineDrawer doc={doc} onClose={onClose} restoring={false} onRestore={onRestore} />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(useInkStore.getState().workspaceSnapshots).toHaveLength(snapshots.length));
    });
  }

  function button(label: string) {
    const match = [...mount.querySelectorAll<HTMLButtonElement>('button')].find((element) =>
      (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label);
    expect(match, `button ${label}`).toBeDefined();
    return match!;
  }

  function autoHeading() {
    return mount.querySelector<HTMLButtonElement>('.tm-auto-heading')!;
  }

  function visibleBackups() {
    return Array.from(mount.querySelectorAll('.tm-auto-row .tm-snapshot-label'), (label) => label.textContent);
  }

  it('shows restore progress and cancellation beside the disabled restore action, then reports the rollback', async () => {
    const milestone = snapshot('restore-progress', '恢复测试', 'manual', 1);
    const onCancelRestore = vi.fn();
    await render([milestone]);
    const renderStatus = (restoreStatus: TimeMachineRestoreStatus) => act(() => root.render(
      <TimeMachineDrawer doc={doc} onClose={onClose} onRestore={onRestore} onCancelRestore={onCancelRestore}
        restoring={restoreStatus.kind === 'running'} restoreStatus={restoreStatus} />,
    ));

    await renderStatus({ kind: 'running', cancelling: false, progress: { collection: 'strokes', processed: 100, total: 480 } });
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('笔迹 100/480');
    expect(button('恢复整个工作区到 恢复测试').disabled).toBe(true);
    await act(() => button('取消恢复').click());
    expect(onCancelRestore).toHaveBeenCalledOnce();

    await renderStatus({ kind: 'cancelled', message: '已取消恢复 · 已回滚到恢复前状态' });
    expect(mount.querySelector('[role="status"]')?.textContent).toContain('已回滚到恢复前状态');
    expect(button('恢复整个工作区到 恢复测试').disabled).toBe(false);
  });

  it('pins named milestones above the latest three backups and lets the user expand or collapse them', async () => {
    const milestone = snapshot('milestone', '完成推导', 'manual', -1);
    await render([...backups, milestone]);

    const sections = Array.from(mount.querySelectorAll('.tm-timeline > section'));
    expect(sections[0].textContent).toContain('命名里程碑');
    expect(sections[0].textContent).toContain('云端硬盘永久保留');
    expect(sections[0].textContent).toContain('完成推导');
    expect(sections[0].textContent).toContain('+2 笔迹');
    expect(sections[0].querySelector('.tm-count-badge')?.textContent).toBe('1');
    expect(autoHeading().textContent).toContain('自动备份 · 5 / 40');
    expect(autoHeading().getAttribute('aria-expanded')).toBe('false');
    expect(visibleBackups()).toEqual(['版本 4', '版本 3', '版本 2']);
    expect(sections[1].textContent).toContain('安全保底');
    expect(mount.querySelector('footer')?.textContent).toBe('自动快照仅存本机 · 滚动保留最近 40 版');

    await act(() => button('展开全部 5 条自动备份').click());
    expect(autoHeading().getAttribute('aria-expanded')).toBe('true');
    expect(visibleBackups()).toEqual(['版本 4', '版本 3', '版本 2', '版本 1', '版本 0']);
    await act(() => autoHeading().click());
    expect(autoHeading().getAttribute('aria-expanded')).toBe('false');
    expect(visibleBackups()).toEqual([]);
    await act(() => autoHeading().click());
    expect(visibleBackups()).toHaveLength(5);

    await act(() => button('恢复整个工作区到 完成推导').click());
    expect(onRestore).toHaveBeenCalledExactlyOnceWith(milestone.id);
  });

  it('expands all backups without milestones and previews and deletes a safety backup', async () => {
    await render(backups);

    expect(mount.querySelector('.tm-milestone-empty')?.textContent).toBe('尚无命名里程碑，可在重要节点手动保存');
    expect(autoHeading().getAttribute('aria-expanded')).toBe('true');
    expect(visibleBackups()).toHaveLength(5);

    await act(async () => {
      button('预览 版本 4').click();
      await vi.waitFor(() => expect(useInkStore.getState().timeMachinePreview?.snapshot.id).toBe('backup-4'));
    });
    expect(button('预览 版本 4').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      button('删除 版本 4').click();
      await vi.waitFor(() => expect(useInkStore.getState().workspaceSnapshots).toHaveLength(4));
    });
    expect(await inkDb.workspaceSnapshots.get('backup-4')).toBeUndefined();
    expect(useInkStore.getState().timeMachinePreview).toBeNull();
    expect(autoHeading().textContent).toContain('自动备份 · 4 / 40');
  });

  it('renders a native modal dialog, handles Escape cancel respecting restoring, and restores focus to trigger', async () => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = '打开时光机';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const addedMethods: Array<'showModal' | 'close'> = [];
    for (const method of ['showModal', 'close'] as const) {
      if (!(method in HTMLDialogElement.prototype)) {
        Object.defineProperty(HTMLDialogElement.prototype, method, {
          configurable: true,
          writable: true,
          value(this: HTMLDialogElement) {
            this.open = method === 'showModal';
          },
        });
        addedMethods.push(method);
      }
    }
    const showModalSpy = vi.spyOn(HTMLDialogElement.prototype, 'showModal');

    try {
      await render([backups[0]]);

      const dialog = mount.querySelector('dialog');
      expect(dialog).not.toBeNull();
      expect(showModalSpy).toHaveBeenCalledOnce();
      expect(dialog?.getAttribute('aria-modal')).toBe('true');
      const labelledBy = dialog?.getAttribute('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      expect(document.getElementById(labelledBy!)?.textContent).toBe('版本时光机');
      expect(dialog?.contains(document.activeElement)).toBe(true);

      // Escape (cancel event) dismisses when idle
      const cancelIdle = new Event('cancel', { cancelable: true });
      dialog!.dispatchEvent(cancelIdle);
      expect(cancelIdle.defaultPrevented).toBe(true);
      expect(onClose).toHaveBeenCalledOnce();

      // Escape (cancel event) does not dismiss while restoring
      onClose.mockClear();
      await act(() => root.render(
        <TimeMachineDrawer doc={doc} onClose={onClose} restoring onRestore={onRestore} />,
      ));
      const cancelRestoring = new Event('cancel', { cancelable: true });
      dialog!.dispatchEvent(cancelRestoring);
      expect(cancelRestoring.defaultPrevented).toBe(true);
      expect(onClose).not.toHaveBeenCalled();

      // Unmounting restores focus to the trigger button
      await act(() => root.render(null));
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
      showModalSpy.mockRestore();
      for (const method of addedMethods) {
        delete (HTMLDialogElement.prototype as unknown as Record<string, unknown>)[method];
      }
    }
  });
});
