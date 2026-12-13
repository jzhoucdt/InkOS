# InkOS v0.2.7 · UI 全量重构（最小可发布闭环）

> 基线：tag `v0.2.6` = `b13a5c5`；分支 `feat/v027-ui`。
> 本版定位：在不破坏 v0.2.6 画布性能路径、服务端协议与同步语义的前提下，把「墨在玻璃上」的设计主张落成代码闭环——设计令牌、材质层级、核心界面改皮、交互心智统一、明暗主题持久化与可断言测试。
> 设计依据（只读）：`inkos-design` worktree `docs/DESIGN_THESIS.md`、`design/prototype.html`。

---

## 1. 设计决策

### 1.1 材质分四级（L0–L3），玻璃只属于浮层

| 层级 | 名称 | 承担内容 | 背景 | 背景模糊 |
|------|------|----------|------|----------|
| L0 | 纸面 paper | 画布、书架底色 | 纯色 | 无 |
| L1 | 面板 panel | 顶栏、侧边栏、工作区卡片、标签组（dock）容器、文献卡、页框卡 | 实色 + 细描边 + 内顶高光 | 无 |
| L2 | 浮层 float | 弹出面板、状态 pill、时光机抽屉、标签菜单、批量操作条、笔盒类浮层 | 半透明玻璃 + 顶边折射高光 + `backdrop-filter` | 有 |
| L3 | 模态 modal | 设置 / 关于 / 对话框 / 命令面板 | 近实色 + 最强投影 + 轻微模糊 | 有 |

**红线**：`backdrop-filter` 只出现在 L2 / L3。L0 / L1 永远不承担模糊开销，画布笔迹渲染路径不引入每帧样式计算。

### 1.2 玻璃三层叠加

- 底层半透明填充（亮/暗两套不同 alpha，见令牌清单）；
- 顶边高光 `border-top-color: var(--mat-l*-highlight)`，模拟玻璃折射；
- `backdrop-filter: blur() saturate() brightness()`，增艳提亮而不遮盖下层。

> 与原型的差异：原型建议暗模式填充 7% 白、`blur(32px)`；本版为保证长文/深色文字对比度，L2 填充保留更高不透明度（亮 0.72 / 暗 0.72），模糊取 `20px`（thesis Phase 1 允许的性能回退档）。详见第 5 节偏差。

### 1.3 明暗两套并行

- 主题由 `document.documentElement.classList` 的 `.dark` 开关控制（沿用 v0.2.6 既有机制，见 `src/config/suiteConfig.ts` 的 `useAppTheme`）。
- 令牌在 `:root`（亮）与 `.dark`（暗）分别定义；同一层级在两套主题下填充、高光、内阴影各自取值，互不串味。
- 主题选择经 `setThemeSettings → savePreferences` 写入 IndexedDB `kv` 表 `settings` 键，启动时 `hydrateFromDb` 恢复。

### 1.4 动效与令牌

- spring 预设：弹性入场 `--ease-spring`、标准缓出 `--ease-out`、对称缓动 `--ease-in-out`；时长档 `--dur-fast/med/slow = 110/200/360ms`。
- `prefers-reduced-motion: reduce` 下弹簧退化为标准缓出、时长压到 1ms。
- 字号、圆角、间距均走令牌阶梯，组件不再散落裸像素值（新增部分）。

### 1.5 不可破坏的既有路径（本版严格遵守）

- **画布性能**：笔迹层命令式画布、静态层瓦片 + 脏区、Worker 光栅化、React 不逐帧 reconciliation；本次未给画布加任何每帧 `setState`，未改笔迹渲染组件。
- **协议与存储**：未改服务端协议、存储模型、同步语义；409 `lastConflict` 阻断、退避 20s→1min→3min→10min、同步阶段进度 UI、时光机进度与差量恢复、页框与文献卡行为全部保留。
- **依赖**：未新增 npm 依赖（`node_modules` 为 junction，未执行 `npm install`）。

---

## 2. 令牌清单

### 2.1 CSS 令牌（`src/styles/tokens.css`）

**字号阶梯** `--fs-2xs … --fs-2xl`：10 / 11 / 12 / 13 / 15 / 17 / 20 px。

**圆角阶梯**：`--radius-xs 6 / sm 7 / md 9 / lg 14 / xl 20 / full 999`。

**间距阶梯**：`--space-1 … --space-6`：4 / 8 / 12 / 16 / 24 / 32 px。

**动效**：
- `--ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1)`
- `--ease-out: cubic-bezier(0.16, 1, 0.3, 1)`
- `--ease-in-out: cubic-bezier(0.22, 1, 0.36, 1)`
- `--dur-fast 110ms / --dur-med 200ms / --dur-slow 360ms`

**材质层级变量**（亮 `:root`，暗 `.dark` 覆盖其中填充/高光/内阴影）：

| 层级 | 填充 | 描边 | 高光 | 内阴影 | 模糊/增艳 | 投影 |
|------|------|------|------|--------|-----------|------|
| L0 | `--mat-l0-fill` | `--mat-l0-border` | — | — | — | — |
| L1 | `--mat-l1-fill` | `--mat-l1-border` | `--mat-l1-highlight` | `--mat-l1-inner` | — | `--mat-l1-shadow` |
| L2 | `--mat-l2-fill` | `--mat-l2-border` | `--mat-l2-highlight` | `--mat-l2-inner` | `--mat-l2-blur/saturate/brightness/refraction` | `--mat-l2-shadow` |
| L3 | `--mat-l3-fill` | `--mat-l3-border` | `--mat-l3-highlight` | `--mat-l3-inner` | `--mat-l3-blur` | `--mat-l3-shadow` |

**语义别名**：`--mat-paper-fill / --mat-panel-fill / --mat-float-fill / --mat-modal-fill`。

### 2.2 工具类

`.ink-material-l0 / l1 / l2 / l3`：把上述变量组合成可直接挂到元素上的层级。L2 / L3 携带 `backdrop-filter`，L0 / L1 不携带。

### 2.3 TS 镜像（`src/config/designTokens.ts`）

- `MATERIAL_TIERS = ['l0','l1','l2','l3']`；
- `MATERIAL_TIER_META`：层级 id / 中文名 / 用途 / 是否玻璃 / 工具类名；
- `SPRING_PRESETS`、`SPRING_DURATIONS`、`materialClass(tier)`。
- 供测试与组件按数据驱动挂载，避免类名硬编码与 CSS 脱节。

---

## 3. 界面清单与改动范围

| 界面 | 层级 | 本版改动 | 保留的既有行为 / 语义 |
|------|------|----------|------------------------|
| TopBar 顶栏 | L1 | 挂 `ink-material-l1`，材质改由面板令牌取色 | 全部按钮、快捷键、`aria-label="工作区工具栏"`、撤销重做/缩放/同步/菜单回调不变 |
| 首页 LibraryView 侧边栏 | L1 | 挂 `ink-material-l1` | 筛选分组、折叠、计数、点击筛选行为不变 |
| 首页工作区卡片 | L1 | 卡片框架挂 `ink-material-l1` | 标题/副标题/栏数、打开按钮 `aria-label="打开 <title>"`、选中态、拖拽不变 |
| 工作区标签组 DockGroup | L1 | 窗格容器挂 `ink-material-l1`；标签菜单挂 L2 | 标签页拖拽、拆分、关闭、快捷键方向键导航、`role="tab/tablist/tabpanel"` 不变 |
| 对话框 Dialog（Settings / About / 通用 Dialog） | L3 | 根节点挂 `ink-material-l3` | 标题、关闭按钮 `aria-label="关闭"`、Esc/遮罩关闭、焦点管理不变 |
| 弹出面板 Popover | L2 | 面板挂 `ink-material-l2` | 触发按钮、`role="group"`、键盘/Esc 关闭、选中态不变 |
| 传输状态 pill / 队列面板 | L2 | 队列面板挂 `ink-material-l2` | 排队/进行/失败/退避阶段文案、进度、取消与重试入口不变 |
| 时光机抽屉 | L2 | 抽屉挂 `ink-material-l2` | 版本列表、预览、差量恢复、进度 UI、Esc 关闭不变 |
| 文献卡 docRef | L1 | 画布内卡片挂 `ink-material-l1` | 双击打开、标题按钮 `aria-label="打开 <title>"`、预览高度拖拽不变 |
| 页框卡 PageFrame | L1 | 卡片挂 `ink-material-l1` | 选中高亮、快照光栅化、页框定位行为不变 |
| 命令面板 CommandPalette | L3（随 Dialog） | 复用 Dialog 层级，未改面板内部结构 | ⌘K / Ctrl+K / Ctrl+F 触发、过滤、键盘导航、动作列表不变 |
| 批量操作条（书架） | L2 | 挂 `ink-material-l2` | 批量选择、应用/清除动作不变 |

### 3.1 交互模型统一

- 对外心智统一为「工作区」：移除面向用户的「白板 / PDF」二分文案与新建入口措辞。
  - 新建入口：`新建白板` → `新建工作区`；默认文档名 `未命名白板` → `未命名工作区`。
  - 选区小标签 `白板` → `画布`；导出提示「白板文档」→「画布工作区」；剪藏提示「PDF 文档」→「资料页」。
  - 内部 `kind === 'board'` 等类型判断、存储枚举、同步字段**未改**；仅改可见文案。
- ⌘K（Ctrl+K / Ctrl+F）与 Tab（禅模式）保留为**可选键盘加速器**，不是必经路径。
- 命令面板入口笔可达：顶栏与书架均提供原生 `<button>` 触发命令面板（非 hover 才显现、非仅键盘可达），触控/点按路径不增加中间层级。

### 3.2 主题切换与持久化

- 复用 v0.2.6 的 `useAppTheme`：store `themeSettings.mode` 变化即切换根节点 `.dark`；`setThemeSettings` 经 `savePreferences` 落库，启动 hydrate 恢复。
- 本版新增断言覆盖：亮→暗→亮切换落到根节点 class；刷新前 `kv.settings.themeSettings.mode` 已持久化。

---

## 4. 测试与验收

### 4.1 新增用例

- `src/styles/__tests__/designTokens.test.ts`
  - `:root` 定义全部 L0–L3、字号、圆角、间距、spring 变量；
  - `.dark` 覆盖纸面/高光/浮层填充，且明暗 L2 填充取值不同；
  - 四个工具类齐全，仅 L2/L3 含 `backdrop-filter`；
  - TS 元数据与 CSS 类一一对应，spring 时长档一致。
- `src/components/__tests__/uiRebuildV027.test.tsx`
  - TopBar：L1 class、工具栏 aria、命令面板触发按钮为原生 `<button>` 且点击回调触发；
  - Dialog：L3 class、标题文案、关闭按钮 aria；
  - 首页卡片：L1 class、打开按钮 aria、可见文本不含「白板」；
  - 主题：亮/暗切换落到根节点 `.dark`，偏好持久化到 `kv.settings`。

### 4.2 验收结果

- `npx tsc --noEmit`：exit 0。
- `npx vitest run`：114 文件 / 1451 测试，1450 通过。
  - 基线：112 文件 / 1443 测试；新增 2 文件 / 8 用例全部通过。
  - 唯一失败 `penBox.test.tsx › keeps panels open for pointerdowns inside pen UI`：基线全量运行下即偶发，隔离重跑 16/16 通过，属既有指针事件时序抖动，与本次改动无关（详见报告风险节）。
  - 全量运行尾部有一条既有的 `DatabaseClosedError` 未处理拒绝（wave4bTransferUi 测试拆除竞态），不造成测试断言失败。

---

## 5. 与 design 稿的偏差说明

### 5.1 本版已对齐

- 材质四级划分、玻璃三层叠加（填充 + 顶边高光 + 背景模糊增艳）、玻璃仅限浮层；
- 明暗两套令牌并行；spring / 缓动 / 时长令牌化；
- 核心界面按层级挂材质；命令面板保留键盘加速器同时提供笔可达按钮；
- 笔/触控路径未新增中间层级。

### 5.2 有意未做（超出最小闭环，留待后续阶段）

| thesis 主张 | 本版状态 | 原因 |
|-------------|----------|------|
| TopBar 瘦身到 ≤8 控件，图层/时间机器/分享/导出退到语境层或 ⌘K | **未做**。顶栏控件原样保留，仅重贴 L1 材质 | 控件迁出涉及交互重排与多处语境层揭示逻辑，属于 Phase 2；本版先保证视觉层级与令牌落地，不改信息架构 |
| 笔盒槽位排序改 pointer capture 长按拖拽；写字时退到 15% 透明度；单击色块切上次色、长按开选色器 | **未做** | 属 Phase 3 指针事件重写，与画布/笔事件链路耦合，需单独专项与回归 |
| Command Palette 升级为第一路由，接入工具切换/图层/导出 | **部分**：面板保留并可笔可达，未扩充一级命令 | Phase 4 |
| 原型逐控件像素还原（图标间距、留白、Detail Panel 弹簧入场动画） | **部分**：令牌与层级对齐，未逐帧复刻原型动效 | 最小闭环优先可断言、可回归；视觉精修留待迭代 |
| L2 玻璃填充 0.06/0.07、`blur(32px)` | **调整**：填充 0.72 透明底、`blur(20px)` | 对比度与低端机模糊开销折中；thesis Phase 1 已允许 blur 降档 |

### 5.3 未触碰的区域

- 笔迹渲染引擎、静态层/脏区、Worker 光栅化、选区与手势；
- 同步客户端、409 冲突阻断、退避队列、时光机快照/差量恢复、页框与文献卡存储行为；
- 服务端协议、数据库 schema、目录/标签数据模型；
- 发布 worktree 与设计 worktree（只读）。

---

## 6. 风险与后续建议

- **玻璃性能**：L2/L3 叠加 `backdrop-filter`，在高分辨率多浮层同屏时需复测 GPU 占用；如掉帧优先降 `--mat-l2-blur`，不要给 L0/L1 加模糊。
- **令牌覆盖度**：既有组件仍有部分裸色值与旧 `.ink-glass` 别名；后续迭代应逐步迁移到层级令牌，旧别名作为过渡保留。
- **笔盒交互**：当前仍是 v0.2.6 的拖拽/透明度行为，是与设计主张差距最大的一块，建议作为下一个独立专项。
- **测试抖动**：`penBox` 全量时序用例与 `DatabaseClosedError` 拆除竞态为既有问题，建议后续单独加固（隔离指针时钟、测试内 DB 生命周期），不纳入本版验收阻断项。
