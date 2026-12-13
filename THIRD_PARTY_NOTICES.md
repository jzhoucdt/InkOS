# 第三方开源许可证声明
# Third-Party Notices

本文件为 **InkOS**（下称"本项目"）的第三方组件许可证声明，依据各上游组件许可证的署名与声明要求编写。

> **性质说明**：本文档是**法务声明**，只陈述许可证类型、版权归属与关键条款。上游项目的选型理由与作者致谢见 [`ACKNOWLEDGEMENTS.md`](./ACKNOWLEDGEMENTS.md)；本项目自身许可证见 [`LICENSE`](./LICENSE)。

---

## 1. 适用范围

| 项 | 说明 |
| --- | --- |
| 适用对象 | 本项目源码、构建产物（Web 版静态资源与 Windows `.exe` 安装包）中所包含的第三方开源组件 |
| 版本基准 | 各组件的精确版本以 `package.json` / `package-lock.json`（前端）与 `Cargo.lock`（Tauri Rust 侧）为准，本文件不重复锁定版本号 |
| 文本来源 | 各组件许可证原文随包分发于 `node_modules/<pkg>/LICENSE*` 或 `LICENSE-APACHE` / `LICENSE-MIT`，并以各上游仓库为准 |
| 效力顺序 | 若本文件摘要与上游许可证原文存在差异，**以原文为准**；发现差异请提 Issue 更正 |
| 更新时机 | 新增、升级或移除依赖时同步更新本文件；发行前须复核 |

---

## 2. 许可证总览

| # | 组件 | 用途 | 许可证 | 版权归属 |
| --- | --- | --- | --- | --- |
| 1 | perfect-freehand | 压感笔锋轮廓生成 | MIT | Steve Ruiz |
| 2 | rbush | R-Tree 2D 空间索引 | MIT | Vladimir Agafonkin (mourner) |
| 3 | pdfjs-dist / PDF.js | PDF 解析与分页渲染 | Apache-2.0 | Mozilla Foundation 及贡献者 |
| 4 | katex | LaTeX 公式排版 | MIT | Khan Academy 及贡献者 |
| 5 | marked | Markdown 解析 | MIT | Christopher Jeffrey 及贡献者 |
| 6 | lucide-react | 图标库 | ISC | Lucide Contributors（部分图标版权归 Cole Bemis / Feather，MIT） |
| 7 | zustand | 状态管理 | MIT | Poimandres 及贡献者 |
| 8 | dexie | IndexedDB 持久化 | Apache-2.0 | David Fahlander |
| 9 | react / react-dom | UI 视图层 | MIT | Meta Platforms, Inc. and affiliates |
| 10 | tailwindcss | 原子化 CSS | MIT | Tailwind Labs, Inc. |
| 11 | vite | 构建 / 开发服务器 | MIT | Evan You 及 Vite Contributors |
| 12 | vitest | 单元测试运行器 | MIT | Vitest Team 及贡献者 |
| 13 | Tauri 2.0 | 原生桌面运行时 | MIT 或 Apache-2.0（双许可，任选其一） | Tauri Programme within The Commons Conservancy 及贡献者 |
| 14 | PostgreSQL | 自托管同步关系型数据库 | PostgreSQL License | PostgreSQL Global Development Group |
| 15 | SQLite | 嵌入式本地/轻量后端数据库 | Public Domain | D. Richard Hipp and SQLite contributors |
| 16 | FastAPI | 同步与 OCR/数学服务 API 框架 | MIT | Sebastián Ramírez |
| 17 | Uvicorn | ASGI 服务器 | BSD-3-Clause | Encode OSS |
| 18 | Pix2Text | 本地开源公式与手写 OCR | MIT | Breezedeus |
| 19 | RapidOCR | 轻量本地中英文 OCR | Apache-2.0 | RapidAI |
| 20 | ONNX Runtime | 跨平台离线模型推理引擎 | MIT | Microsoft Corporation |
| 21 | SymPy | 符号数学求解与化简 | BSD-3-Clause | SymPy Development Team |
| 22 | mpmath | 高精度数值计算与积分 | BSD-3-Clause | Fredrik Johansson and contributors |
| 23 | Model Context Protocol SDK | MCP 协议服务端封装 | MIT | Anthropic / MCP contributors |

许可证分布：**MIT × 13 · Apache-2.0 × 3 · BSD-3-Clause × 3 · ISC × 1 · PostgreSQL License × 1 · Public Domain × 1 · 双许可 × 1**。

---

## 3. MIT 许可证

适用于表中第 1、2、4、5、7、9、10、11、12 项，以及第 13 项的可选分支。

### 3.1 许可证全文

```text
MIT License

Copyright (c) <版权持有人及年份，见 3.2 节>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 3.2 各组件版权行

分发本项目时，以下版权声明须与本许可证文本一同保留：

```text
perfect-freehand — Copyright (c) Steve Ruiz
rbush            — Copyright (c) Vladimir Agafonkin
katex            — Copyright (c) Khan Academy and other contributors
marked           — Copyright (c) Christopher Jeffrey and contributors
zustand          — Copyright (c) Poimandres and contributors
react / react-dom— Copyright (c) Meta Platforms, Inc. and affiliates
tailwindcss      — Copyright (c) Tailwind Labs, Inc.
vite             — Copyright (c) Evan You and Vite contributors
vitest           — Copyright (c) Vitest Team and contributors
FastAPI          — Copyright (c) Sebastián Ramírez
Pix2Text         — Copyright (c) Breezedeus
ONNX Runtime     — Copyright (c) Microsoft Corporation
Model Context Protocol SDK — Copyright (c) Anthropic / MCP contributors
```

> 各组件 LICENSE 文件中的年份区间为其原始表述，本文件按持有人归并以避免转录失真；如需逐字引用，取该组件随包分发的 `LICENSE` 原文。

### 3.3 义务要点

- **必须**在源码与二进制分发中保留上述版权声明与许可声明（"included in all copies or substantial portions"）。
- **允许**商用、修改、再许可与合并入其他许可证更严格的工程（MIT 与 AGPL-3.0 兼容）。
- **不提供**任何担保；作者不对使用后果承担责任。
- **不得**使用作者姓名或商标为衍生产品背书（许可证未授予商标权）。

---

## 4. Apache License 2.0

适用于：**pdfjs-dist / PDF.js**（Mozilla Foundation）、**dexie**（David Fahlander）、**RapidOCR**（RapidAI）。

完整文本见 <https://www.apache.org/licenses/LICENSE-2.0>，随包位于各组件的 `LICENSE` 文件。以下为与本项目分发直接相关的关键条款摘要。

### 4.1 第 2 条 · 版权许可授予（Grant of Copyright License）

> 每位贡献者授予你永久、全球、非独占、免费、免版税、不可撤销的版权许可，允许你以源码或对象形式复制、准备衍生作品、公开展示、公开表演、再许可与分发该作品及其衍生作品。

要点：可商用、可修改、可闭源分发衍生作品（但须满足第 4 条）。

### 4.2 第 3 条 · 专利许可授予（Grant of Patent License）

> 每位贡献者授予你永久、全球、非独占、免费、免版税、不可撤销的专利许可，以制造、使用、销售、许诺销售、进口及以其他方式转让该作品。

要点：终止条件为**你对该项目提起专利诉讼**（主张该作品构成专利侵权），许可自起诉之日起终止。此为 Apache-2.0 与 MIT 的主要差异，也是本项目接受该条款的原因——不引入专利报复风险。

### 4.3 第 4 条 · 再分发条件（Redistribution）

分发本项目（含上述组件）时须满足：

| 条款 | 要求 | 本项目落实方式 |
| --- | --- | --- |
| 4(a) | 向其他接收者提供本作品或其衍生作品的副本时，须一并提供 Apache-2.0 许可证文本 | 随安装包 / 源码分发本文件，完整文本可离线获取 |
| 4(b) | 修改过的文件须携带显著声明，说明你修改了这些文件 | 本项目不修改上游源码；如需 patch，在 `patches/` 内逐文件注明 |
| 4(c) | 从源码分发衍生作品时，须保留原作品中的所有版权、专利、商标与归属声明（排除与衍生作品任何部分无关的声明） | 保留各组件 `LICENSE` / `NOTICE` 原文件 |
| 4(d) | 若原作品含 `NOTICE` 文件，衍生作品分发时须在可读位置包含其中归属声明（可在 `NOTICE` 或随附文档中，不得修改声明内容） | 见下方 4.4 节 |

### 4.4 NOTICE 归属声明

```text
This product includes software developed at
The Mozilla Foundation (https://www.mozilla.org/).

This product includes Dexie.js, Copyright (c) David Fahlander.
```

> 若上游 `NOTICE` 内容更新，以更新后的原文替换本节对应段落。

### 4.5 第 7 条 · 担保免责（Disclaimer of Warranty）

> 除非适用法律要求或书面同意，许可方按"现状"提供作品，不提供任何明示或默示担保，包括但不限于适销性、特定用途适用性与不侵权的担保。

### 4.6 第 8 条 · 责任限制（Limitation of Liability）

> 在任何情况下，且不论依据何种法律理论（侵权、合同或其他），除非适用法律要求，任何贡献者均不对你承担损害赔偿责任，包括因本许可证或使用本作品产生的任何直接、间接、特殊、偶然或后果性损害。

### 4.7 商标

Apache-2.0 第 6 条明确**不授予商标、服务标记、商号使用权**。本项目不使用 Mozilla、PDF.js、Dexie 的名称或标识作为自身品牌、背书或推广素材。

---

## 5. ISC 许可证

适用于：**lucide-react**（Lucide Contributors；其中部分图标源自 Feather 项目，版权归 Cole Bemis，按 MIT 授权）。

### 5.1 许可证全文

```text
ISC License

Copyright (c) Lucide Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### 5.2 义务要点

- 与 MIT 实质等价，措辞更短：**保留版权声明与许可声明**即为全部义务。
- 允许商用、修改与再分发，无担保。
- Feather 来源图标的 MIT 声明须同样保留：

```text
Feather icons — Copyright (c) Cole Bemis (MIT License)
```

---

## 6. 双许可组件：Tauri 2.0

Tauri Programme within The Commons Conservancy 以 **MIT 或 Apache-2.0** 双许可发布，使用者可**任选其一**并遵守所选许可证的全部条款。

| 选项 | 义务 | 本项目取舍 |
| --- | --- | --- |
| MIT | 保留版权与许可声明 | 采用 |
| Apache-2.0 | 保留声明 + 遵守第 4 条再分发条件 + NOTICE（如有） | 备选，条款见第 4 节 |

本项目按 **MIT** 分支履行义务，同时保留 Apache-2.0 文本以覆盖 Tauri 依赖树中仅以 Apache-2.0 发布的 Rust crate（如 `tauri-utils` 等，具体以 `Cargo.lock` 与各 crate 的 `license` 字段为准）。分发时两种文本一并随附，接收者可自行选择。

---

## 6（续）. 后端、OCR 与数学求解补充许可证

### 6.1 BSD-3-Clause 许可证

适用于：**Uvicorn**（Encode OSS）、**SymPy**（SymPy Development Team）、**mpmath**（Fredrik Johansson and contributors）。

- 允许以源码与二进制形式商用、修改与再分发，须保留版权声明、条件列表与免责声明；
- 不得未经许可使用版权持有人或贡献者名称为衍生产品背书；
- 与 GNU AGPL-3.0 兼容。

### 6.2 PostgreSQL License

适用于：**PostgreSQL**（PostgreSQL Global Development Group）。

- 宽松类 MIT/BSD 许可证，允许商用、修改与再分发，仅需在所有副本中保留原版权声明、许可声明与免责条款；
- 与 GNU AGPL-3.0 兼容。

### 6.3 Public Domain（公共领域声明）

适用于：**SQLite**（D. Richard Hipp and SQLite contributors）。

- SQLite 源码由作者明确奉献至公共领域（Public Domain），不设版权限制，可自由用于任意开源或商业分发。

---

## 7. 平台运行时组件（非本项目开源依赖）

| 组件 | 提供方 | 性质 | 分发方式 |
| --- | --- | --- | --- |
| Microsoft Edge WebView2 Runtime | Microsoft Corporation | 闭源、免费 redistributable | **不打包进本项目产物**，依赖系统 Evergreen Runtime（Windows 10/11 通常预装），或由安装程序引导下载 |

说明：WebView2 是 Tauri 在 Windows 上的渲染承载层，属操作系统级运行时而非本项目源码依赖，其许可由 Microsoft 单独提供，不受本文件第 3–6 节约束。本项目不修改、不重分发该运行时二进制。

---

## 8. 与本项目 AGPL-3.0 许可证的关系

| 问题 | 结论 |
| --- | --- |
| 第三方组件是否被"传染"为 AGPL？ | 否。MIT / ISC / Apache-2.0 均为宽松许可，其代码保持原许可证，不因被 InkOS 引用而改变 |
| InkOS 是否可整体以 AGPL-3.0 分发？ | 是。三类许可证均与 AGPL-3.0 / GPL-3.0 兼容，可聚合并以 AGPL-3.0 覆盖本项目自身代码 |
| 用户对 InkOS 行使 AGPL 权利时，能否获取第三方组件源码？ | 能。第三方源码随 `node_modules` 分发，或按其仓库地址获取；本项目不额外限制 |
| InkOS 的网络服务条款（AGPL §13）是否影响第三方组件？ | 否。§13 仅针对本项目自身代码；第三方组件仍按其原许可证判定 |
| 是否允许闭源商用分发？ | 第三方部分允许；但本项目自身代码受 AGPL-3.0 约束，衍生分发须开源并提供对应源码 |

---

## 9. 合规自查清单（发行前执行）

1. `npm ls --all` 与 `cargo tree` 输出中**不存在** GPL-2.0-only、SSPL、Commons-Clause、"仅限非商业"或"禁止反向工程"类许可证。
2. `node_modules` 中所有生产依赖的 `LICENSE` 文件存在且未被裁剪（打包工具未剔除 license 文件）。
3. 本文件第 2 节总览与 `package.json` 实际依赖**一一对应**，无遗漏、无幽灵条目。
4. 第 4.4 节 NOTICE 与上游 `NOTICE` 原文一致。
5. 安装包内可离线查阅 MIT / ISC 全文与 Apache-2.0 完整文本（或提供稳定镜像地址）。
6. 产物界面与导出文件中**不包含**任何第三方水印或强制署名标识。
7. `ACKNOWLEDGEMENTS.md` 的致谢表格与本文件总览同步更新。

---

## 10. 联系与更正

若你认为本文件存在归属错误、遗漏组件或条款表述不当，请在本仓库提 Issue，标题前缀使用 `[license]`。我们承诺在确认后 72 小时内更新，并在 `THIRD_PARTY_NOTICES.md` 的版本记录中留痕。

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v1.0 | 2026-12 | 首次发布：Phase 0 依赖清单，13 个上游组件 |
| v1.1 | 2026-12 | 补充自托管后端、OCR、数学求值与 MCP 上游组件（PostgreSQL、SQLite、FastAPI、Uvicorn、Pix2Text、RapidOCR、ONNX Runtime、SymPy、mpmath、MCP SDK） |

---

<sub>本文件不构成法律意见；商业发行前建议由法务复核。</sub>
