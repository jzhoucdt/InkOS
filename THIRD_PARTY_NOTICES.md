# 第三方开源许可证声明
# Third-Party Notices

本文件列出 **素幅 · Folven Canvas** 的直接依赖、随附资源与部分相关组件。项目自身采用 [AGPL-3.0-only](./LICENSE)；上游项目与选型理由见[开源致谢](./ACKNOWLEDGEMENTS.md)。

## 1. 适用范围

- 版本依据：[前端清单](./package.json)与[锁文件](./package-lock.json)、[原生端清单](./src-tauri/Cargo.toml)与[锁文件](./src-tauri/Cargo.lock)、第 2.4 节的 Python 需求文件。版本范围不是安装版本；[pyproject.toml](./pyproject.toml) 仅配置 Ruff。
- 每个生态内按直接包名去重，含开发、测试和条件依赖；不把附带资源、传递依赖或外部服务重复计入。列出开发工具不表示其代码随应用分发。
- 表中为许可证及归属索引，年份按已核对的声明摘录，不用包作者或发布日期推算。`OR` 表示可选其一，`AND` 表示两者均适用。发行时须核对实际产物及其传递依赖，随附所需的原文；本文件不能代替完整许可包。

## 2. 直接依赖（89 项）

### 2.1 前端运行时（22）

| 包 | 锁定版本 | 许可证 | 版权或来源 |
| --- | --- | --- | --- |
| `@embedpdf/pdfium` / PDFium | 2.15.1 | MIT（封装）；BSD-3-Clause、Apache-2.0（引擎，见 `LICENSE.pdfium`） | 2024 CloudPDF, Ji Chang；2014 PDFium Authors。Type 1 shading 页面按需加载的 WASM，内嵌资源见[第 6 节](#6-随附资源与附加声明) |
| `@fontsource-variable/jetbrains-mono` | 5.3.0 | OFL-1.1 | 2020 The JetBrains Mono Project Authors |
| `@folven/auth` | 0.1.0 | MIT | Zheyue (Nanjing) Technology Co., Ltd. |
| `@folven/desktop-updater` | 0.1.0 | MIT | Zheyue (Nanjing) Technology Co., Ltd. |
| `@folven/tokens` | 0.1.0 | MIT | Zheyue (Nanjing) Technology Co., Ltd. |
| `@fontsource-variable/plus-jakarta-sans` | 5.3.0 | OFL-1.1 | 2020 The Plus Jakarta Sans Project Authors |
| `@noble/hashes` | 1.8.0 | MIT | 2022 Paul Miller |
| `@tauri-apps/api` | 2.13.0 | Apache-2.0 OR MIT | 2017 - Present Tauri Apps Contributors |
| `dexie` | 4.4.7 | Apache-2.0 | 2014-2017 David Fahlander（见第 4 节） |
| `jszip` | 3.10.2 | MIT OR GPL-3.0-or-later | 2009-2016 Stuart Knightley, David Duponchel, Franz Buchinger, António Afonso |
| `katex` | 0.19.1 | MIT | 2013-2020 Khan Academy and other contributors |
| `lucide-react` | 1.88.0 | ISC | 2026 Lucide Icons and Contributors；Feather 衍生图标另见第 5 节 |
| `mammoth` | 1.13.0 | BSD-2-Clause | 2013, Michael Williamson |
| `marked` | 18.4.0 | MIT | 2018+, MarkedJS；2011-2018, Christopher Jeffrey |
| `pako` | 1.0.11 | MIT AND Zlib | 2014-2017 Vitaly Puzrin and Andrei Tuputcyn；移植部分见第 6 节 |
| `pdf-lib` | 1.17.1 | MIT | 2019 Andrew Dillon |
| `pdfjs-dist` | 6.5.438 | Apache-2.0 | 2024 Mozilla Foundation（PDF.js 构建文件头） |
| `perfect-freehand` | 1.2.3 | MIT | 2021 Stephen Ruiz Ltd |
| `rbush` | 4.0.1 | MIT | 2024 Volodymyr Agafonkin |
| `react`、`react-dom` | 19.3.1 | MIT | Meta Platforms, Inc. and affiliates. |
| `zustand` | 5.1.0 | MIT | 2019 Paul Henschel |

### 2.2 前端开发、构建与测试（16）

| 包 | 锁定版本（同列顺序） | 许可证 | 版权或来源 |
| --- | --- | --- | --- |
| `@biomejs/biome` | 2.6.11 | MIT OR Apache-2.0 | 2023 Biome Developers and Contributors；另附 `ROME-LICENSE-MIT`（2020-2023 Rome Tools） |
| `@folven/guard` | 0.1.0 | MIT | Zheyue (Nanjing) Technology Co., Ltd. |
| `@tailwindcss/vite`、`tailwindcss` | 4.3.5 | MIT | Tailwind Labs, Inc. |
| `@tauri-apps/cli` | 2.13.0 | Apache-2.0 OR MIT | 2017 - Present Tauri Apps Contributors |
| `@testing-library/react` | 16.3.3 | MIT | 2017-Present Kent C. Dodds |
| `@types/katex`、`@types/rbush`、`@types/react`、`@types/react-dom` | 0.16.8、4.0.0、19.3.3、19.3.0 | MIT | Microsoft Corporation |
| `@vitejs/plugin-react` | 6.3.1 | MIT | 2019-present, Yuxi (Evan) You and Vite contributors |
| `fake-indexeddb` | 6.2.9 | Apache-2.0 | 2017 Jeremy Scheff |
| `jsdom` | 27.4.0 | MIT | 2010 Elijah Insua |
| `typescript` | 5.9.3 | Apache-2.0 | Microsoft；另见 `ThirdPartyNoticeText.txt` |
| `vite` | 8.4.1 | MIT | 2019-present, VoidZero Inc. and Vite contributors |
| `vitest` | 5.1.2 | MIT | 2021-Present VoidZero Inc. and Vitest contributors |

npm 38 包按锁文件主许可统计（合并顺序相反的 `OR`）：MIT × 25、Apache-2.0 × 4、MIT OR Apache-2.0 × 3、OFL-1.1 × 2、ISC、BSD-2-Clause、MIT OR GPL-3.0-or-later、MIT AND Zlib 各 1。除 Biome（按锁文件完整性校验上游发布包）外，均核对过相同版本的本地安装包。

### 2.3 原生端 Rust（16）

按锁文件根包解析，非同名 crate 的最高版本。16 个直接包均核对本地清单：**MIT OR Apache-2.0 × 14、MIT × 2**。归属取自 MIT 文本；`webview2-com` 的发布包未附原文，按其源码提交 `edc2caf8` 的上游 `LICENSE` 核对。

| 范围 | crate | 锁定版本（同列顺序） | 许可证 | 版权或来源 |
| --- | --- | --- | --- | --- |
| 通用 | `tauri`、`tauri-plugin-process` | 2.13.0、2.4.0 | Apache-2.0 OR MIT | 2017 - Present Tauri Apps Contributors |
| 通用 | `reqwest` | 0.12.28 | MIT OR Apache-2.0 | 2016-2025 Sean McArthur |
| 通用 | `semver`、`serde`、`serde_json` | 1.0.28、1.0.229、1.0.154 | MIT OR Apache-2.0 | MIT 正文未署名；`serde_json` 内的 lexical 部分署名 Alexander Huszagh |
| 通用 | `tokio` | 1.54.1 | MIT | Tokio Contributors |
| 通用 | `url` | 2.5.9 | MIT OR Apache-2.0 | 2013-2025 The rust-url developers |
| 非 Android / iOS | `tauri-plugin-updater` | 2.14.1 | Apache-2.0 OR MIT | 2017 - Present Tauri Apps Contributors |
| Windows | `base64`、`png` | 0.22.1、0.18.1 | MIT OR Apache-2.0 | 2015 Alice Maz；2015 nwin |
| Windows | `webview2-com` | 0.39.1 | MIT | 2021 Bill Avery（绑定，不含 SDK Loader） |
| Windows | `windows`、`windows-sys` | 0.62.2、0.60.2 | MIT OR Apache-2.0 | Microsoft Corporation |
| Windows | `tauri-plugin-single-instance` | 2.4.5 | Apache-2.0 OR MIT | 2017 - Present The Tauri Programme in the Commons Conservancy |
| 构建 | `tauri-build` | 2.8.0 | Apache-2.0 OR MIT | 2017 - Present Tauri Apps Contributors |

本项目对 Tauri 采用 MIT 分支。三个插件还附有 `LICENSE.spdx`。传递依赖需单独核对，例如 `tauri-utils` 同为双许可，而 `tao` 为 Apache-2.0。

### 2.4 Python（35）

范围：[服务端](./server/requirements.txt)、[PostgreSQL](./server/requirements-postgres.txt)、[OCR](./server/requirements-ocr.txt)、[MCP](./mcp/requirements.txt)、[MCP HTTP](./mcp/requirements-http.txt) 各有 11、1、18、8、7 条直接声明（不展开 `-r`）。按发行包名去重，不另计 extras。**本地**为符合约束的安装样本（20 包），**上游**为对应 wheel 或源码标签（15 包）；核对版本不等于部署锁定版本。

| 范围 | 包 | 核对版本 | 许可证 | 版权或来源 |
| --- | --- | --- | --- | --- |
| 服务端、MCP、HTTP | `fastapi` | 本地 0.115.6 | MIT | 2018 Sebastián Ramírez |
| 服务端、HTTP | `uvicorn` | 本地 0.34.0 | BSD-3-Clause | 2017–present Encode OSS Ltd |
| 服务端 | `wsproto` | 本地 1.3.2 | MIT | 2017 Benno Rice and contributors |
| 服务端、MCP | `pydantic` | 本地 2.14.4 | MIT | 2017–present Pydantic Services Inc. and individual contributors |
| 服务端、MCP（测试） | `pytest` | 本地 8.4.2 | MIT | 2004 Holger Krekel and others |
| 服务端、MCP | `httpx` | 本地 0.28.1 | BSD-3-Clause | 2019 Encode OSS Ltd |
| 服务端 | `zstandard` | 本地 0.24.0 | BSD-3-Clause | 2016 Gregory Szorc |
| 服务端、MCP | `orjson` | 本地 3.13.0 | MPL-2.0 AND (Apache-2.0 OR MIT) | 2018–2026 ijl 等；3.10.0 为 Apache-2.0 OR MIT |
| 服务端 | `PyJWT[crypto]` | 本地 2.10.1 | MIT | 2015–2022 José Padilla |
| 服务端 | `cryptography` | 本地 46.0.3 | Apache-2.0 OR BSD-3-Clause | 各贡献者 |
| 服务端 | `defusedxml` | 本地 0.7.1 | PSF-2.0 | 2013 Christian Heimes |
| PostgreSQL、HTTP | `psycopg[binary,pool]` / `psycopg[binary]` | 本地 3.2.3 | LGPLv3 | 2020 The Psycopg Team；另核对 `psycopg-binary` 与随附库 |
| HTTP、PostgreSQL 的 pool 扩展 | `psycopg-pool` | 上游 3.2.4 | LGPLv3 | The Psycopg Team |
| HTTP | `mcp` | 本地 1.30.0 | MIT | 2024 Anthropic, PBC |
| HTTP | `starlette` | 本地 0.41.3 | BSD-3-Clause | 2018 Encode OSS Ltd |
| MCP、OCR | `pillow` | 本地 12.3.0 | MIT-CMU | 1997–2011 Secret Labs AB；1995–2011 Fredrik Lundh and contributors；2010 Jeffrey 'Alex' Clark and contributors |
| MCP、HTTP | `pypdfium2` | 上游 4.30.0 | (Apache-2.0 OR BSD-3-Clause) AND LicenseRef-PdfiumThirdParty | 2024 geisserml 等；按 wheel 的 `dep5-wheel` 和 `LicenseRef-PdfiumThirdParty.txt` 保留各方声明 |
| MCP | `tzdata` | 本地 2026.6 | Apache-2.0 | 2020 Paul Ganssle (Google)；2026 Stan Ulbrych |
| OCR | `numpy` | 本地 1.26.4 | BSD-3-Clause | 2005–2023 NumPy Developers |
| OCR | `opencv-python`、`opencv-python-headless` | 上游 4.11.0.86 | 打包代码 MIT；OpenCV Apache-2.0 | Olli-Pekka Heinisuo、OpenCV 贡献者；另见 `LICENSE-3RD-PARTY.txt`（含 FFmpeg 等） |
| OCR | `onnxruntime` | 上游 1.24.4 | MIT | Microsoft Corporation |
| OCR | `rapidocr-onnxruntime`、`rapidocr` | 上游 1.4.4、3.9.1 | Apache-2.0 | 2021 RapidOCR Authors、2021 RapidAI |
| OCR | `rapid-latex-ocr` | 上游 0.0.9 | **待澄清**：元数据为 Apache-2.0，wheel 内 `LICENSE` 为 MIT | 2023 RapidAI；不可据此推定为双许可 |
| OCR | `requests` | 本地 2.32.5 | Apache-2.0 | Kenneth Reitz |
| OCR | `pix2text` | 上游 1.1.7 | MIT | 2022 BreezeDeus |
| OCR | `cnocr[ort-cpu]`、`cnstd` | 上游 2.3.2、1.2.7 | Apache-2.0 | Breezedeus 等；保留随包第三方声明 |
| OCR | `optimum[onnxruntime]`、`transformers` | 上游 1.27.0、4.53.3 | Apache-2.0 | Hugging Face 团队及贡献者 |
| OCR | `torch` | 上游 2.8.0 | BSD-3-Clause | Facebook, Inc.、Idiap、Deepmind、NEC、NYU 等；保留含 Caffe2 的完整归属清单 |
| OCR | `torchvision` | 上游 0.23.0 | BSD-3-Clause | 2016 Soumith Chintala |
| OCR | `sympy` | 本地 1.14.0 | BSD-3-Clause | 2006–2023 SymPy Development Team；另含 Diofant、PyDy 等声明 |
| OCR | `antlr4-python3-runtime` | 本地 4.11.1 | BSD-3-Clause | 2012–2022 The ANTLR Project（上游许可） |

Python 未统一锁版，故不以样本推算固定许可分布。分发前核对所选平台的 wheel、原生库及下载的模型权重；先向上游澄清 `rapid-latex-ocr` 0.0.9 的许可冲突。注释中的 GPU、DirectML 示例不计入清单。

## 3. MIT 许可证

适用于第 2 节中的 MIT 部分及选择 MIT 的双许可组件。版权归属见各表，具体措辞与附加声明以各包原文为准。

### 3.1 许可证全文

```text
MIT License

Copyright (c) <见第 2 节各组件的版权声明>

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

## 4. Apache License 2.0

再分发时提供[许可证全文](https://www.apache.org/licenses/LICENSE-2.0)，对修改过的文件显著标注变更；分发衍生作品源码时保留相关声明，原作含 `NOTICE` 时按第 4(d) 条提供适用的归属声明。`pdfjs-dist` 根目录有 `LICENSE`，未见独立 `NOTICE`。

`google/ink-stroke-modeler`（Copyright 2022–2023 Google LLC）及 `google/ink`（Copyright 2024 Google LLC）均按 Apache License 2.0 授权。本仓库的 `src/engine/v2/strokeModeler.ts` 和 `src/engine/v2/platformAdapter.ts` 基于上述项目进行纯 TypeScript 移植与改编，并加入临界阻尼闭式积分及 CJK 折角顶点锁定与分段逻辑。两个上游 GitHub 仓库均未包含独立的根目录 `NOTICE` 文件。依照 Apache-2.0 §4(b)，分发改编源码时保留这两份模块中的归属与修改声明。

以下为 `dexie/NOTICE`：

```text
Dexie.js

Copyright (c) 2014-2017 David Fahlander

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

---

## 5. Lucide 与 Feather 图标

适用于：**lucide-react**（Lucide Contributors；其中部分图标源自 Feather 项目，版权归 Cole Bemis，按 MIT 授权）。

### 5.1 ISC 许可证全文

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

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

### 5.2 Feather 衍生图标（MIT）

`lucide-react/LICENSE` 列明源自 Feather 的图标及对应 MIT 全文。分发时保留其中的图标清单、许可和下列版权声明：

```text
Copyright (c) 2013-present Cole Bemis
```

## 6. 随附资源与附加声明

- **界面字体**：[JetBrains Mono](./public/fonts/jetbrains-mono-OFL.txt) 与 [Plus Jakarta Sans](./public/fonts/plus-jakarta-sans-OFL.txt) 的版权和 SIL OFL 1.1 全文位于 `public/fonts/`。随字体保留；仅列入 CSS 回退栈的系统字体不视为随包分发。
- **KaTeX 数学字体**：引擎为 MIT，`katex/dist/fonts/` 的 20 款字体（TTF、WOFF、WOFF2）为 SIL OFL 1.1，© 2009–2010 Design Science, Inc.；© 2014–2018 Khan Academy。随附上述版权与 [OFL 1.1 正文](./public/fonts/jetbrains-mono-OFL.txt)（仅正文通用），并保留字体内的保留名称声明：`KaTeX_` 加 `AMS`、`Caligraphic`、`Fraktur`、`Main`、`Math`、`SansSerif`、`Script`、`Size1` 至 `Size4`、`Typewriter`。
- **本地标识**：`public/` 的应用图标及 `src/` 中自绘的工具图形与 Lucide 图标分开管理，未发现额外的第三方图标包。
- **Markdown**：`marked/LICENSE` 另含 John Gruber 的 Markdown 声明（Copyright © 2004, John Gruber；BSD 三条款），勿只截取 MIT 部分。
- **压缩**：`pako/lib/zlib/README` 及源码头另列 (C) 1995-2013 Jean-loup Gailly and Mark Adler、(C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin。保留 Zlib 声明，修改源码须注明，不得误述来源。
- **PDF 写出**：`pdf-lib` 的 `@pdf-lib/standard-fonts` 字体度量数据包为 MIT（2018 Andrew Dillon；原 `afm` 项目 2015–2018 Christopher Brown）。保留各数据集内的 Adobe 版权与商标声明，另核对数据再分发条件。图像处理还使用 `@pdf-lib/upng`（MIT，2017 Photopea）。
- **DOCX 符号**：Mammoth 使用 `dingbat-to-unicode`（BSD-2-Clause，2021 Michael Williamson）的符号映射表，不是相应的字体文件。

**PDFium WASM**：[渲染工作线程](./src/pdf/pdfium.worker.ts) 通过 `?url&no-inline` 引用 `@embedpdf/pdfium` 的 `pdfium.wasm`。按需加载的二进制文件也属于发行资源。包内 `LICENSE` 是封装层的 MIT 许可；`LICENSE.pdfium` 包含 PDFium 的 BSD 三条款声明和 Apache 2.0 全文。分发时应保留两份文件，并核对该构建所含第三方组件的声明。Python 的 `pypdfium2` 另见[第 2.4 节](#24-python35)。

在 2.15.1 的 `dist/pdfium.wasm` 中核对到以下内嵌资源：

- **字体**：`AdobeFont-1.0: ChromeSansMM`、`AdobeFont-1.0: ChromeSerifMM`。内嵌版权声明为 `Copyright (c) 1990-1994 Adobe Systems Incorporated`。
- **CMap**：`Adobe-CNS1-UCS2`、`Adobe-GB1-UCS2`、`Adobe-Japan1-UCS2`、`Adobe-Korea1-UCS2`。分发时另核对对应的 Adobe 声明。

[PDF.js 资源加载器](./src/pdf/pdfResources.ts) 还导入下列 `pdfjs-dist` 资源。文件匹配规则并不复制许可文本；分发时须另附对应声明，不应将所有资源统称为 Apache-2.0。

| 资源 | 包内原文 | 归属及许可 |
| --- | --- | --- |
| CMap | `cmaps/LICENSE` | 1990-2009 Adobe Systems Incorporated，BSD-3-Clause |
| Foxit 字体 | `standard_fonts/LICENSE_FOXIT` | 2014 PDFium Authors，BSD-3-Clause |
| Liberation Sans 1.07.4 | `standard_fonts/LICENSE_LIBERATION` | 2007-2011 Red Hat, Inc.；GPL v2 附字体嵌入等例外及附加条款，非 OFL；核对字体对应源码的提供方式 |
| JBIG2 | `wasm/LICENSE_JBIG2`、`LICENSE_PDFJS_JBIG2` | 2014 The PDFium Authors（BSD 三条款及 Apache-2.0 文本）；2026 Mozilla Foundation（Apache-2.0） |
| OpenJPEG | `wasm/LICENSE_OPENJPEG`、`LICENSE_PDFJS_OPENJPEG` | UCL 等多位权利人及 2024 Mozilla Foundation，BSD-2-Clause |
| qcms | `wasm/LICENSE_QCMS`、`LICENSE_PDFJS_QCMS` | 2009-2024 Mozilla Corporation、1998-2007 Marti Maria；两份 MIT 文本 |
| QuickJS | `wasm/LICENSE_QUICKJS`、`LICENSE_PDFJS_QUICKJS` | 2017-2021 Fabrice Bellard、Charlie Gordon；2026 Mozilla Foundation，MIT |

## 7. 相关组件与平台运行时（不计入直接依赖）

| 组件 | 来源与分发说明 |
| --- | --- |
| PostgreSQL / SQLite | PostgreSQL Global Development Group（PostgreSQL License）；SQLite 作者将源码奉献至公共领域。数据库不等同于 Python 驱动。 |
| mpmath | 2005–2021 Fredrik Johansson and mpmath contributors（BSD-3-Clause）；SymPy 的传递依赖，[OCR 工作进程](./sidecar/ocr_worker.py) 也直接调用。 |
| WebView2 SDK Loader | Windows MSVC 构建通过 `webview2-com-sys` 静态链接 `WebView2LoaderStatic.lib`。Copyright (C) Microsoft Corporation. All rights reserved. 分发时须提供对应 SDK 的 `LICENSE.txt`（BSD 三条款型）与适用的 `NOTICE.txt`。 |
| 系统 WebView | Windows NSIS 使用已有 WebView2 Evergreen Runtime，缺失时默认下载引导程序；未配置固定版运行时。Android 使用平台 WebView。 |
| Python | Windows [打包配置](./src-tauri/tauri.conf.json) 包含 OCR 工作脚本，解释器由外部环境提供。 |

## 8. 发行前核对

1. 按目标与功能核对实际分发的 Web、桌面、Android、容器和 Python 环境，覆盖直接、传递与静态链接组件，以及字体、模型、WASM 和构建工具嵌入的代码。
2. 随产物提供可读的版权、许可、免责与适用的 `NOTICE` 原文。BSD 二进制再分发须在文档或其他随附材料中保留版权、条件和免责声明；三条款还限制未经许可的背书。开发机上的 `node_modules` 不能替代交付。
3. 按所选许可核对源码提供、修改标记及重新链接等义务；不要从项目自身的 AGPL-3.0-only 推断第三方组件的许可或兼容性。依赖变更时同步更新清单与致谢。

---

## 9. 联系与更正

若你认为本文件存在归属错误、遗漏组件或条款表述不当，请在本仓库提 Issue，标题前缀使用 `[license]`。我们承诺在确认后 72 小时内更新，并在 `THIRD_PARTY_NOTICES.md` 的版本记录中留痕。

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v1.0 | 2026-12 | 首次发布：Phase 0 依赖清单，13 个上游组件 |
| v1.1 | 2026-12 | 补充自托管后端、OCR、数学求值与 MCP 上游组件（PostgreSQL、SQLite、FastAPI、Uvicorn、Pix2Text、RapidOCR、ONNX Runtime、SymPy、mpmath、MCP SDK） |
| v1.2 | 2026-12 | 按清单区分直接依赖、随附资源与外部运行时，核对归属和发行要求 |
| v1.3 | 2026-12 | 补充 PDFium 2.15.1 封装、引擎、WASM 内嵌字体与 CMap 声明；标明 `rapid-latex-ocr` 0.0.9 的元数据与 wheel 许可冲突 |
| v1.4 | 2026-12 | 补充 Google Ink 项目 Apache-2.0 归属与适配模块声明；校正 npm 及直接依赖数量 |

---

<sub>本文件不构成法律意见；商业发行前建议由法务复核。</sub>
