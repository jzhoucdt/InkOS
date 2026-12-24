# Changelog

## [v0.9.2] - 2026-12-24

Fixed Dexie `PrematureCommitError` (`Transaction committed too early`) when uploading >50–100 queued local strokes/ops, plus batched conflict and snapshot media hydration during workspace sync.

修复离线或连续书写积压超过 50–100 条笔迹/操作后上传触发 Dexie `PrematureCommitError`（事务过早提交）的问题，并改为分批处理冲突与快照媒体水合。

## [v0.9.1] - 2026-12-22

Native WebView2 window drag on Windows (fixes mouse/pen drag lockups) and elimination of the ~20 s periodic UI freeze (sync snapshot caching, cover sync storm, redundant writes).

使用 Windows WebView2 原生窗口拖拽（修复鼠标/笔拖动卡死），并消除约 20 秒一次的周期性界面卡顿（同步快照缓存、封面同步风暴、冗余写入）。

## [v0.9.0] - 2026-12-21

**Folven Canvas Public Beta** — Multimodal study desk (PDFs, lecture videos, web panes, notes, and 120Hz handwriting with spatial anchors), expandable PDF margins, 18 native spatial MCP tools writing strictly into an isolated AI layer, live multi-user collaboration with time-machine replay, standalone Docker self-hosting with built-in auth and `/mcp`, silent desktop updater with `min_server_version` anti-brick gate, and video full-bleed / fullscreen playback.

**素幅 · Folven Canvas 公开测试版** — 多模态学习工作台（PDF、网课视频、网页、笔记与 120Hz 手写空间锚点互联）、PDF 自由扩页、18 项原生空间 MCP 工具（严格写入独立 AI 图层、一键可撤销）、多人实时协作与时光机回放、内置鉴权与 `/mcp` 的一键 Docker 自托管、带 `min_server_version` 防变砖门禁的桌面静默更新器，以及视频铺满与全屏播放。

## [v0.6.0] - 2026-12-15

Introduce Concentric Orbital Arc v4 and Ink Engine 2.0 while decoupling writing from background work.

推出同心轨道弧 v4 与笔迹引擎 2.0，并将书写与后台任务解耦。

## [v0.5.3] - 2026-12-14

Reduce writing and page-turn stutter, correct landscape PDF page detection and refresh account avatars on window focus.

减少书写与翻页卡顿，修正横向 PDF 页码识别，并在窗口聚焦时刷新账户头像。

## [v0.5.2] - 2026-12-14

Refine workspace creation, scoped blob caching, editable PDF clips, reading positions and native web-pane navigation.

优化工作区创建、限定范围的文件缓存、可编辑 PDF 剪辑、阅读位置与原生网页面板导航。

## [v0.5.1] - 2026-12-14

Promote stored blobs without redundant transfer, improve snapshot synchronization and keep the companion scratchpad aligned with the active PDF reader.

支持复用已存储文件、改进快照同步，并让伴随草稿纸跟随当前 PDF 阅读器。

## [v0.5.0] - 2026-12-13

Launch the Liquid Glass spatial canvas with a unified 18-tool MCP catalog, OIDC sign-in, tree-based access control and spatial indexing.

推出 Liquid Glass 空间画布与统一的 18 项 MCP 工具，支持 OIDC 登录、树形访问控制和空间索引。
