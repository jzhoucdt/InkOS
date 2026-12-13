# 自定义中文/英文手写 `.ttf` 字体制作与导入教程

本教程面向希望把**自己的手写笔迹**带进 InkOS 的进阶用户。目标不是“做一套字库产品”，而是做一款足够干净、基线稳定、覆盖你常用字符的个人手写字体，用于 AI 手写笔记图层与 Math Notes 的文字批注。

> `.inkos` 中与字体、AI 图层相关的容器字段见 [`file-format-spec.md`](./file-format-spec.md)。

---

## 1. 「丰俭由人」：默认够用，进阶可选

InkOS 在字体上遵循「丰俭由人」原则：

| 层次 | 做法 | 成本 | 适合谁 |
| --- | --- | --- | --- |
| 默认 | 直接使用 InkOS 内置的开源手写/手写风格字体 | 零配置 | 绝大多数用户；开箱即用，离线可用 |
| 进阶 | 用本教程制作个人 `.ttf`，在设置中导入 | 几十分钟到几天 | 希望 AI 笔记看起来像“自己写的”的用户 |
| 专业 | 建立完整字集、版本管理、许可证与批量重建流水线 | 持续投入 | 长期写作、教学、内容创作者 |

默认字体不依赖网络，也不会因为你不导入个人字体而降低任何核心能力。个人字体是**增强项**，不是启用 AI 手写的前置条件。导入后如果字体缺失、损坏或被删除，InkOS 应当回退到内置字体，并保留原始文本与已有笔迹。

---

## 2. 它会被用在哪里

### 2.1 AI 手写笔记图层：`ink_write_handwritten_note`

`ink_write_handwritten_note` 负责把一段文字转成 `ai-notes` 图层上的手写笔迹。自定义 `.ttf` 提供的是**字形轮廓**：工具读取字体的 `glyf` 轮廓，按字号、行距、基线排列，再模拟压感、倾角与轻微抖动，最终写成一条条 `stroke`。

关键点：

- 生成结果落在独立的 `ai-notes` 图层，不覆盖人工墨迹；可单独显隐、锁定、回滚、删除。
- 导出的 `.inkos` 同时保留 `aiTextRuns` 语义文本。即使之后换字体，只要文本还在，就能重新排版；搜索也优先搜这段文本，而不是 OCR 笔迹。
- 字体只影响“看起来像不像你写的”，不影响文本内容与可搜索性。

### 2.2 Math Notes 的文字与批注

Math Notes 里有两类内容，必须区分：

| 内容 | 使用的字体 | 是否受自定义 `.ttf` 影响 |
| --- | --- | --- |
| 公式主体（分数、根号、上下标、积分、矩阵） | KaTeX 数学字体 | 否。数学排版依赖 TeX 字体度量，不能被普通 TTF 替代 |
| 文字说明、标题、单位、旁注、标签 | 正文字体 | 是。可绑定个人手写字体 |

不建议把自定义 TTF 强行绑定到公式主体。KaTeX 需要斜体校正、根号高度、分数间距、上下标偏移等数学字体常量；普通手写 TTF 没有这些表，强行替换会把 `\frac`、`\sqrt`、`\sum` 排歪。正确做法是：**公式交给 KaTeX，文字与批注交给你的手写字体**。

如果你希望公式也呈现手写感，优先在 Math Notes 的画布上手写，或用 AI 手写工具生成“公式的墨迹版本”；不要通过替换数学字体来实现。

---

## 3. 先决定字集：不要一上来就写 8000 字

做字体最耗时的不是“写”，而是“补齐、校准、检查”。先按使用场景分层，逐层扩展。

### 3.1 覆盖分层

| 层级 | 字符集 | 约数量 | 适用场景 |
| --- | --- | --- | --- |
| T0 | ASCII 可打印字符 `0x20–0x7E`、中文标点、常用数学符号 | 150–250 | 英数、公式批注、短标签 |
| T1 | 《通用规范汉字表》一级字表 3500 字 + T0 | 约 3650 | 日常中文手写笔记 |
| T2 | 一级 3500 + 二级 3000，共 6500 字 + T0 | 约 6650 | 学术阅读、长文批注、AI 笔记 |
| T3 | 《通用规范汉字表》全表 8105 字 + T0 + 扩展符号 | 约 8250 | 全场景、出版级 |

建议：

- 只做英文/数字手写：先做 T0，半天到一天可完成。
- 中文日常笔记：至少 T1；AI 笔记建议 T2，因为模型可能写出“熵、梯度、弛豫、势函数、卷积”等一级表以外的词。
- 学术/教学长期使用：T3，或 T2 + 你专业领域的补充字表。
- 不要为了“看起来完整”而塞入大量你永远不会写的生僻字；缺字时 InkOS 会逐字回退，但混排会破坏整体观感。

### 3.2 字符清单怎么来

1. 从公开的《通用规范汉字表》整理一级/二级字表，保存为 `charset.txt`，每行一个字符或一段连续字符。
2. 把 T0 的 ASCII、中文标点、数学符号单独保存为 `charset-extra.txt`。
3. 按使用频率排序：先写高频字，后写低频字；每完成 500 字导入预览一次，尽早发现基线问题。
4. 建立 `coverage.txt` 记录“已写 / 未写 / 暂不写”，避免重复劳动。

T0 建议至少包含：

```text
ABCDEFGHIJKLMNOPQRSTUVWXYZ
abcdefghijklmnopqrstuvwxyz
0123456789
，。、；：？！“”‘’（）【】《》〈〉—…·／＼
+-×÷=<>≤≥≈≠±√∑∫∂∆∇∞∅∈∉⊂⊃∪∩
%‰°′″
```

数学符号不必追求全覆盖；公式主体由 KaTeX 负责。你的字体只需要覆盖“文字中会出现的符号”，例如单位、变量名、箭头、约等于。

---

## 4. 三条制作路线

### 4.1 路线 A：Calligraphr（低门槛，适合英数与少量中文）

Calligraphr 是在线模板造字服务，适合快速做一套英数、标点、少量符号的个人字体。它不是开源软件，免费档有字符数量、字体数量与模板限制；商用或大批量前请核对当期条款。

步骤：

1. 在 Calligraphr 选择模板，勾选你需要的字符集。英数、标点可以一次生成；中文是否支持、支持多少，取决于当期模板能力，先做小样验证。
2. 下载模板 PDF，打印到 A4 白纸。用同一支黑色中性笔或细头马克笔书写，保持笔压与字重一致。
3. 每个字符写在对应格子里，**不要压线、不要出格**；中文写在格子中央，英文注意基线、x-height 与 ascender/descender。
4. 扫描或拍照：300–600 dpi，灰度或彩色，光线均匀，纸张平整；不要用强透视的手机照片。
5. 上传模板，按提示调整基线、字符间距、缩放；先导出测试 TTF，在系统字体预览里检查。
6. 下载 `.ttf`。如果服务只给 `.otf`，用 FontForge 打开后另存为 TrueType `.ttf`，并确认轮廓仍是 `glyf`。

适合：`AaBbCc 0123`、公式旁注、英文标题、少量中文签名。  
不适合：3500 字以上的中文全字集；这类任务用路线 B/C 更稳。

### 4.2 路线 B：FontForge（开源、可控、适合全字集）

FontForge 是成熟的开源字体编辑器，适合批量导入 SVG、统一度量、修正轮廓方向、生成 TTF。缺点是界面老旧、学习曲线陡。

基本流程：

1. 安装 FontForge。新建字体后打开 `Element > Font Info`：
   - `General`：`em` 设为 `1000`；`Ascent` 设 `880`；`Descent` 设 `120`。
   - `PS Names`：Family、Full name、PostScript name 按第 6 节填写。
   - `OS/2`：Typo Ascender `880`、Typo Descender `-120`、Typo Line Gap `200`；Win Ascent/Descent 要覆盖实际最高/最低轮廓，避免裁剪。
2. `Encoding > Reencode > ISO10646-1 (Unicode)`，确保按 Unicode 码位建槽。
3. 对每个字符：
   - 双击对应码位，`File > Import` 导入 SVG，或直接手绘。
   - 中文全角字身宽度设为 `1000`；英文按比例设置 advance width。
   - 执行 `Element > Correct Direction` 与 `Element > Remove Overlap`，保证孔洞不被填充、轮廓不自交。
4. 用 FontForge 的 Python 脚本批量导入（见附录 A），避免手动点几千次。
5. `File > Generate Fonts`，选择 `TrueType`，保留默认的 Validate before saving；不勾选私有/实验选项，生成 `.ttf`。

优势：完全离线、可脚本化、可复现；适合 T1–T3 全字集。

### 4.3 路线 C：模板网格扫描 + SVG 转 TTF（开源流水线）

这条路线把“写”和“造字”分开：纸上只负责字形，机器负责矢量化与度量。适合大批量、可复现的个人字库。

1. **做模板**：用 Inkscape 或任意矢量工具生成 A4 网格，每页约 10 列 × 14 行，每格不小于 18 × 18 mm；格内画基线、x-height、cap height 辅助线。中文格建议加“田字格”或“米字格”淡线。
2. **书写**：同一支笔、同一力度，一个字符一格；中文居中，英文贴基线；标点单独一格。先写测试页“永、字、八、法、A、a、0、，”，确认大小与基线。
3. **扫描**：600 dpi 灰度，去阴影，轻微透视校正；不要用压缩过度的 JPEG。
4. **二值化与去噪**：用 GIMP/ImageMagick 阈值化，删除小于 2 px 的孤立噪点；保留笔画连接处。
5. **矢量化**：用 Potrace 将每个字符转成 SVG，或用 Inkscape `Path > Trace Bitmap`。每字一个 SVG，命名为 `uni4E00.svg`、`uni6C38.svg`（四位以上大写十六进制码位）。
6. **归一化**：把每个 SVG 的 viewBox 统一到 1000 × 1000 或 1000 × 1200 的设计框；基线、字面框、左右边距按第 5 节设置。不要在 SVG 里保留纸张纹理、网格线或背景。
7. **批量导入 FontForge**：用附录 A 的脚本，按码位建槽、导入轮廓、设宽度、修正方向。
8. **生成与自检**：输出 `.ttf`，用第 7 节的 `fonttools` 脚本检查表结构、`cmap` 覆盖与缺字。

这条路线完全开源，可版本化：`glyphs/*.svg`、`charset.txt`、`build_font.py` 一起进 Git，之后补字只需新增 SVG 再重建。

### 4.4 工具与许可一览

| 工具 | 许可/成本 | 用途 |
| --- | --- | --- |
| FontForge | 开源（GPL） | 字体编辑、批量导入、生成 TTF |
| Inkscape | 开源（GPL） | 模板网格、位图描摹、SVG 归一化 |
| Potrace | 开源（GPL） | 扫描位图转 SVG 轮廓 |
| fonttools | 开源（MIT） | 检查 `cmap`、表结构、缺字 |
| GIMP / ImageMagick | 开源 | 扫描去噪、阈值化、裁剪 |
| Calligraphr | 商业服务，提供免费档 | 低门槛模板造字；使用前核对条款 |

“开源”指工具本身；你用它们生成的字形与字体，版权归属和分发条件由你与素材来源决定，不由工具许可证自动决定。

---

## 5. 字形与度量校准

### 5.1 推荐度量（1000 UPM）

| 项目 | 值 | 说明 |
| --- | --- | --- |
| `unitsPerEm` | 1000 | 也可用 2048；以下按 1000 计，2048 按比例 ×2.048 |
| 基线 | `y = 0` | 中文、英文、标点共用一条基线 |
| CJK 上沿 | `+880` | 汉字字面框上沿 |
| CJK 下沿 | `-120` | 汉字字面框下沿；汉字整体略低于拉丁基线是正常的 |
| 拉丁 ascender | `+750` | `b/d/h/k/l` 等上伸部 |
| 拉丁 descender | `-200` | `g/j/p/q/y` 等下伸部 |
| cap height | `+700` | 大写字母高度 |
| x-height | `+500` | 小写字母主体高度 |
| CJK advance width | `1000` | 全角字身，左右各留 30–50 |
| 拉丁 sidebearing | 40–80 | 按字形宽度调整，保持词距均匀 |
| 行间距 `lineGap` | 200 | `hhea` 与 `OS/2` 的 typo line gap |
| 圆弧 overshoot | 10–20 | 圆形/弧形略超出 cap/x-height，避免视觉偏小 |

中文与英文混排时，汉字下沿 `-120`、拉丁 descender `-200` 会形成自然的错落；不要把汉字强行抬到拉丁基线上，否则整行会“浮起来”。

### 5.2 中文、英文、标点的差异

- **中文**：字面框居中，左右边距一致；横竖笔画交点干净；口字框、日字框的封闭空间要均匀。全角标点（，。！？：；）按全角字身设计，不要按半角宽度挤在左边。
- **英文**：先定 x-height 与 cap height，再写 ascender/descender；`a/e/o` 的弧线要圆，`i/j` 的点要统一；大写字母宽度不必等宽，但词距要稳定。
- **数字**：建议等宽（tabular），方便公式旁注与表格对齐；`0/O`、`1/l/I` 要有明显区别。
- **标点**：中文句号、逗号居中偏下；英文句号、逗号贴基线；引号、括号的左右形态要成对。
- **数学符号**：`+ − × ÷ = < >` 的笔画粗细与文字一致；`√`、`∑`、`∫` 只做“文字中出现的样式”，不要指望替代 KaTeX 的数学字形。

### 5.3 字重与光学修正

- 全程使用同一支笔、同一力度。扫描阈值会显著改变字重：先固定阈值，再用“永”字在 12/16/24/48 px 下预览，确保小字号不糊、大字号不虚。
- 1000 UPM 下，常规手写的主干建议不少于 30–40 单位；太细会在 12 px 下消失。
- 圆形、弧形、斜钩要有 1%–2% 的 overshoot；横画可以略细于竖画，模拟笔锋。
- 不要为了“可爱”把所有转角都做成圆角；手写体的辨识度来自结构，不是圆角。
- 同一个偏旁在不同字里的写法要一致；例如“氵”“辶”“阝”建立固定模板，减少整篇笔记的跳动感。

### 5.4 轮廓质量

- 所有轮廓必须闭合；不能有开放路径。
- 外轮廓与内轮廓方向相反，孔洞才不会被填充。FontForge 用 `Element > Correct Direction`；批量脚本调用 `glyph.correctDirection()`。
- 用 `Element > Remove Overlap` 清除自交与重叠；扫描字的毛刺、纸纹、网格线必须删除。
- 每个汉字控制在一两百个节点以内；节点太多会让 TTF 变大、渲染变慢，也会放大扫描噪点。
- 曲线用三次/二次贝塞尔拟合，不要把每个像素都变成节点。
- 检查“永”字的八种笔画：侧、勒、努、趯、策、掠、啄、磔。它是结构、重心、笔锋的综合测试字。

---

## 6. 命名、许可证与元数据

### 6.1 `name` 表

| ID | 字段 | 示例 |
| --- | --- | --- |
| 1 | Family | `MyHand 2026` |
| 2 | Subfamily | `Regular` |
| 4 | Full name | `MyHand 2026 Regular` |
| 6 | PostScript name | `MyHand2026-Regular` |
| 5 | Version | `Version 1.000` |
| 16 | Vendor | 可留空，或你的公开标识 |
| 13 | License | `SIL Open Font License 1.1` 或 `Personal use only` |
| 14 | License URL | 可留空；不要写私有地址 |
| 0 | Copyright | 版权声明 |

命名规则：

- Family 不要与系统已有字体重名；重名会导致缓存冲突、预览显示旧字体。
- PostScript name 只用 ASCII 字母、数字、连字符，不超过 63 字符，不含空格。
- 版本号每次重建递增；InkOS 用 Family + Version + SHA-256 识别字体，避免“同名不同体”。
- 如果你是改造 OFL 字体，保留原版权声明；若原字体声明了 Reserved Font Name，发布修改版时必须改名，不能继续用原名字。
- 如果你描摹的是他人的字库或字帖，那不是“个人手写字体”，而是衍生作品；分发前必须获得相应许可。

### 6.2 嵌入与分发

- 个人使用：`fsType = 0`（Installable Embedding）最方便。
- 随 `.inkos` 导出：只有在许可证允许嵌入时，才把 `.ttf` 放入 `attachments/fonts/<sha256>.ttf`；否则只记录字体引用（`aiProvenance.fontFamily` + `fontSha256`，即 Family + SHA-256），由接收方自行安装。
- 不要把商业字库、他人手写字体改名后当作自己的字体分发；InkOS 不提供绕过许可证的能力。

---

## 7. 导出与自检

### 7.1 导出规格

| 项目 | 要求 |
| --- | --- |
| 格式 | TrueType `.ttf`，轮廓在 `glyf` 表 |
| 不接受 | `.otf`（CFF）、`.ttc`（集合）、可变字体 `fvar`、彩色字体 `COLR/CPAL`、位图字体 `EBDT/EBLC`、SVG 字体表 |
| `cmap` | 至少 format 4；建议同时有 format 12，覆盖 BMP 以外字符 |
| 字形名 | `uniXXXX`（四位以上大写十六进制），便于排查缺字 |
| `post` | format 2.0，保留字形名 |
| 字形数 | 不超过 65,535 |
| 文件大小 | 建议不超过 20 MB；T2 中文通常在 5–12 MB，取决于节点数 |
| 轮廓 | 闭合、无自交、方向正确、无背景噪点 |
| 度量 | `hhea`/`OS/2` 的 ascender、descender、lineGap 与设计一致 |

### 7.2 用 `fonttools` 做结构检查

安装 `fonttools` 后运行：

```python
from fontTools.ttLib import TTFont

path = "MyHand2026-Regular.ttf"
font = TTFont(path)
cmap = font.getBestCmap()

print("family:", font["name"].getDebugName(1))
print("subfamily:", font["name"].getDebugName(2))
print("version:", font["name"].getDebugName(5))
print("glyphs:", len(cmap))
print("tables:", sorted(font.keys()))

assert "glyf" in font, "必须是 TrueType 轮廓"
assert "CFF " not in font, "不要导出 CFF/OTF"

sample = "永字八法AaBbCc0123，。！？∑∫√≤≥"
missing = [ch for ch in sample if ord(ch) not in cmap]
print("missing:", missing)
```

### 7.3 视觉自检

1. 在系统字体预览中查看 12/16/24/48/72 px 五档。
2. 打印一行“永字八法 AaBbCc 0123，。！？”与原稿对比，检查字重、基线、字距。
3. 在深色背景、浅色背景各看一次；细笔画是否消失。
4. 用一段真实笔记（中英混排 + 数字 + 标点）做排版测试，不要只看单字。
5. 检查缺字：`missing` 为空，或只缺你明确不打算支持的字。

---

## 8. 导入 InkOS：设置中心 → AI 与公式扩展

### 8.1 导入步骤

1. 把 `.ttf` 放在本地任意位置；不需要放进项目目录。
2. 打开 InkOS，顶栏点「设置」进入「设置中心」。
3. 左侧选择「AI 与公式扩展」。
4. 在「手写字体」区域点「导入本地 `.ttf`」。
5. 选择文件。InkOS 在本地完成校验：
   - 文件魔数与表目录是否合法；
   - 是否为 TrueType `glyf` 轮廓；
   - 是否含 `cmap`、`name`、`head`、`hhea`、`maxp`、`post` 等必需表；
   - Family/Version 是否与已有字体冲突；
   - 文件大小与字形数是否超限；
   - 许可证字段是否可读。
6. 校验通过后进入预览页。预览会显示：
   - Family、Version、字形数、SHA-256 短指纹；
   - 示例文本：`永字八法 AaBbCc 0123，。！？ ∑ ∫ √ ≤ ≥`；
   - 字号、行高、字距三个滑块；
   - 基线网格开关；
   - 缺字高亮开关（缺字会显示为空心方框，而不是静默替换）。
7. 调整到满意后，点「应用」。选择作用范围：
   - 「AI 手写笔记」：`ink_write_handwritten_note` 默认使用该字体；
   - 「Math Notes 文本」：Math Notes 的文字、标题、批注使用该字体；
   - 「两者」：同时绑定；
   - 「仅保存，不启用」：先入库，之后在具体笔记里切换。
8. 应用后，打开一个 `ai-notes` 图层或 Math Notes 文本块，实时预览会立即重排；已有 `aiTextRuns` 的 AI 笔记可以“换字体重排”，没有语义文本的旧笔迹保持原样，不会被破坏。
9. 在「手写字体」列表里可以停用、替换、删除。删除字体不会删除笔记；缺失时逐字回退到内置字体，并在预览中提示缺字。

### 8.2 导入后会发生什么

- 字体被复制到 InkOS 管理的**本地字体库**，不上传到任何服务器；InkOS 记录 Family、Version、SHA-256。
- `.inkos` 文档的 `ai-notes` 图层记录 `fontFamily` 与 `fontSha256`；如果许可证允许且用户选择嵌入，才写入 `attachments/fonts/`。
- 同一 Family 的新版本会提示“替换/并存”。建议并存时改 Subfamily 或 Version，避免缓存串味。
- 预览是**实时**的：改字号/行高/字距只影响预览与后续生成，不改变已写入的笔迹采样点；要改旧笔迹，走“换字体重排”或重新生成。

### 8.3 导入失败时看什么

| 提示 | 常见原因 | 处理 |
| --- | --- | --- |
| 不是有效的 TrueType 字体 | 实际是 `.otf`/CFF、文件损坏、扩展名伪装 | 用 FontForge 另存为 TrueType `.ttf` |
| 缺少 `cmap` | 导出时未生成字符映射 | 在 FontForge 重新生成，确保 Encoding 为 Unicode |
| 字体集合不支持 | `.ttc` 含多个字体 | 拆出单个 `.ttf` |
| 可变字体不支持 | 含 `fvar/gvar` | 导出静态实例（Regular） |
| Family 冲突 | 与已安装字体同名 | 改 Family/PostScript name 后重建 |
| 文件过大 | 节点太多、嵌了位图 | 简化轮廓，移除位图表 |
| 缺字过多 | 字集未覆盖 | 补字或换用 T2/T3 字集 |

---

## 9. Math Notes 的特殊处理

Math Notes 的排版分两层：

1. **公式层**：KaTeX 解析 `$...$`/`$$...$$`，按数学字体度量排分数、根号、上下标、积分、矩阵。这里必须保留 KaTeX 数学字体。
2. **文字层**：标题、说明、单位、旁注使用正文字体。这里可以绑定你的手写 `.ttf`。

因此，导入个人字体后，预期效果是：

- Math Notes 里的“由上式可知”“图 3：注意力分数”等纯文字变成你的手写；
- “令 $d_k=64$”中的文字部分是手写，但 `$d_k=64$` 本身仍由 KaTeX 排版；
- `\frac{QK^\top}{\sqrt{d_k}}` 这类公式主体仍然是工整的数学排版；
- 行高会按公式高度自动扩展，不会因为手写字体而挤压分数。

如果你发现公式变歪，通常不是字体的问题，而是把字体错误地绑定到了 `math` 角色。检查设置中的字体角色：

| 角色 | 应绑定 | 不应绑定 |
| --- | --- | --- |
| `text` | 个人手写 TTF | — |
| `math` | KaTeX 数学字体 | 个人手写 TTF |
| `mono` | 等宽字体 | 手写 TTF |

如果你确实想让公式看起来“手写”，请使用 Math Notes 的手写画布，或用 `ink_write_handwritten_note` 生成公式的墨迹版本；不要替换 `math` 角色。

---

## 10. 常见问题

**Q：导入后预览全是方框？**  
A：`cmap` 没有覆盖这些码位，或字体只有 Latin。用第 7 节的脚本查 `missing`，补字后重建。不要用“自动替换”掩盖缺字；InkOS 会高亮缺字，方便你发现。

**Q：中文和英文大小不一致？**  
A：先定 x-height（500）与 cap height（700），再定汉字字面框（-120 到 880）。汉字看起来“偏大”通常是因为字面框撑得太满；把左右边距加到 40–50，整体会收一点。

**Q：一行字上下跳动？**  
A：基线没有统一。检查每个 SVG 的基线是否都在 `y=0`（字体坐标），以及 `hhea`/`OS/2` 的 ascender/descender 是否一致。扫描模板要同一条基线，不能每页重新对位。

**Q：笔画太粗/太细？**  
A：扫描阈值、笔尖宽度、二值化都会改变字重。固定一套流程，用“永”字在 12/16/24/48 px 对比；不要逐字手动加粗，否则整篇会花。

**Q：FontForge 生成失败？**  
A：常见原因是开放轮廓、自交、缺字形名、`cmap` 未生成、字体名含非法字符。先 `Correct Direction` + `Remove Overlap`，再用 `Element > Validate` 检查。

**Q：字体在 InkOS 里不显示？**  
A：先确认 Family 不与系统字体冲突；删除旧版本缓存；重启 InkOS；检查文件是否为 `glyf` 轮廓。仍不行时，用 `fonttools` 打印 `tables`，确认没有 `CFF `。

**Q：AI 笔记换字体后乱了？**  
A：只有带 `aiTextRuns` 的笔记能可靠重排；旧笔迹没有语义文本，换字体不会自动变形。重新生成那一段，或保留原笔迹。

**Q：可以分享给同学吗？**  
A：可以分享你自己原创的字体；如果字体基于他人字库/字帖，先看许可证。不要分享含他人版权轮廓的“改名版”。

---

## 11. 交付前检查清单

- [ ] `charset.txt` 明确列出目标字集，T0/T1/T2 分层。
- [ ] `cmap` 覆盖检查通过，缺字列表为空或仅含明确不支持的字。
- [ ] 基线统一：中文 `-120…880`，拉丁 `-200…750`，cap 700，x-height 500。
- [ ] 中文全角 advance 1000；英文比例宽度与词距稳定。
- [ ] 所有轮廓闭合、无自交、方向正确、无背景噪点。
- [ ] 圆形/弧形有 1%–2% overshoot；小字号不糊。
- [ ] Family、Subfamily、Full name、PostScript name、Version 唯一且规范。
- [ ] 许可证字段可读；衍生字体保留原版权声明。
- [ ] 导出为 TrueType `.ttf`，非 CFF/可变/彩色/位图。
- [ ] `fonttools` 检查通过：有 `glyf`，无 `CFF `，表齐全。
- [ ] 12/16/24/48/72 px 五档视觉检查通过。
- [ ] InkOS「设置中心 → AI 与公式扩展」导入成功，实时预览正常。
- [ ] AI 手写笔记中英混排 + 数字 + 标点测试通过。
- [ ] Math Notes 文字层生效，公式层未被替换。
- [ ] `.inkos` 导出/重新导入后，字体引用与 AI 文本仍在。
- [ ] 保留 `glyphs/`、`charset.txt`、`build_font.py` 与最终 `.ttf` 的版本备份。

---

## 附录 A：FontForge 批量构建脚本

将 SVG 放在 `glyphs/`，文件名使用 `uniXXXX.svg`（四位以上大写十六进制码位）。脚本只做批量导入、宽度、方向与导出；字形质量仍需人工抽查。

```python
import fontforge
import os
import re

UPM = 1000
ASCENT = 880
DESCENT = 120
CJK_WIDTH = 1000
LATIN_SIDE_BEARING = 40

font = fontforge.font()
font.em = UPM
font.ascent = ASCENT
font.descent = DESCENT
font.fontname = "MyHand2026-Regular"
font.familyname = "MyHand 2026"
font.fullname = "MyHand 2026 Regular"
font.version = "1.000"
font.copyright = "Copyright (c) 2026 MyHand Project Authors"
font.appendSFNTName("English (US)", "License", "SIL Open Font License 1.1")

for filename in sorted(os.listdir("glyphs")):
    match = re.fullmatch(r"uni([0-9A-Fa-f]{4,6})\.svg", filename)
    if not match:
        continue
    codepoint = int(match.group(1), 16)
    glyph = font.createChar(codepoint, f"uni{codepoint:04X}")
    glyph.importOutlines(os.path.join("glyphs", filename))
    glyph.correctDirection()
    if codepoint >= 0x2E80:
        glyph.width = CJK_WIDTH
    else:
        xmin, ymin, xmax, ymax = glyph.boundingBox()
        glyph.width = max(200, int(xmax + LATIN_SIDE_BEARING))

font.generate("MyHand2026-Regular.ttf")
font.close()
```

运行：

```text
fontforge -script build_font.py
```

说明：

- `font.em = 1000` 对应 `unitsPerEm`；`ascent/descent` 对应字体全局度量。
- `glyph.importOutlines()` 的坐标方向取决于 SVG 的 y 轴约定。先导入“永”做对比；若上下颠倒，在 SVG 端统一翻转，或在 FontForge 中对单字执行 `Element > Transform > Flip Vertical`，不要全局乱翻。
- `glyph.correctDirection()` 修正轮廓方向；仍建议对复杂字执行一次 `Remove Overlap`。
- 拉丁宽度按包围盒 + 边距估算；标点、`i/j` 等窄字需要人工微调，不要完全依赖脚本。

---

## 附录 B：最小可用字体规格速查

| 项目 | 建议值 |
| --- | --- |
| 格式 | TrueType `.ttf`，`glyf` 轮廓 |
| `unitsPerEm` | 1000（或 2048） |
| 基线 | 0 |
| CJK 字面框 | -120 … +880 |
| 拉丁 ascender/descender | +750 / -200 |
| cap height / x-height | 700 / 500 |
| CJK advance | 1000 |
| lineGap | 200 |
| `cmap` | format 4 + 12 |
| 字形名 | `uniXXXX` |
| 字形数 | ≤ 65,535 |
| 文件大小 | ≤ 20 MB（建议） |
| 轮廓 | 闭合、无自交、方向正确 |
| 字体角色 | 仅绑定 `text`，不绑定 `math` |
| 许可证 | 可读；衍生作品保留原声明 |
