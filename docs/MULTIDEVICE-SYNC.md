# InkOS v0.2.9 · 多端同步增强

> 基线：tag `v0.2.8`；分支 `feat/v029-sync`。
> 本版定位：在既有 `syncClient / pendingSyncOps / workspaceSync` 协议与服务端 oplog 语义之上，补齐**每设备同步状态可见性**、**手动重同步**、**诊断包导出**，并用双设备无头仿真 + 故障注入锁定收敛口径。

## 1. 范围与复用资产

本版不另起一套同步链路，复用既有能力：

- `src/sync/syncClient.ts`：`SyncOperation / RemoteOperation / SyncProgress` 类型与 push/pull 协议形状；
- `src/sync/pendingSyncOps.ts`：本地 pending ops，10k 上限，按 `(timestamp, opId)` 去重保序；
- `src/sync/syncProgress.ts`：阶段文案、进度格式化、retries / conflictBlocked / aborted / reason；
- 服务端 `server/app/db.py`：`operations` 表 `UNIQUE (owner, op_id)`，`ON CONFLICT DO NOTHING`，重复 opId 幂等丢弃，载荷不一致抛 `OperationConflictError`（409）；
- `src/components/TransferStatusPill.tsx`：既有传输 / 同步 pill 与弹层，本版在其内嵌入设备同步面板。

新增：

- `src/sync/deviceSyncState.ts`：设备标识持久化、设备记录注册表、手动重同步 flush 编排、诊断包构建与自检；
- `src/components/SyncPanel.tsx`：设备同步面板（设备行、本机高亮、失败原因、重同步 / 导出诊断包）；
- `src/sync/__tests__/multiDeviceConvergence.test.ts`：双设备无头仿真 + 五类故障注入；
- `src/sync/__tests__/deviceSyncState.test.ts`、`src/components/__tests__/syncPanel.test.tsx`：状态层与面板单测。

## 2. 设备同步状态机

每台设备一条记录，状态枚举：`idle | syncing | offline | error | conflict`。

| 状态 | 含义 | 进入条件（由同步流程回流） |
|------|------|----------------------------|
| `idle` | 空闲，无在途同步 | 初始态 / 一次成功同步结束 |
| `syncing` | 正在推送 / 拉取 / 应用 | `SyncProgress` 处于 `flush / lock / push / pull / apply` |
| `offline` | 离线，暂不可达 | 网络不可用 / 长时间无心跳 |
| `error` | 同步失败 | 请求错误、停滞、超时等非冲突失败 |
| `conflict` | 版本冲突被阻断 | 409 `opid_payload_mismatch` / 冲突阻断推送 |

记录字段：`deviceId`、`platform`、`isLocal`、`status`、`progress`（阶段进度快照）、`lastSuccessAt`、`failureReason`、`pendingCount`、`retries`、`lastFailureAt`、`updatedAt`。

### 2.1 本机设备标识

- 首次启动生成 UUID，写入 kv（key `device-sync:device-id`）；之后跨会话复用同一标识；
- 平台标签由 UA 粗判（Windows / macOS / Android / iOS / Linux）；
- 注册表按 `deviceId` 字典序稳定排序，便于断言与渲染 diff。

### 2.2 手动重同步

- 面板「重同步」按钮绕过退避立即触发一次 flush，复用既有 `onSync` 推送路径；
- flush 编排（`flushPendingOnce`）保证三条不变量：
  1. **不丢 pending**：成功提交 + 保留在队列中的 ops 与输入一一对应，opId 集合守恒；
  2. **不重复推进 cursor**：返回游标无重复，数量等于成功提交数；重复游标直接抛错；
  3. **未提交 ops 原样保留**，供下一轮重试。

### 2.3 诊断包导出

诊断包结构（`schemaVersion = 1`）：

```json
{
  "schemaVersion": 1,
  "appVersion": "0.2.9-dev",
  "generatedAt": 1700000001000,
  "localDeviceId": "…",
  "pendingOpTotal": 4,
  "recentFailureReasons": ["连接超时"],
  "devices": [
    { "deviceId": "…", "platform": "Windows", "isLocal": true, "status": "error",
      "lastSuccessAt": 1700000000000, "lastFailureAt": 1700000001000,
      "failureReason": "连接超时", "pendingCount": 4, "retries": 2, "updatedAt": 1700000001000 }
  ]
}
```

- **只聚合状态、计数与失败原因**，不读取、不携带任何原始笔画 / 实体载荷；
- 导出前 `assertDiagnosticSanity` 递归扫描，命中 `value / points / strokes / paths / pressure / color / text` 等载荷键即拒绝；
- 文件名：`inkos-sync-diagnostic-<timestamp>.json`。

## 3. 故障场景矩阵与实测口径

仿真使用内存假服务端，复刻 syncClient 协议形状与服务端幂等语义；两台设备各自维护 pending 队列、本地模型与拉取游标。收敛后按稳定键排序逐条 deep equal。

| # | 故障场景 | 注入方式 | 预期收敛行为 | 实测结论 |
|---|----------|----------|--------------|----------|
| 1 | 断网 24h | A 离线期间本地累积 20 条 ops 不推送；B 在线产生 5 条；恢复后 A 一次性补齐 | 两端模型逐字节一致，无丢笔 | ✅ 通过 |
| 2 | 时钟偏移 | B 时钟 +90s；同一实体双方各写一次，时间戳失真 | 按 `(timestamp, opId)` LWW 收敛，两端 winner 一致 | ✅ 通过 |
| 3 | 重复投递 | 同一批 ops 投递 3 次（网络重试 / 重放） | 服务端每 opId 仅一行，实体无重复，模型收敛 | ✅ 通过 |
| 4 | 乱序 | 15 条 ops 逆序投递到达 | apply 侧按 `(timestamp, opId)` 归一后折叠，两端一致 | ✅ 通过 |
| 5 | 半写 | 一批 10 条仅前 4 条落库后断线；重连补齐后 6 条 | 不重复应用，每条实体恰好一份，op 总数守恒 | ✅ 通过 |

### 3.1 断言口径

- **逐字节一致**：收敛后两端模型 `[key, value][]` 按 key 排序后 `toEqual` deep equal；
- **无重影**：快照键集合无重复（`Set(keys).size === keys.length`）；
- **无丢笔 / op 守恒**：唯一 opId 数 == 生成数；服务端存储条数 == 唯一 opId 数；
- 服务端侧另由 `test_repeated_replay_keeps_single_row_per_opid` 覆盖：同一 opId 重放 3 次仅存一行。

## 4. 服务端幂等与排序说明

- **幂等**：`operations` 表 `UNIQUE (owner, op_id)`，插入 `ON CONFLICT DO NOTHING`；重复投递命中已有行则返回原游标；载荷（action + value）不一致时返回 409 `opid_payload_mismatch`。本版核实既有实现已满足，未做改动。
- **排序**：服务端 oplog 按 `cursor` 顺序返回；跨端归一的 `(timestamp, opId)` LWW 排序在客户端 apply 侧完成。时钟偏移 / 乱序场景依赖该归一保证收敛。

## 5. 门禁

```
npx tsc --noEmit
npx vitest run
<repo-root> -m pytest server/tests -q
npx vite build
```

基线：vitest 114 文件 / 1451 用例全绿；pytest 346 passed。已知抖动用例 `penBox.test.tsx`、`clipboard.test.ts`、`test_latex_evaluation.py` 隔离复跑后再判定。

## 6. 未做项与风险

- **设备发现 / 远程设备状态回流**：面板当前展示本机设备与已登记记录；在线 P2P 节点的逐设备状态回流尚未接入既有 `transferStore` / `collabStore`，后续可把远端 peer 的 deviceId / 标签 / 心跳写入注册表。
- **冲突在线合并 UI**：`conflict` 状态仅展示与阻断，尚未提供逐字段 / 逐笔的手动合并界面。
- **离线队列容量与降级**：沿用既有 10k pending 上限与压缩策略，本版未扩展离线持久化积压告警。
- **时钟偏移仅仿真**：+90s 偏移在内存仿真中验证；真实设备 NTP / 时区偏差的边界行为未在真机验证。
- **诊断包不含 blob**：笔画位图 / 附件 blob 不在诊断包内，如需离线排障需另行导出。
