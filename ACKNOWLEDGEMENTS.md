# 致谢 · Acknowledgements

素幅 · Folven Canvas 的笔锋、分页、公式、图标与桌面壳，没有一项是从零手搓的。这份文档向所有上游开源项目及其维护者致谢，并公开说明我们**为什么选择这些项目、又刻意绕开了哪些东西**。

> 本文件是**人情账**（谁帮了我们、帮在哪儿）；法务口径的完整直接依赖清单与许可说明见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

---

## 一、图形与手写引擎

素幅的核心竞争力在笔尖。这里的两个项目决定了"写字像不像写字"。

| 项目 | 作者 / 维护者 | 在素幅中的作用 | 许可证 | 仓库 |
| --- | --- | --- | --- | --- |
| **perfect-freehand** | Steve Ruiz | 将采样点 + 压感转换为可变宽度的矢量笔迹轮廓，是压感与速度感应笔锋的算法基础 | MIT | https://github.com/steveruizok/perfect-freehand |
| **rbush** | Volodymyr Agafonkin (mourner) | 高性能 R-Tree 2D 空间索引，支撑笔迹包围盒查询、视口裁剪、橡皮命中测试与摘录区域判定 | MIT | https://github.com/mourner/rbush |

**为什么是它们**：`perfect-freehand` 是纯函数式、无状态、可离线运行的轮廓生成器，恰好匹配"笔迹即数据、渲染可重算"的设计；`rbush` 在万级笔迹下仍是微秒级查询，让"无限画布"不至于因索引退化成线性扫描而卡顿。

---

## 二、PDF 与文档

| 项目 | 作者 / 维护者 | 在素幅中的作用 | 许可证 | 仓库 |
| --- | --- | --- | --- | --- |
| **pdfjs-dist** / PDF.js | Mozilla Foundation 及贡献者 | Web 端 PDF 解析与分页渲染引擎；提供文本层，用于框选摘录与原文双向跳转 | 引擎 Apache-2.0；资源另见许可声明 | https://github.com/mozilla/pdf.js |

也感谢 `pdf-lib` 提供 PDF 写出能力、`mammoth` 支持 DOCX 导入，`jszip` 与 `pako` 支持归档及解压，`@noble/hashes` 为导入和同步计算文件摘要。

**为什么是 PDF.js**：PDF.js 能在浏览器与 WebView2 中还原复杂排版。它的文本层（text layer）让我们能把"屏幕上的字"和"PDF 里的字符坐标"对上，这是摘录卡片能跳回原页的前提。

---

## 三、数学与富文本

| 项目 | 作者 / 维护者 | 在素幅中的作用 | 许可证 | 仓库 |
| --- | --- | --- | --- | --- |
| **katex** | Khan Academy 及贡献者 | 高速 LaTeX 数学公式排版引擎；公式文本框的渲染内核 | 引擎 MIT；字体 OFL-1.1 | https://github.com/KaTeX/KaTeX |
| **marked** | MarkedJS、Christopher Jeffrey 及贡献者 | 轻量 Markdown 解析器；文本框的段落、列表、强调等结构解析 | MIT | https://github.com/markedjs/marked |

**为什么是它们**：物理与工程笔记离不开公式。KaTeX 同步渲染、无异步排版抖动，能在文本框内即时出公式；`marked` 体积小、无插件体系负担，避免为了加粗斜体引入一整棵 AST 生态。

---

## 四、UI 与状态

| 项目 | 作者 / 维护者 | 在素幅中的作用 | 许可证 | 仓库 |
| --- | --- | --- | --- | --- |
| **react** & **react-dom** | Meta Platforms 及贡献者 | UI 视图层框架 | MIT | https://github.com/facebook/react |
| **tailwindcss** | Tailwind Labs | 原子化 CSS 引擎；主题色 `--accent`、毛玻璃笔盒与超薄顶栏的样式基座 | MIT | https://github.com/tailwindlabs/tailwindcss |
| **lucide-react** | Lucide Icons and Contributors；Feather / Cole Bemis | 极细线性开源图标库；工具栏、笔盒、切换器的图标语言 | ISC；Feather 衍生图标另含 MIT | https://github.com/lucide-icons/lucide |
| **zustand** | Poimandres（主要作者 Paul Henschel） | 轻量 React 状态管理；工具态、选区、视口、主题配置 | MIT | https://github.com/pmndrs/zustand |
| **dexie** | David Fahlander | IndexedDB 本地离线持久化封装；schema 版本迁移与事务 | Apache-2.0 | https://github.com/dexie/Dexie.js |

界面与等宽文字使用 Fontsource 分发的 **Plus Jakarta Sans** 和 **JetBrains Mono** 可变字体，感谢两个字体项目的作者。字体许可与 PDF.js 的字形、字符映射及解码资源见[第三方许可声明](./THIRD_PARTY_NOTICES.md)。

**为什么是它们**：画布渲染走原生 Canvas，React 只负责"画布之外"的界面，因此不需要重型状态框架——`zustand` 的订阅粒度足够细，不会让笔迹重绘连带整棵树 reconcile。`dexie` 则让 IndexedDB 从"回调地狱"变成可迁移的 schema，离线库才敢长期演进。

---

## 五、构建与桌面底座

| 项目 | 作者 / 维护者 | 在素幅中的作用 | 许可证 | 仓库 |
| --- | --- | --- | --- | --- |
| **vite** | VoidZero Inc. 及 Vite 贡献者 | 前端开发服务器与生产构建（ESM、HMR、按需拆包） | MIT | https://github.com/vitejs/vite |
| **vitest** | VoidZero Inc. 及 Vitest 贡献者 | 单元测试运行器；墨迹几何、坐标映射、数据迁移的回归测试 | MIT | https://github.com/vitest-dev/vitest |
| **Tauri 2.x** | Tauri Apps Contributors | 跨平台原生桌面运行时底座；Windows `.exe` 打包、原生窗口与文件系统能力 | MIT / Apache-2.0（双许可，可任选其一） | https://github.com/tauri-apps/tauri |

也感谢 TypeScript、Biome、DefinitelyTyped、Vite 与 Tailwind 插件、Testing Library、jsdom 和 fake-indexeddb 的维护者，以及 Tauri 的 API、CLI、插件和底层 Rust 社区。

**为什么是它们**：Tauri 2.x 在 Windows 上用系统 WebView2 承载同一份前端产物，安装包与内存占用远低于整套 Chromium 打包方案，且能直接把原生笔事件、文件对话框接进前端——这正是"Web 与桌面同源"可行的原因。

---

## 五（续）、自托管后端、OCR 识别、数学求值与 MCP 生态

| 项目 | 作者 / 维护者 | 在素幅中的作用 | 许可证 | 仓库 |
| --- | --- | --- | --- | --- |
| **PostgreSQL** | PostgreSQL Global Development Group | 自托管多设备同步后端的关系型数据库（生产模式） | PostgreSQL License | https://github.com/postgres/postgres |
| **SQLite** | D. Richard Hipp and SQLite contributors | 单机开发与轻量自托管场景的零配置嵌入式数据库 | Public Domain | https://www.sqlite.org/ |
| **FastAPI** | Sebastián Ramírez | 同步、文件转换、本地 OCR 与数学求值服务端 API 框架 | MIT | https://github.com/fastapi/fastapi |
| **Uvicorn** | Encode OSS Ltd | 高性能 ASGI 服务运行容器 | BSD-3-Clause | https://github.com/encode/uvicorn |
| **Pix2Text** | BreezeDeus | 本地开源数学公式与图文混合手写识别（LaTeX OCR）引擎 | MIT | https://github.com/breezedeus/Pix2Text |
| **RapidOCR** | RapidOCR Authors / RapidAI | 轻量级本地中英文文字识别（基于 ONNX 推理） | Apache-2.0 | https://github.com/RapidAI/RapidOCR |
| **ONNX Runtime** | Microsoft Corporation | 跨平台本地推理引擎，承载离线 OCR 模型运行 | MIT | https://github.com/microsoft/onnxruntime |
| **SymPy** | SymPy Development Team | 符号数学引擎，负责手写方程求解、微积分与代数化简 | BSD-3-Clause | https://github.com/sympy/sympy |
| **mpmath** | Fredrik Johansson and mpmath contributors | 任意精度浮点与数值积分库，用于符号无闭式解时的数值回退 | BSD-3-Clause | https://github.com/mpmath/mpmath |
| **Model Context Protocol SDK** | Anthropic, PBC 及 MCP 贡献者 | 标准 MCP 服务与工具协议封装，向外部 AI 代理提供受控工具接口 | MIT | https://github.com/modelcontextprotocol/python-sdk |

感谢 Psycopg 社区提供 PostgreSQL 驱动与连接池，Pillow 和 pypdfium2 为 MCP 提供图像与 PDF 处理能力，以及各 OCR 与推理工具的维护者。模型权重和随包二进制文件另有各自条款。

**为什么是它们**：PostgreSQL/SQLite 保证用户数据长期可迁移，Pix2Text + RapidOCR + ONNX Runtime 让公式与手写识别无需外传任何敏感稿件，SymPy + mpmath 赋予手写数学笔记真正的符号与数值求解能力。

---

## 六、我们的开源原则：为什么刻意避开专有 SDK

素幅在选型时刻意绕开了三类"看起来更省事"的方案，这不是洁癖，是产品底线。

| 被避开的类型 | 典型形态 | 避开的原因 | 我们的替代 |
| --- | --- | --- | --- |
| **专有笔迹 / 手写识别 SDK** | 商业压感笔锋引擎、需 license key 的手写识别组件 | 闭源不可审计、按设备或按调用计费、离线不可用、算法不可替换 | `perfect-freehand` 自建笔锋模型 + Phase 2 本地开源 OCR |
| **带水印或功能阉割的文档引擎** | 免费版强制角标、"导出加水印"、页数上限 | 用户笔记被商业水印污染，导出即失去可用性 | `pdfjs-dist`（Apache-2.0，无渲染水印） |
| **云端 OCR / 云批注服务** | 上传即识别、按页计费的云 API | 论文与手稿属敏感资料，离线场景直接失效，且形成供应商锁定 | Phase 2 走本地开源 OCR，全程不出设备 |

由此延伸出四条自我约束：

1. **依赖必须可离线运行**，不允许核心功能依赖远程服务可用性。
2. **许可证必须允许商用与修改**，不接受"仅限非商业"或"禁止反向工程"的条款。
3. **渲染不得强制署名或水印**，用户产物上不出现第三方标识。
4. **算法可替换**：笔锋、索引、渲染各自封装在引擎层，替换上游不牵动 UI 与数据模型。

---

## 七、新增依赖时的动作清单

1. 核对具体版本与分发方式，包括附带的字体、模型和二进制文件，评估与 AGPL-3.0-only 的兼容性。
2. 在本文件补充主要项目及用途，直接依赖清单统一维护在第三方许可声明中。
3. 在 `THIRD_PARTY_NOTICES.md` 补充版权归属与关键条款归属；Apache-2.0 组件如附 NOTICE，需同步核对。
4. 若为桌面端 Rust 依赖，同样登记（Tauri 生态多为 MIT / Apache-2.0 双许可）。
5. 在 PR 描述中说明"为什么需要它"，以及能否用现有依赖替代。

---

## 八、致谢

感谢 Steve Ruiz 把笔锋算法写成一篇可读的公开实现，感谢 Volodymyr Agafonkin 让空间索引变成一行 `load()`，感谢 Mozilla 在 PDF 这片专利沼泽里坚持开源二十年，感谢 Khan Academy 让公式排版不再是排版软件的专利，感谢 Tailwind Labs 与 Lucide 让"极细线条"成为可复用的设计语言，感谢 Evan You 与 Vite / Vitest 团队把前端工具链做到近乎无感，感谢 Tauri 社区证明轻量原生壳是可行的。

也感谢每一位把这些项目坚持维护到今天的人——开源不是发布那一刻的声明，是之后数年的 issue 回复。

---

<sub>若发现遗漏或归属错误，请提 Issue 指出，我们会在 72 小时内更正。</sub>
