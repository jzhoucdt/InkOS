import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { InkOSDB } from '../../db/inkDb';
import {
  assertDiagnosticSanity,
  buildDiagnosticPackage,
  ensureLocalDeviceId,
  flushPendingOnce,
  getDeviceRecord,
  listDeviceRecords,
  registerLocalDevice,
  resetDeviceSyncState,
  updateDeviceRecord,
  subscribeDeviceRecords,
} from '../deviceSyncState';

interface Op {
  opId: string;
  timestamp: number;
}

let db: InkOSDB | undefined;

afterEach(async () => {
  resetDeviceSyncState();
  if (!db) return;
  db.close();
  await db.delete();
  db = undefined;
});

describe('本机设备标识持久化', () => {
  it('首次生成 UUID，写入 kv；再次读取复用同一标识', async () => {
    db = new InkOSDB(`device-state-${crypto.randomUUID()}`);
    await db.open();

    const first = await ensureLocalDeviceId(db.kv);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    const second = await ensureLocalDeviceId(db.kv);
    expect(second).toBe(first);

    const row = await db.kv.get('device-sync:device-id');
    expect(row?.value).toBe(first);
  });

  it('registerLocalDevice 幂等：重复登记不重置已有记录', async () => {
    db = new InkOSDB(`device-state-${crypto.randomUUID()}`);
    await db.open();
    const first = await registerLocalDevice(db.kv, 'Windows');
    updateDeviceRecord(first.deviceId, { status: 'error', failureReason: '网络中断', pendingCount: 3 });
    const second = await registerLocalDevice(db.kv, 'Windows');
    expect(second.deviceId).toBe(first.deviceId);
    expect(second.status).toBe('error');
    expect(second.failureReason).toBe('网络中断');
    expect(second.pendingCount).toBe(3);
  });
});

describe('设备记录注册表', () => {
  it('按 deviceId 字典序稳定排序，更新回流正确字段', async () => {
    await registerLocalDevice(undefined, 'macOS');
    updateDeviceRecord('device-zz', { status: 'syncing', pendingCount: 5, retries: 2 });
    updateDeviceRecord('device-aa', { status: 'offline', lastSuccessAt: 1700000000000 });

    const records = listDeviceRecords();
    const ids = records.map((record) => record.deviceId);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toContain('device-aa');
    expect(ids).toContain('device-zz');
    const aa = getDeviceRecord('device-aa');
    expect(aa?.status).toBe('offline');
    expect(aa?.pendingCount).toBe(0);
    expect(aa?.retries).toBe(0);
  });
});

describe('手动重同步 flush 编排', () => {
  const ops: Op[] = [
    { opId: 'op-1', timestamp: 1 },
    { opId: 'op-2', timestamp: 2 },
    { opId: 'op-3', timestamp: 3 },
  ];

  it('整批成功：committed 守恒，cursor 不重复推进', async () => {
    const result = await flushPendingOnce({
      pending: ops,
      commit: async (batch) => ({
        committedOpIds: batch.map((op) => op.opId),
        cursors: batch.map((_, index) => index + 1),
      }),
    });
    expect(result.committed.map((op) => op.opId)).toEqual(['op-1', 'op-2', 'op-3']);
    expect(result.remaining).toEqual([]);
    expect(result.advancedCursors).toBe(3);
  });

  it('半写：前半批成功，后半批原样保留，不丢 pending', async () => {
    const result = await flushPendingOnce({
      pending: ops,
      commit: async (batch) => ({
        committedOpIds: [batch[0].opId, batch[1].opId, undefined],
        cursors: [11, 12],
      }),
    });
    expect(result.committed.map((op) => op.opId)).toEqual(['op-1', 'op-2']);
    expect(result.remaining.map((op) => op.opId)).toEqual(['op-3']);
    expect(result.advancedCursors).toBe(2);
    // 守恒：成功 + 保留 = 原始数量，opId 集合无遗漏
    expect(result.committed.length + result.remaining.length).toBe(ops.length);
  });

  it('提交返回重复游标时拒绝，防止重复推进 cursor', async () => {
    await expect(flushPendingOnce({
      pending: ops,
      commit: async (batch) => ({
        committedOpIds: batch.map((op) => op.opId),
        cursors: [5, 5, 6],
      }),
    })).rejects.toThrow('游标重复推进');
  });

  it('空 pending 直接返回，不产生游标推进', async () => {
    const result = await flushPendingOnce({ pending: [], commit: async () => ({ committedOpIds: [], cursors: [] }) });
    expect(result).toEqual({ committed: [], remaining: [], advancedCursors: 0 });
  });
});

describe('诊断包', () => {
  it('只聚合状态与计数，不含原始笔画/实体载荷', async () => {
    await registerLocalDevice(undefined, 'Windows');
    updateDeviceRecord('device-peer', {
      status: 'error',
      failureReason: '连接超时',
      pendingCount: 4,
      retries: 3,
      lastFailureAt: 1700000000000,
    });
    const pkg = buildDiagnosticPackage({ now: 1700000001000 });
    assertDiagnosticSanity(pkg);
    expect(pkg.schemaVersion).toBe(1);
    expect(pkg.pendingOpTotal).toBe(4);
    expect(pkg.recentFailureReasons).toEqual(['连接超时']);
    expect(pkg.devices).toHaveLength(2);
    // 设备条目不得携带 value / points 等载荷键
    for (const device of pkg.devices) {
      expect('value' in device).toBe(false);
      expect('points' in device).toBe(false);
    }
  });

  it('sanity 自检会拒绝携带原始载荷的对象', () => {
    const malicious = buildDiagnosticPackage({});
    (malicious as unknown as { value: unknown }).value = { points: [{ x: 1, y: 2 }] };
    expect(() => assertDiagnosticSanity(malicious)).toThrow('原始载荷');
  });
});

it('notifies registry subscribers on mutations and supports unsubscribe', async () => {
  const records: unknown[] = [];
  const unsubscribe = subscribeDeviceRecords(() => records.push(listDeviceRecords()));
  const local = await registerLocalDevice();
  updateDeviceRecord(local.deviceId, { status: 'syncing', pendingCount: 3 });
  updateDeviceRecord(local.deviceId, { status: 'idle', pendingCount: 0 });
  resetDeviceSyncState();
  expect(records).toHaveLength(4);
  expect(records[1]).toEqual([expect.objectContaining({ status: 'syncing', pendingCount: 3 })]);
  expect(records[2]).toEqual([expect.objectContaining({ status: 'idle', pendingCount: 0 })]);
  unsubscribe();
  await registerLocalDevice();
  expect(records).toHaveLength(4);
});
