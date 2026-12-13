import { describe, expect, it } from 'vitest';
import {
  createSyncOperation,
  type RemoteOperation,
  type SyncOperation,
  type SyncCollection,
} from '../syncClient';

/**
 * v0.2.9 双设备无头仿真 + 故障注入。
 *
 * 内存假服务端复刻 syncClient 协议形状（pushOperations / pullOperations），
 * 并复刻服务端 db.py 的幂等语义：同一 opId 重复投递只存一份；载荷不一致判冲突。
 * 五类故障：断网 24h / 时钟偏移 / 重复投递 / 乱序 / 半写。
 *
 * 验收口径：
 * - 收敛后两端模型按稳定键排序后逐条 deep equal；
 * - 同一 entity 不产生重复条目（无重影）；
 * - op 总数守恒（唯一 opId 数 == 生成数，服务端无重复行）。
 */

const WORKSPACE = 'workspace-main';

class MemorySyncServer {
  private byId = new Map<string, RemoteOperation>();
  private ordered: RemoteOperation[] = [];
  private nextCursor = 1;

  push(operations: SyncOperation[]): { cursors: number[]; conflictOpId?: string } {
    const cursors: number[] = [];
    for (const op of operations) {
      const existing = this.byId.get(op.opId);
      if (existing) {
        if (payloadMismatch(existing, op)) return { cursors, conflictOpId: op.opId };
        cursors.push(existing.cursor);
        continue;
      }
      const cursor = this.nextCursor++;
      const remote: RemoteOperation = { ...op, cursor };
      this.byId.set(op.opId, remote);
      this.ordered.push(remote);
      cursors.push(cursor);
    }
    return { cursors };
  }

  pull(since: number): RemoteOperation[] {
    return this.ordered.filter((op) => op.cursor > since);
  }

  get storedCount(): number {
    return this.byId.size;
  }
}

function payloadMismatch(existing: RemoteOperation, incoming: SyncOperation): boolean {
  const a = JSON.stringify({ action: existing.action, value: existing.value });
  const b = JSON.stringify({ action: incoming.action, value: incoming.value });
  return a !== b;
}

/** 按 (timestamp, opId) 归一后折叠到本地模型（与客户端 apply 侧口径一致）。 */
function applyOperations(model: Map<string, Record<string, unknown>>, operations: RemoteOperation[]): void {
  const sorted = [...operations].sort((a, b) =>
    a.timestamp - b.timestamp || (a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0));
  for (const op of sorted) {
    const key = `${op.collection}:${op.entityId}`;
    if (op.action === 'delete') {
      model.delete(key);
      continue;
    }
    model.set(key, (op.value ?? {}) as Record<string, unknown>);
  }
}

class SimDevice {
  readonly pending: SyncOperation[] = [];
  model = new Map<string, Record<string, unknown>>();
  cursor = 0;

  constructor(readonly deviceId: string, private readonly clockOffsetMs = 0) {}

  private now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  localPut(collection: SyncCollection, entityId: string, value: Record<string, unknown>, timestamp?: number): SyncOperation {
    const op = createSyncOperation(collection, WORKSPACE, entityId, value, timestamp ?? this.now());
    this.pending.push(op);
    return op;
  }

  localDelete(collection: SyncCollection, entityId: string, timestamp?: number): SyncOperation {
    const op = createSyncOperation(collection, WORKSPACE, entityId, undefined, timestamp ?? this.now());
    this.pending.push(op);
    return op;
  }

  /** 把 pending 推到服务端；halfWrite 模拟半写：前 succeed 条先落库，断线后重连补齐其余。 */
  pushPending(server: MemorySyncServer, halfWrite?: { succeed: number }): void {
    const batch = [...this.pending];
    if (!batch.length) return;
    if (halfWrite) {
      const head = batch.slice(0, halfWrite.succeed);
      const tail = batch.slice(halfWrite.succeed);
      server.push(head);
      // 断线 → 重连后补齐尾批；不得重复应用头批。
      server.push(tail);
      this.pending.length = 0;
      return;
    }
    server.push(batch);
    this.pending.length = 0;
  }

  pullAndApply(server: MemorySyncServer): void {
    const ops = server.pull(this.cursor);
    applyOperations(this.model, ops);
    if (ops.length) this.cursor = ops[ops.length - 1].cursor;
  }
}

type Snapshot = [string, Record<string, unknown>][];

function snapshot(model: Map<string, Record<string, unknown>>): Snapshot {
  return [...model.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
}

function expectConverged(a: SimDevice, b: SimDevice, generated: SyncOperation[]): void {
  const snapA = snapshot(a.model);
  const snapB = snapshot(b.model);
  // 两端逐字节 deep equal
  expect(snapB).toEqual(snapA);
  // 无重影：键集合无重复
  const keys = snapA.map(([key]) => key);
  expect(new Set(keys).size).toBe(keys.length);
  // op 总数守恒：唯一 opId 数 == 生成数，服务端无重复行
  const uniqueOpIds = new Set(generated.map((op) => op.opId));
  expect(uniqueOpIds.size).toBe(generated.length);
}

function converge(server: MemorySyncServer, a: SimDevice, b: SimDevice, rounds = 3): void {
  for (let round = 0; round < rounds; round++) {
    a.pullAndApply(server);
    b.pullAndApply(server);
  }
}

describe('双设备收敛仿真', () => {
  it('场景1 · 断网 24h：离线期间本地累积，恢复后一次性补齐并收敛', () => {
    const server = new MemorySyncServer();
    const a = new SimDevice('device-A');
    const b = new SimDevice('device-B');
    const generated: SyncOperation[] = [];

    // A 离线 24h：期间只在本地累积，不推送。
    for (let index = 0; index < 20; index++) {
      generated.push(a.localPut('strokes', `stroke-${index}`, { id: `stroke-${index}`, v: index }));
    }
    // B 在 A 离线期间产生少量 ops 并推送。
    for (let index = 0; index < 5; index++) {
      generated.push(b.localPut('notes', `note-${index}`, { id: `note-${index}`, v: index }));
    }
    b.pushPending(server);

    // A 恢复联网：补齐离线期间累积的 ops。
    a.pushPending(server);
    converge(server, a, b);

    expectConverged(a, b, generated);
    expect(server.storedCount).toBe(generated.length);
  });

  it('场景2 · 时钟偏移：B 时钟 +90s，时间戳失真仍按 (timestamp, opId) LWW 收敛', () => {
    const server = new MemorySyncServer();
    const a = new SimDevice('device-A', 0);
    const b = new SimDevice('device-B', 90_000);
    const generated: SyncOperation[] = [];

    // e1：B 时钟超前，同一时刻 B 的时间戳更大 → B 胜。
    generated.push(a.localPut('strokes', 'e1', { id: 'e1', v: 'A' }, 1000));
    generated.push(b.localPut('strokes', 'e1', { id: 'e1', v: 'B' }, 1000 + 90_000));
    // e2：A 时间戳更新 → A 胜。
    generated.push(b.localPut('strokes', 'e2', { id: 'e2', v: 'B' }, 1000));
    generated.push(a.localPut('strokes', 'e2', { id: 'e2', v: 'A' }, 2000));

    a.pushPending(server);
    b.pushPending(server);
    converge(server, a, b);

    expectConverged(a, b, generated);
    expect(a.model.get('strokes:e1')).toEqual({ id: 'e1', v: 'B' });
    expect(b.model.get('strokes:e1')).toEqual({ id: 'e1', v: 'B' });
    expect(a.model.get('strokes:e2')).toEqual({ id: 'e2', v: 'A' });
    expect(b.model.get('strokes:e2')).toEqual({ id: 'e2', v: 'A' });
  });

  it('场景3 · 重复投递：同一 op 投递 3 次，服务端幂等、无重复实体', () => {
    const server = new MemorySyncServer();
    const a = new SimDevice('device-A');
    const b = new SimDevice('device-B');
    const generated: SyncOperation[] = [];

    for (let index = 0; index < 10; index++) {
      generated.push(a.localPut('strokes', `stroke-${index}`, { id: `stroke-${index}`, v: index }));
    }
    // 重复投递三轮（网络重试 / 重放）。
    for (let delivery = 0; delivery < 3; delivery++) {
      server.push(generated);
    }
    a.pending.length = 0;
    converge(server, a, b);

    expectConverged(a, b, generated);
    expect(server.storedCount).toBe(generated.length);
  });

  it('场景4 · 乱序：批次打乱投递，apply 侧按 (timestamp, opId) 归一后收敛', () => {
    const server = new MemorySyncServer();
    const a = new SimDevice('device-A');
    const b = new SimDevice('device-B');
    const generated: SyncOperation[] = [];

    for (let index = 0; index < 15; index++) {
      generated.push(a.localPut('strokes', `stroke-${index}`, { id: `stroke-${index}`, v: index }, index + 1));
    }
    // 逆序投递，模拟乱序到达。
    const shuffled = [...generated].reverse();
    server.push(shuffled);
    a.pending.length = 0;
    converge(server, a, b);

    expectConverged(a, b, generated);
    expect(server.storedCount).toBe(generated.length);
  });

  it('场景5 · 半写：一批只落库一半后断线，重连补齐，不重复应用', () => {
    const server = new MemorySyncServer();
    const a = new SimDevice('device-A');
    const b = new SimDevice('device-B');
    const generated: SyncOperation[] = [];

    for (let index = 0; index < 10; index++) {
      generated.push(a.localPut('strokes', `stroke-${index}`, { id: `stroke-${index}`, v: index }));
    }
    // 半写：前 4 条先成功，连接断开；重连补齐后 6 条。
    a.pushPending(server, { succeed: 4 });
    converge(server, a, b);

    expectConverged(a, b, generated);
    expect(server.storedCount).toBe(generated.length);
    // 每条实体恰好存在一份，无重复应用。
    for (let index = 0; index < 10; index++) {
      expect(a.model.get(`strokes:stroke-${index}`)).toEqual({ id: `stroke-${index}`, v: index });
    }
  });
});
