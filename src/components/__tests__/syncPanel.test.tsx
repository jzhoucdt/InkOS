// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDb } from '../../db/inkDb';
import {
  assertDiagnosticSanity,
  registerLocalDevice,
  resetDeviceSyncState,
  updateDeviceRecord,
  type DiagnosticPackage,
} from '../../sync/deviceSyncState';
import { SyncPanel } from '../SyncPanel';

function noop(): void { /* noop */ }

describe('设备同步面板 SyncPanel', () => {
  let mount: HTMLDivElement;
  let root: Root;

  async function render(children: ReactNode) {
    await act(() => root.render(children));
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    resetDeviceSyncState();
    await inkDb.open();
    mount = document.body.appendChild(document.createElement('div'));
    root = createRoot(mount);
  });

  afterEach(async () => {
    await act(() => root.unmount());
  });

  it('渲染本机设备行，高亮本机，展示状态与待推/重试计数', async () => {
    const local = await registerLocalDevice(undefined, 'Windows');
    updateDeviceRecord(local.deviceId, {
      status: 'error',
      failureReason: '连接超时',
      pendingCount: 4,
      retries: 2,
      lastSuccessAt: 1700000000000,
    });
    await render(<SyncPanel onResync={noop} />);

    const row = mount.querySelector<HTMLLIElement>('[data-device-local="true"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('Windows');
    expect(row?.textContent).toContain('本机');
    expect(row?.textContent).toContain('失败原因：连接超时');
    expect(row?.textContent).toContain('待推 4 条 · 重试 2 次');
  });

  it('重同步按钮触发注入回调；导出诊断包生成不含原始载荷的 JSON', async () => {
    const local = await registerLocalDevice(undefined, 'macOS');
    updateDeviceRecord(local.deviceId, { status: 'idle', pendingCount: 1 });
    const onResync = vi.fn();
    let exported: { pkg: DiagnosticPackage; fileName: string } | undefined;
    await render(<SyncPanel onResync={onResync}
      onExportDiagnostics={(pkg, fileName) => { exported = { pkg, fileName }; }} />);

    const buttons = [...mount.querySelectorAll<HTMLButtonElement>('button')];
    const resync = buttons.find((button) => button.textContent?.includes('重同步'))!;
    const exportBtn = buttons.find((button) => button.textContent?.includes('导出诊断包'))!;
    resync.click();
    expect(onResync).toHaveBeenCalledTimes(1);

    exportBtn.click();
    expect(exported).toBeDefined();
    const pkg = exported!.pkg;
    assertDiagnosticSanity(pkg);
    expect(pkg.devices).toHaveLength(1);
    expect(pkg.pendingOpTotal).toBe(1);
    expect(exported!.fileName).toMatch(/^inkos-sync-diagnostic-.*\.json$/);
  });
});
