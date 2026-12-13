# InkOS v0.2.6-A 分享包与后端承载

## 快照与增量

访客先请求 `GET /api/share/{token}/bundle`。已解锁的新版分享页会通过 `/info?prepareBundle=true` 在后台预热快照。其它入口首次请求 manifest 时按需生成快照。快照沿用完整的 bootstrap 格式，包含工作区、文档、当前批注及版本。序列化使用紧凑 UTF-8 JSON。

同一分享可复用最近 5 分钟的快照。manifest 的 `cursor` 是本次覆盖到的 owner 游标，快照自己的 `cursor` 是快照截止位置。增量按游标顺序编码为 UTF-8 NDJSON，允许因工作区范围过滤留下游标间隙。可选 `since` 要求返回的完整快照至少覆盖该游标，超过当前 owner 游标时按当前游标处理。文档数据变化、尾部超过 2,000 条候选操作或 4 MiB 读取预算时生成新快照。空增量返回 `opChunks: []` 和 `opBytes: 0`。

快照和增量分别按 65,536 字节切片，manifest 依次给出 `snapshotChunks` 和 `opChunks`。客户端最多并发取四个快照分片，按原顺序验证 SHA-256、拼接并解码，然后显示工作区结构。工作区开始显示后，现有 bridge 继续载入快照墨迹并应用后续 NDJSON。WebSocket 从 manifest 游标接续，服务端欢迎消息的游标与其一致时跳过首次整篇拉取。重连和游标变化沿用 bootstrap 修复。原 `GET /api/share/{token}/bootstrap` 路径及完整返回格式继续可用。

## 传输与缓存

- manifest 由分享 token 和可选 `X-InkOS-Share-Session` 鉴权，返回 `private, no-store`。每个分片的 GET 和 HEAD 都在源站鉴权，只认此分享已发布 manifest 引用的哈希，并检查该快照的文档仍在分享范围内。
- 分片哈希取自明文。仅在请求接受 zstd、查询参数允许且 Python `zstandard` 可用时独立压缩每片。客户端显式请求 `encoding=identity`，因为浏览器控制 `Accept-Encoding` 且当前前端无跨浏览器 zstd 解码实现。服务端与支持 zstd 的 HTTP 客户端可协商压缩。
- 成功的分片响应带 `Cache-Control: public, max-age=31536000, immutable`、`ETag: "<sha256>"` 和 `Accept-Ranges: bytes`。Range 以所选传输表示为准，identity 对应原始字节，zstd 对应压缩字节。缓存通过 `Vary` 区分 `Accept-Encoding`、分享会话、Authorization 和 Cookie。所有公开分享响应继续带 `noindex, nofollow` 和 `no-referrer`。撤销或过期会阻止源站重新发放，已成功缓存的不可变响应可能继续存活到缓存过期。
- 快照与已发布分片分别采用进程内 64 MiB、64 项缓存预算。已发布分片最多保留 15 分钟，可因容量提前淘汰。并发客户端可在刷新快照后继续拉取之前发布的分片。进程重启、超大快照或缓存淘汰都由客户端走完整 bootstrap 兜底。
- 浏览器每次先请求已鉴权的 manifest，再以 `token:snapshotHash` 命中只读 sessionStorage 快照缓存。多片快照的缓存哈希由按序拼接的分片哈希计算。此缓存总预算为 2 MiB，超额时放弃写入。快照与增量写进隔离的访客数据库。P2P 继续加速房间里的资源 blob，分片直接走 HTTP，资源 blob 也始终可走 HTTP。

## 操作查询与迁移

`read_operations_window` 在 SQLite 和 PostgreSQL 中把 owner、时间窗 `(since, until]`、集合和 `documentId` 下推到数据库。以 `after_cursor` 继续分页，游标排序、行数和字节预算沿用普通增量读取。带 bbox 时仅选有效笔迹点形成的包围盒与视口相交的操作。此近似可能包含笔迹实际未穿过视口的操作。删除和其它没有几何的操作可通过普通增量路径读取。现有 HTTP 同步接口继续使用原来的游标语义。

初始化在两种数据库创建 owner、collection、documentId、timestamp、cursor 的表达式索引。`(owner, cursor)` 保留，用于普通增量和按游标排序。包含 5,000 条操作和 50 个文档的 SQLite 样本在 `ANALYZE` 后使用新索引完成集合、文档和时间窗过滤，再用临时 B-tree 按游标排序。[PostgreSQL 迁移 SQL](../server/migrations/0001_operations_partition_indexes.sql)

迁移保留现有表与游标。新库可考虑按 owner 做 HASH 分区。大租户可评估 LIST 分区，现有表分区化需要单独回填和切换。视口索引的后续方案是将 bbox 物化，再对重叠查询使用 GiST。SQL 中标明在线并发建索引的方式及分区切换前提。PostgreSQL 执行、生产库查询计划和视口索引方案未实测。

## 背压、连接池与进程

- 同步 push 仍限每批 500 条。同一 owner 在一个进程最多累计 20,000 条排队或执行中的同步操作，超限返回 HTTP 429、`detail.code=backpressure` 和 `Retry-After: 1`。批次退出时释放配额。永久操作日志不计入此额度。
- PostgreSQL 的 `INKOS_DB_POOL_SIZE` 默认每进程最多 8 条连接，按需建立。数据库 I/O 使用有限的连接并发，协作事件循环可继续处理 WebSocket。SQLite 保留原有连接方式。
- 从根目录运行 `python -m server.app` 时，`INKOS_UVICORN_WORKERS` 默认 1。分享会话签名、WebSocket 房间、P2P 信令和分享包缓存位于各自进程内。部署使用分享与协作功能时保持单 worker。原有 Uvicorn 启动命令仍可使用。

## 测量口径

测试的合成笔迹快照包含 8,000 个点，共 4 片、203,569 B 明文。各片独立 zstd 压缩合计 8,473 B，manifest 为 464 B，追加一条笔迹的 NDJSON 为 230 B。服务端本地测试输出冷快照读取、假设快照命中时的 manifest 返回和增量读取耗时。

前端的 `readShareBundleMetrics()` 读取进程内统计。计时从发出 manifest 请求前开始，`snapshotReadyMs` 记录快照解码并即将交给 bridge 的时间，`firstInkMs` 记录首条增量笔迹写入操作解码并即将交给 bridge 的时间。无增量笔迹时该字段为空。指标不上传。测试使用本地 SQLite 和模拟 fetch，未测真实链路延迟或浏览器画布首帧。
