# 分享访客笔迹重影修复

## 根因与改动映射

| 根因 | 改动 |
| --- | --- |
| 访客 bootstrap 没有写入 `syncVersions`，重连替换时又会清空版本表，导致 cursor 较新但 `(timestamp, opId)` 较旧的 op 能覆盖当前赢家 | `src/sync/collabBridge.ts` 在 bootstrap 数据与版本基线的同一事务内重建赢家版本，包括 delete 墓碑。pending op 按同一版本排序规则与赢家比较，旧版本不覆盖 bootstrap，更新版本继续保留。 |
| `stroke-live` 预览没有与已正式落地的同 ID 笔迹互斥，数据库 hydration 不会触发 WS op 清理 | `src/store/collabStore.ts` 按 target 记录已提交笔迹 ID，正式笔迹 hydration/落笔和迟到预览都会合并过滤，房间解绑及 target 清理时释放记录。`src/canvas/CollabOverlay.tsx` 只绘制尚未正式提交的预览。 |
| `sendOp()` 在服务端 ack 前就标记 op 已发送，发送失败后无法自然重试 | `src/sync/collabBridge.ts` 收到 `op-ack` 后才标记已发送。 |
| 分享 bootstrap 不带 workspace oplog 赢家版本 | `server/app/share_rooms.py` 在 workspace 一致性读取中返回各集合的赢家版本元数据，包括 delete 墓碑。 |
| HTTP `/api/sync/ops` 持久化不会把新 op 交给在线房间 | `server/app/main.py` 的房间增量补收从 bootstrap cursor 之后读取 workspace 范围内的持久化操作，复用 sync ops 分页语义并以 cursor 去重。 |

## 修改文件

- `src/sync/collabBridge.ts`
- `src/sync/workspaceSync.ts`
- `src/sync/__tests__/collabBridge.test.ts`
- `src/sync/collabClient.ts`
- `src/store/collabStore.ts`
- `src/canvas/CollabOverlay.tsx`
- `src/canvas/__tests__/collabOverlay.test.tsx`
- `server/app/share_rooms.py`
- `server/app/main.py`
- `server/tests/test_share_rooms.py`
- `docs/share-ghost-fix.md`

## 验证结果

- `npx vitest run`：89 个测试文件通过，1271 项测试通过，耗时 77.84 秒。
- `npm run lint`（`tsc --noEmit`）：退出码 0。
- `server\.venv\Scripts\python.exe -m pytest server\tests -q`：333 项通过，耗时 100.33 秒。

首次与 Vitest、lint 并行运行时，Pytest 的数学求值测试因 SymPy worker 超时出现 76 项失败。Vitest 与 lint 完成后单独重跑，333 项全部通过。

## 剩余风险

- 历史 oplog 中同一 entity 的多个 put 本身不代表脏数据，合法编辑、OCR 更新或显式复制都会产生多版本或相似几何。只有逐个对照可见 ID、bootstrap 赢家、墓碑和房主当前状态后，才能判断是否需要纠正。
- S2 与并行 sync 流式接口任务的潜在冲突点位于 `server/app/main.py` 的 `/api/sync/ops` POST handler。该 handler 本次仅将同步函数改为 async 并调用 `ShareService.persist_http_operations()`。`server/app/db.py` 未修改。合并时需保留这处调用与流式接口的数据库访问语义。
- 分享 bootstrap 增加版本元数据会增加响应体积，体积随 workspace 中各集合实体数量增长。

## 脏数据纠正方案

先在只读环境预览目标 workspace 中各 entity 的操作版本与当前赢家，再由人工确认重叠 ID 和预期保留内容。纠正应生成更高 `(timestamp, opId)` 的 corrective `put` 或 `delete`，并通过正常同步协议写入，以保留 oplog cursor 和墓碑语义。不要按几何相似度批量删除，也不要整表重写。

下面的 SQL 仅用于列出给定 workspace 中有多个版本的 entity 及其版本顺序。`:owner` 与 `:workspace_id` 是绑定参数。执行前需把 workspace 范围与现场确认的可见笔迹 ID 对齐。**该 SQL 仅为预览模板，本次未执行任何 SQL，也未写入数据库。**

```sql
WITH ranked AS (
  SELECT
    payload::jsonb ->> 'collection' AS collection,
    payload::jsonb ->> 'entityId' AS entity_id,
    payload::jsonb ->> 'documentId' AS document_id,
    payload::jsonb ->> 'action' AS action,
    payload::jsonb ->> 'timestamp' AS timestamp,
    payload::jsonb ->> 'opId' AS op_id,
    cursor,
    row_number() OVER (
      PARTITION BY payload::jsonb ->> 'collection', payload::jsonb ->> 'entityId'
      ORDER BY (payload::jsonb ->> 'timestamp')::numeric DESC,
               payload::jsonb ->> 'opId' DESC
    ) AS version_rank,
    count(*) OVER (
      PARTITION BY payload::jsonb ->> 'collection', payload::jsonb ->> 'entityId'
    ) AS version_count
  FROM operations
  WHERE owner = :owner
    AND payload::jsonb ->> 'documentId' = :workspace_id
)
SELECT collection, entity_id, document_id, action, timestamp, op_id,
       cursor, version_rank, version_count
FROM ranked
WHERE version_count > 1
ORDER BY collection, entity_id, version_rank;
```

该预览反映 oplog 版本排序，不会自动识别错误笔迹，也不应据此直接删除或更新 operation 行。确认需修复的具体 entity 后，再按正常客户端操作生成带更高版本的纠正 op。
