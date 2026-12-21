# InkOS v0.2.10 · 同步二期规格（①②必做，③⑥按序）

- 版本：v0.2.10（基线 tag `v0.2.9`）
- 明确不做：**远程撤销**、**corrective op**（用户已拍板）
- 顺序：① 断线补收 + gap 检测/服务端重放 → ② 新设备 50k 快照秒开 → ③ `syncVersions` 墓碑 → ⑥ PDF/图片 sha256 分块续传
- 每项独立 commit、可单独回滚；门禁不变（tsc 0 / vitest 全绿 / pytest / build）

---

## ① 断线补收 + gap 检测 + 服务端重放

### 现状（v0.2.9 实测）
- 客户端 cursor 已持久化在 `workspaceSync` 的 `SyncState.cursor`，pull 用 `GET /api/sync/ops?since=<cursor>&limit=1000`。
- pending 队列上限 `MAX_PENDING_SYNC_OPS = 10000`；**超限时直接 `clear()` + `markAllSyncEndpointsUnseeded()`**：数据不丢（会走全量重新 bootstrap），但用户看到的是"同步突然从零开始"，且没有失败原因。
- 服务端 `pull_operations` 只有 `since`/`limit`，返回 `{operations, cursor, hasMore}`；**没有区间上界、没有 retention 窗口、没有 cursor 失效语义**。客户端一旦 cursor 与服务端序列不连续，只能静默跳过。

### 目标行为
1. **溢出不再静默清空**：超限时保留最新 10k 条，丢弃最旧的，并在 state 里记录 `overflowFromCursor`（被丢弃区间起点）与 `needsReplay = true`；`SyncPanel` 显示"离线积压超上限，待补收 N 条（自 cursor X）"。
2. **gap 检测**：pull 前校验
   - `since === localCursor`（正常）；
   - `since < 服务端 oldestRetainedCursor` → cursor 已过期；
   - `since > 服务端 headCursor` → 客户端 cursor 超前（换库/回滚），也判 gap。
   两种 gap 都置 `needsReplay`，走"bootstrap-metadata → 快照/分页重放"，**不允许静默跳过**。
3. **服务端接口补充**
   - `GET /api/sync/cursor-window` → `{ oldestRetainedCursor, headCursor }`（纯读，O(1)：取 `sync_sequence` 与 `operations` 最小 cursor）。
   - `GET /api/sync/ops?since=X&until=Y&limit=N`：支持 `until` 上界（区间重放，客户端拿到 `cursor_expired` 时按窗口分段补）。
   - `since` 早于 `oldestRetainedCursor` 时返回 **409 `cursor_expired`**，body 带 `{oldestRetainedCursor, headCursor}`。
4. **断线补收流程**：恢复网络时先推 pending（`flush` 阶段），再拉 `since=localCursor` 分页直到 `hasMore=false` 且 `cursor >= headCursor`；若在这个过程中 `needsReplay`，改为快照重放。
5. **失败原因可见**：`SyncPanel` 的失败原因必须区分 `cursor_expired` / `needs_replay` / `queue_overflow` / `409 conflict`，不要统一显示"同步失败"。

### 验收
- 单测（假服务端，复刻协议）：
  - a. `cursor_expired` → 客户端不静默跳过，进入 `needsReplay`，最终状态与服务端逐字节一致；
  - b. 半写后重连：前 4 条已落库、断线、重连补齐剩余 6 条，无重复实体、op 守恒（复用 v0.2.9 已有的五类故障注入脚手架）；
  - c. 离线 24h 超 10k：不出现"队列清空 + 静默重 bootstrap"，而是记录 `overflowFromCursor` 并补收，最终一致；
  - d. `until` 区间重放：分两段补，不重复 apply。
- 服务端 pytest：`cursor-window` 返回正确、`cursor_expired` 409 语义、`until` 过滤正确。
- 不修改既有 409 `opid_payload_mismatch` 语义；`UNIQUE(owner, op_id)` 幂等保持不变。

---

## ② 新设备 50k 笔快照秒开

### 现状
- 服务端有快照 API（`POST/GET /api/documents/{doc_id}/snapshots`、`/api/snapshots`），但新设备进工作区只走 `GET /api/sync/workspace/{id}`，该接口会把全量 ops 折叠成 winners 后整包返回；50k 笔时实测在 50 并发下直接超时（见 `bench/results/concurrency-pg-50k.json`）。
- 前端没有"快照先行 → 增量补齐"的读取路径（只有分享包 snapshot-first）。

### 目标行为
1. **读取顺序**：`bootstrap-metadata` → 取该工作区最新快照（`/api/snapshots?workspaceId=` 或工作区内嵌快照指针）→ 先用快照 payload 渲染首屏 → 再 `GET /api/sync/ops?since=<snapshot.cursor>&limit=1000` 增量补齐（`hasMore` 分页直到 head）。
2. **无快照降级**：没有可用快照时，改走分页 workspace（`limit` 分批），首屏先出骨架/占位，不阻塞。
3. **不重复 apply**：快照已包含 cursor 之前的全部状态，增量段必须从 `snapshot.cursor` 之后开始，且 apply 幂等（现有 `(timestamp, opId)` 归一已具备）。
4. **指标（本机回环，快照命中，50k 笔）**：首屏 ≤ 1.5s、可交互 ≤ 4s；`GET /api/sync/workspace/{id}` 的全量折叠路径不再出现在新设备首屏热路径。

### 验收
- 单测：断言请求顺序为 snapshot → ops(since=snapshot.cursor) → 继续分页；断言快照与增量合并后与全量收敛结果逐字节一致；断言 `hasMore` 分页不重复 apply。
- 服务端 pytest：快照命中时 bootstrap 返回 cursor 正确；无快照时降级路径可用。
- 基准：在 `concurrency-pg-50k.json` 同一数据集上，补一组"快照命中首屏"的时延记录（脚本内新增，不新起框架）。

---

## ③ `syncVersions` 墓碑（第二优先级）

- 现状：`SyncVersion` 类型已存在（`{timestamp, opId}` 形态），但 delete 依赖 `action: 'delete'` 的普通 op，重启后靠 op 重放恢复，没有独立墓碑表。
- 目标：每 `(collection, entityId)` 持久化 `{timestamp, opId, deviceId, deleted: true}`；delete 落墓碑 op；本地重建/重连后墓碑优先于旧 put，避免"删掉的笔又活过来"。
- 不做：corrective op、远程撤销。
- 验收：单测覆盖"删除后重启 + 断线补收 → 实体不复活"、"墓碑与 put 同时间戳按 `(timestamp, opId)` 定序"。

## ⑥ PDF/图片 sha256 分块续传（第二优先级）

- 现状：`smartBlobUpload` 已按 `CHUNKED_UPLOAD_THRESHOLD` 分块，服务端 `POST /api/blobs/uploads` 返回 `uploadedChunks`，具备续传基础；`blob_contents` 按 sha256 去重。
- 目标：①上传中断后重连按 `uploadedChunks` 续传（不重发已完成分块）；②去重命中在 `SyncPanel` 里以"已存在（秒传）"呈现；③大文件上传进度进 `SyncPanel`。
- 验收：单测覆盖"上传到 40% 断线 → 重连续传 → 最终 sha256 一致"、"去重命中去一次 network 往返"。
