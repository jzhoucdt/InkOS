# InkOS 开放源文件格式规范（`.inkos` v1）

| 项目 | 值 |
| --- | --- |
| 规范版本 | 1.0 |
| 容器扩展名 | `.inkos` |
| 推荐媒体类型 | `application/vnd.inkos+zip` |
| 兼容媒体类型 | `application/zip` |
| 状态 | v1.0 基线（冻结） |
| 适用范围 | InkOS 开源核心版，以及任何希望读写 `.inkos` 的第三方实现 |

本文档描述 `.inkos` 文档的容器结构、JSON 数据模型、字段约束、示例与兼容性承诺。文中的“必须”“不得”为强制要求，“应当”为推荐实现，“可以”为可选能力。

---

## 1. 设计目标

`.inkos` 不是某个应用的私有缓存，而是一份可以被独立解析、长期保存、跨工具迁移的开放文档。设计目标按优先级排列：

1. **可读**：解压后即可用文本编辑器查看全部结构数据，不需要专有运行时。
2. **可重建**：笔迹保留原始采样点、压感、倾角与笔刷参数，任何兼容渲染器都能重新绘制，而不是只保存一张位图。
3. **可分层**：原始文档、人工墨迹、PDF 批注、AI 生成内容互不覆盖，可分别显隐、锁定、回滚。
4. **可演进**：读取器只读自己认识的字段；未知字段在往返读写中不得丢失。
5. **可离线**：打开、编辑、导出均不依赖网络或厂商服务器。
6. **可审计**：关键附件带 SHA-256；AI 内容带来源与字体引用，便于追溯。

---

## 2. 容器结构

### 2.1 ZIP 约束

`.inkos` 是一个标准 ZIP 归档，遵循 PKWARE APPNOTE 6.3 及之后的通用实现。

| 项目 | 要求 |
| --- | --- |
| 归档格式 | 标准 ZIP；允许 ZIP64 |
| 压缩方法 | `Deflate`（推荐）或 `Store`；不得使用私有压缩算法 |
| 加密 | 不得加密；不得使用密码、DRM、混淆表或专有二进制封装 |
| 文件名 | 使用 UTF-8，设置 ZIP 通用标志位 bit 11；统一使用 `/` 分隔 |
| 路径 | 不得包含绝对路径、盘符、`..`、符号链接、硬链接或设备文件 |
| 条目名 | 不得重复；大小写不敏感地唯一，避免 Windows/macOS 解压冲突 |
| 数据描述符 | 允许 |
| 条目数量 | 建议不超过 65,535；超出时使用 ZIP64 |
| 归档大小 | 建议不超过 2 GB；更大时使用 ZIP64 并提示读取器 |
| 校验 | ZIP CRC32 必须正确；附件完整性另见 SHA-256 |

可选条目 `mimetype` 应当作为第一个条目、以 `Store` 方式保存，内容为 `application/vnd.inkos+zip` 的 ASCII 字节。读取器不得依赖 `mimetype` 是否存在来判断文件类型；`manifest.json` 才是权威入口。

### 2.2 目录布局

```text
document.inkos
├── mimetype                        # 可选；首个条目，Store
├── manifest.json                   # 轻量索引：元数据、来源、阅读状态
├── document.json                   # 结构索引：画布目标、页序、资源入口
├── frames.json                     # Artboard / Frame 边界框预设
├── clusters.json                   # Set-of-Mark 墨迹簇与转写缓存
├── layers/
│   ├── board.json                  # 白板目标
│   ├── p0001.json                  # PDF/DOCX 第 1 页
│   ├── p0002.json                  # PDF/DOCX 第 2 页
│   ├── s0001.json                  # 第 1 页的伴生草稿纸
│   └── sdoc.json                   # 整本共享草稿纸
├── attachments/
│   ├── source.pdf                  # kind = pdf 时的原始文档
│   ├── source.docx                 # kind = docx 时的原始文档
│   ├── images/
│   │   └── <sha256>.png            # 内容寻址的图片
│   ├── clips/
│   │   └── <sha256>.png            # PDF 框选摘录卡片渲染图
│   └── fonts/
│       └── <sha256>.ttf            # 可选：获授权可嵌入的 AI 手写字体
└── thumbnails/
    ├── cover.png                   # 封面缩略图
    └── p0001.png                   # 页缩略图
```

`layers/` 下每个 JSON 对应一个 `CanvasTarget`，而不是对应一个图层。一个目标文件内同时承载 `base`、`main`、`annotation`、`ai-notes` 四个图层，以及挂在该目标上的文本框、图片和摘录卡片。这样做的原因是：一个页面就是渲染、撤销、增量同步和局部加载的原子单元，读一页只需要一次 I/O。

### 2.3 文件职责

| 文件 | 职责 | 权威性 |
| --- | --- | --- |
| `manifest.json` | 文档身份、标题、类型、时间戳、来源文件、阅读状态 | 元数据与阅读状态的唯一权威 |
| `document.json` | 目标清单、页序、目标到图层文件的映射、资源入口、统计 | 目标结构的唯一权威 |
| `layers/*.json` | 单个目标的四层笔迹与目标级对象 | 该目标内容的唯一权威 |
| `frames.json` | 画板/页面边界预设及位置 | Frame 定义的唯一权威 |
| `clusters.json` | 墨迹簇、Set-of-Mark 编号、本地/云端转写缓存 | 聚类与转写的唯一权威 |
| `attachments/*` | 原始 PDF/DOCX、图片、摘录渲染图、可选字体 | 二进制资源 |
| `thumbnails/*` | 封面与页预览 | 派生资源，可重新生成 |

当同一信息在多个文件中出现时，按上表的权威文件为准。冗余字段（例如 `stroke.targetId` 与所在文件的 `targetId`）必须一致；读取器发现不一致时应当以文件级 `targetId` 为准，并把该条记录标记为待修复，而不是静默丢弃。

### 2.4 命名与路径

目标键与图层文件的映射固定如下：

| `targetId` | 图层文件 |
| --- | --- |
| `board:<docId>` | `layers/board.json` |
| `pdf-page:<docId>:<N>` | `layers/p` + 四位以上零填充页码 + `.json`，例如 `layers/p0004.json` |
| `pdf-scratch-page:<docId>:<N>` | `layers/s` + 四位以上零填充页码 + `.json`，例如 `layers/s0004.json` |
| `pdf-scratch-doc:<docId>` | `layers/sdoc.json` |

页码从 1 开始。页码超过 9999 时继续增加位数，例如 `p10000.json`。`docId` 只出现在 JSON 的 `targetId` 内，不进入 ZIP 路径，避免冒号等字符在不同文件系统上引发问题。

附件采用内容寻址：`attachments/images/<sha256>.<ext>`、`attachments/clips/<sha256>.png`、`attachments/fonts/<sha256>.ttf`。同一二进制只存一份；对象中的 `asset` 指向该路径，`sha256` 用于校验。原始文档为固定入口 `attachments/source.pdf` 或 `attachments/source.docx`，其哈希记录在 `manifest.sourceFile.sha256`。

缩略图文件名只使用小写 ASCII、数字、`-`、`_`；不得把用户标题直接拼进路径。

---

## 3. 通用约定

### 3.1 坐标、单位、时间、颜色、角度

| 概念 | 约定 |
| --- | --- |
| 目标坐标 | 每个 `CanvasTarget` 独立的二维坐标系；原点在目标左上角，x 向右，y 向下 |
| 单位 | 1 单位 = 96 dpi 下的 1 CSS px，且为 `zoom = 1` 时的未缩放坐标 |
| PDF 页坐标 | 以页面 `/Rotate` 应用后的显示方向为准；原点为页面媒体框左上角 |
| 白板坐标 | 世界坐标，可为负数；视口由 `camera` 映射到屏幕 |
| `bbox` | 轴对齐包围盒，`minX <= maxX`、`minY <= maxY`；允许零宽或零高（单点/直线） |
| 时间戳 | `createdAt`、`updatedAt` 等使用 ISO 8601 字符串，推荐 UTC，例如 `2026-12-06T09:15:00Z` |
| 采样时间 | `StrokePoint.timestamp` 使用 Unix 纪元毫秒整数，单调递增；不得使用本地时区字符串 |
| 颜色 | sRGB；`#RRGGBB` 或 `#RRGGBBAA`；透明度也可由 `opacity` 表达，两者相乘 |
| 角度 | 弧度；屏幕坐标系 y 向下，正方向为顺时针 |
| 数值 | 必须是有限数；不得出现 `NaN`、`Infinity`、`-Infinity` |

### 3.2 ID 与版本

- `docId` 在文档创建时生成，之后永不改变。推荐 UUIDv7 或 ULID；不得复用已删除文档的 ID。
- `stroke.id`、`note.id`、`image.id`、`clip.id`、`cluster.id` 在同一文档内全局唯一。
- `targetId` 的格式由公共 Schema 约束；`docId` 部分必须与 `manifest.docId` 完全一致。
- 每个 JSON 文件都带 `schemaVersion`。`schemaVersion` 采用 `MAJOR.MINOR`：`1.0` 为本文档定义的基线。
- `MAJOR` 变化表示不兼容变更；`MINOR` 增加表示只增字段、只增可选能力、不改变既有语义。

### 3.3 JSON 编码

- 文件必须是 UTF-8，无 BOM。
- 必须符合 RFC 8259；不得有重复键；不得使用注释、尾逗号或裸标识符。
- 建议 2 空格缩进，便于人工审阅与 diff。
- 对象可以携带未在本规范中定义的字段；读取器必须忽略未知字段，写入器在往返保存时必须原样保留未知字段（见 10.3）。
- 字符串中的换行使用 `\n`；不得写入平台相关的 `\r\n` 作为语义换行。

### 3.4 公共类型 Schema

以下 `common.schema.json` 被本规范其余 Schema 通过 URN 引用。实现可以把它的 `$defs` 内联到各自的校验器中；使用标准 JSON Schema 校验器时，应当先以 `$id`（`urn:inkos:schema:1.0:common`）注册该 Schema，再校验其他文件。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:inkos:schema:1.0:common",
  "$defs": {
    "sha256": {
      "type": "string",
      "pattern": "^[0-9a-f]{64}$"
    },
    "timestamp": {
      "type": "string",
      "format": "date-time"
    },
    "id": {
      "type": "string",
      "pattern": "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"
    },
    "docId": {
      "type": "string",
      "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"
    },
    "targetId": {
      "type": "string",
      "pattern": "^(board:[^:]+|pdf-page:[^:]+:[1-9][0-9]*|pdf-scratch-page:[^:]+:[1-9][0-9]*|pdf-scratch-doc:[^:]+)$"
    },
    "xy": {
      "type": "object",
      "required": ["x", "y"],
      "properties": {
        "x": { "type": "number" },
        "y": { "type": "number" }
      },
      "additionalProperties": true
    },
    "point": {
      "type": "object",
      "required": ["x", "y", "pressure", "tiltX", "tiltY", "timestamp"],
      "properties": {
        "x": { "type": "number" },
        "y": { "type": "number" },
        "pressure": { "type": "number", "minimum": 0, "maximum": 1 },
        "tiltX": { "type": "number", "minimum": -90, "maximum": 90 },
        "tiltY": { "type": "number", "minimum": -90, "maximum": 90 },
        "timestamp": { "type": "integer", "minimum": 0 }
      },
      "additionalProperties": true
    },
    "bbox": {
      "type": "object",
      "required": ["minX", "minY", "maxX", "maxY"],
      "properties": {
        "minX": { "type": "number" },
        "minY": { "type": "number" },
        "maxX": { "type": "number" },
        "maxY": { "type": "number" }
      },
      "additionalProperties": true
    },
    "brush": {
      "type": "object",
      "required": ["kind", "color", "size", "opacity", "smoothing"],
      "properties": {
        "id": { "type": "string", "minLength": 1, "maxLength": 128 },
        "name": { "type": "string", "maxLength": 128 },
        "kind": {
          "enum": ["gel", "fountain", "pencil", "highlighter", "engineering", "eraser"]
        },
        "color": {
          "type": "string",
          "pattern": "^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$"
        },
        "size": { "type": "number", "exclusiveMinimum": 0 },
        "opacity": { "type": "number", "minimum": 0, "maximum": 1 },
        "smoothing": { "type": "number", "minimum": 0, "maximum": 1 },
        "engineeringSubMode": { "enum": ["dashed", "dotted", "arrow"] },
        "eraserMode": { "enum": ["stroke", "partial"] }
      },
      "additionalProperties": true
    },
    "snappedShape": {
      "type": "object",
      "required": ["kind", "points"],
      "properties": {
        "kind": {
          "enum": ["line", "arrow", "circle", "ellipse", "rectangle", "square", "triangle"]
        },
        "points": {
          "type": "array",
          "minItems": 2,
          "items": { "$ref": "#/$defs/xy" }
        },
        "center": { "$ref": "#/$defs/xy" },
        "rx": { "type": "number", "exclusiveMinimum": 0 },
        "ry": { "type": "number", "exclusiveMinimum": 0 },
        "angle": { "type": "number" }
      },
      "additionalProperties": true
    },
    "paper": {
      "type": "object",
      "required": ["pattern", "tone", "spacing", "opacity"],
      "properties": {
        "pattern": { "enum": ["blank", "dot", "grid", "ruled", "isometric"] },
        "tone": { "enum": ["white", "sepia", "soft-gray", "dark"] },
        "spacing": { "type": "number", "exclusiveMinimum": 0 },
        "opacity": { "type": "number", "minimum": 0, "maximum": 1 }
      },
      "additionalProperties": true
    },
    "assetPath": {
      "type": "string",
      "pattern": "^(attachments|thumbnails)/(?!.*\\.\\.)[A-Za-z0-9._/-]+$"
    },
    "layerId": { "enum": ["base", "main", "annotation", "ai-notes"] },
    "frameId": { "type": "string", "pattern": "^frame-[A-Za-z0-9._-]+$" }
  }
}
```

---

## 4. `manifest.json`

### 4.1 字段定义

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | string | 是 | `1.0`；匹配 `^1\.[0-9]+$`，允许 1.x 小版本演进 |
| `docId` | string | 是 | 文档稳定 ID；与所有 `targetId` 中的 docId 一致 |
| `title` | string | 是 | 用户可见标题；不含路径或控制字符 |
| `kind` | enum | 是 | `board`（无限白板）、`pdf`（PDF 精读）、`docx`（Word 文稿批注） |
| `createdAt` | string | 是 | ISO 8601；创建时间 |
| `updatedAt` | string | 是 | ISO 8601；最后一次内容或阅读状态变更时间 |
| `sourceFile` | object | 条件 | `kind` 为 `pdf`/`docx` 时必需；`board` 时不得出现 |
| `readingState` | object | 是 | 上次打开时的阅读位置、视口与草稿纸状态 |
| `generator` | object | 否 | 写入器名称与版本；不得包含用户身份信息 |

`sourceFile` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `sha256` | string | 是 | 原始文件字节的 SHA-256，64 位小写十六进制 |
| `filename` | string | 是 | 原始文件名（仅 basename），不带路径 |
| `mimeType` | enum | 是 | `application/pdf` 或 DOCX 的官方 MIME |
| `pageCount` | integer | 是 | 页数，`>= 1`；DOCX 为导入排版后的页数 |

`readingState` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `page` | integer | 是 | 当前页，从 1 开始；白板固定为 1 |
| `scrollY` | number | 是 | 页面向下滚动偏移，目标坐标单位；白板为 0 |
| `zoom` | number | 是 | 当前缩放，`1.0` 为 100% |
| `camera` | object | 是 | 视口相机；白板使用，PDF 可镜像当前缩放 |
| `scratchpadOpen` | boolean | 是 | 伴生草稿纸是否展开 |
| `scratchpadSplitRatio` | number | 是 | 伴生草稿纸占工作区的比例：宽屏为宽度、窄屏为高度；闭区间 `[0.23, 0.68]`，默认 `0.37` |

`camera` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `x` | number | 是 | 世界原点在屏幕上的 x 偏移（CSS px） |
| `y` | number | 是 | 世界原点在屏幕上的 y 偏移（CSS px） |
| `zoom` | number | 是 | 缩放比例，`> 0` |

`generator` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `name` | string | 是 | 写入器名称，例如 `InkOS` |
| `version` | string | 是 | 写入器版本，例如 `0.1.0` |
| `platform` | enum | 否 | `windows`、`macos`、`linux`、`web` |

### 4.2 JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:inkos:schema:1.0:manifest",
  "type": "object",
  "required": [
    "schemaVersion",
    "docId",
    "title",
    "kind",
    "createdAt",
    "updatedAt",
    "readingState"
  ],
  "properties": {
    "schemaVersion": { "type": "string", "pattern": "^1\\.[0-9]+$" },
    "docId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/docId" },
    "title": { "type": "string", "minLength": 1, "maxLength": 512 },
    "kind": { "enum": ["board", "pdf", "docx"] },
    "createdAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" },
    "updatedAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" },
    "sourceFile": { "$ref": "#/$defs/sourceFile" },
    "readingState": { "$ref": "#/$defs/readingState" },
    "generator": { "$ref": "#/$defs/generator" }
  },
  "allOf": [
    {
      "if": {
        "properties": { "kind": { "enum": ["pdf", "docx"] } },
        "required": ["kind"]
      },
      "then": { "required": ["sourceFile"] }
    },
    {
      "if": {
        "properties": { "kind": { "const": "board" } },
        "required": ["kind"]
      },
      "then": { "not": { "required": ["sourceFile"] } }
    }
  ],
  "additionalProperties": true,
  "$defs": {
    "sourceFile": {
      "type": "object",
      "required": ["sha256", "filename", "mimeType", "pageCount"],
      "properties": {
        "sha256": { "$ref": "urn:inkos:schema:1.0:common#/$defs/sha256" },
        "filename": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255,
          "pattern": "^[^/\\\\]+$"
        },
        "mimeType": {
          "enum": [
            "application/pdf",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          ]
        },
        "pageCount": { "type": "integer", "minimum": 1 }
      },
      "additionalProperties": true
    },
    "readingState": {
      "type": "object",
      "required": [
        "page",
        "scrollY",
        "zoom",
        "camera",
        "scratchpadOpen",
        "scratchpadSplitRatio"
      ],
      "properties": {
        "page": { "type": "integer", "minimum": 1 },
        "scrollY": { "type": "number", "minimum": 0 },
        "zoom": { "type": "number", "exclusiveMinimum": 0 },
        "camera": { "$ref": "#/$defs/camera" },
        "scratchpadOpen": { "type": "boolean" },
        "scratchpadSplitRatio": {
          "type": "number",
          "minimum": 0.23,
          "maximum": 0.68
        }
      },
      "additionalProperties": true
    },
    "camera": {
      "type": "object",
      "required": ["x", "y", "zoom"],
      "properties": {
        "x": { "type": "number" },
        "y": { "type": "number" },
        "zoom": { "type": "number", "exclusiveMinimum": 0 }
      },
      "additionalProperties": true
    },
    "generator": {
      "type": "object",
      "required": ["name", "version"],
      "properties": {
        "name": { "type": "string", "minLength": 1, "maxLength": 128 },
        "version": { "type": "string", "minLength": 1, "maxLength": 64 },
        "platform": { "enum": ["windows", "macos", "linux", "web"] }
      },
      "additionalProperties": true
    }
  }
}
```

### 4.3 示例

```json
{
  "schemaVersion": "1.0",
  "docId": "0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70",
  "title": "Attention Is All You Need · 精读批注",
  "kind": "pdf",
  "createdAt": "2026-12-01T08:30:00Z",
  "updatedAt": "2026-12-06T09:15:00Z",
  "sourceFile": {
    "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "filename": "attention-is-all-you-need.pdf",
    "mimeType": "application/pdf",
    "pageCount": 15
  },
  "readingState": {
    "page": 4,
    "scrollY": 812.5,
    "zoom": 1.25,
    "camera": { "x": 0, "y": 0, "zoom": 1.25 },
    "scratchpadOpen": true,
    "scratchpadSplitRatio": 0.37
  },
  "generator": {
    "name": "InkOS",
    "version": "0.1.0",
    "platform": "windows"
  }
}
```

> 示例中的 SHA-256 是空字符串的哈希，仅用于展示格式，不代表真实文件。

---

## 5. `document.json`

### 5.1 字段定义

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | string | 是 | `1.0` |
| `docId` | string | 是 | 与 `manifest.docId` 一致 |
| `targets` | array | 是 | 至少 1 个画布目标；按页序/创建顺序排列 |
| `activeTargetId` | string | 是 | 上次聚焦的目标，必须是 `targets[].id` 之一 |
| `assets` | object | 否 | 原始文档与缩略图入口 |
| `stats` | object | 否 | 冗余统计，便于列表页快速显示；不得作为权威计数 |

`targets[]` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 完整 `CanvasTargetId` |
| `type` | enum | 是 | `board`、`pdf-page`、`pdf-scratch-page`、`pdf-scratch-doc` |
| `page` | integer | 条件 | `pdf-page`/`pdf-scratch-page` 必需，`>= 1` |
| `layerFile` | string | 是 | 指向 `layers/*.json`，命名遵循 2.4 |
| `frameId` | string | 否 | 指向 `frames.json`；无边界框时省略 |
| `label` | string | 否 | UI 显示名，例如 `P.4`、`整本草稿纸` |
| `paper` | object | 否 | 该目标的纸张参数；白板/草稿纸常用 |

`assets` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `source` | string | 否 | `attachments/source.pdf` 或 `attachments/source.docx` |
| `cover` | string | 否 | `thumbnails/cover.png` |

`stats` 子字段：`strokeCount`、`noteCount`、`imageCount`、`clipCount`、`clusterCount`，均为非负整数。

### 5.2 JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:inkos:schema:1.0:document",
  "type": "object",
  "required": ["schemaVersion", "docId", "targets", "activeTargetId"],
  "properties": {
    "schemaVersion": { "type": "string", "pattern": "^1\\.[0-9]+$" },
    "docId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/docId" },
    "targets": {
      "type": "array",
      "minItems": 1,
      "items": { "$ref": "#/$defs/target" }
    },
    "activeTargetId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/targetId" },
    "assets": { "$ref": "#/$defs/assets" },
    "stats": { "$ref": "#/$defs/stats" }
  },
  "additionalProperties": true,
  "$defs": {
    "target": {
      "type": "object",
      "required": ["id", "type", "layerFile"],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/targetId" },
        "type": {
          "enum": ["board", "pdf-page", "pdf-scratch-page", "pdf-scratch-doc"]
        },
        "page": { "type": "integer", "minimum": 1 },
        "layerFile": {
          "type": "string",
          "pattern": "^layers/(board|p[0-9]{4,}|s[0-9]{4,}|sdoc)\\.json$"
        },
        "frameId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/frameId" },
        "label": { "type": "string", "maxLength": 128 },
        "paper": { "$ref": "urn:inkos:schema:1.0:common#/$defs/paper" }
      },
      "allOf": [
        {
          "if": {
            "properties": { "type": { "const": "board" } },
            "required": ["type"]
          },
          "then": {
            "properties": { "id": { "pattern": "^board:" } }
          }
        },
        {
          "if": {
            "properties": { "type": { "const": "pdf-page" } },
            "required": ["type"]
          },
          "then": {
            "properties": { "id": { "pattern": "^pdf-page:" } },
            "required": ["page"]
          }
        },
        {
          "if": {
            "properties": { "type": { "const": "pdf-scratch-page" } },
            "required": ["type"]
          },
          "then": {
            "properties": { "id": { "pattern": "^pdf-scratch-page:" } },
            "required": ["page"]
          }
        },
        {
          "if": {
            "properties": { "type": { "const": "pdf-scratch-doc" } },
            "required": ["type"]
          },
          "then": {
            "properties": { "id": { "pattern": "^pdf-scratch-doc:" } }
          }
        }
      ],
      "additionalProperties": true
    },
    "assets": {
      "type": "object",
      "properties": {
        "source": { "$ref": "urn:inkos:schema:1.0:common#/$defs/assetPath" },
        "cover": { "$ref": "urn:inkos:schema:1.0:common#/$defs/assetPath" }
      },
      "additionalProperties": true
    },
    "stats": {
      "type": "object",
      "properties": {
        "strokeCount": { "type": "integer", "minimum": 0 },
        "noteCount": { "type": "integer", "minimum": 0 },
        "imageCount": { "type": "integer", "minimum": 0 },
        "clipCount": { "type": "integer", "minimum": 0 },
        "clusterCount": { "type": "integer", "minimum": 0 }
      },
      "additionalProperties": true
    }
  }
}
```

### 5.3 示例

```json
{
  "schemaVersion": "1.0",
  "docId": "0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70",
  "targets": [
    {
      "id": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
      "type": "pdf-page",
      "page": 4,
      "layerFile": "layers/p0004.json",
      "frameId": "frame-a4",
      "label": "P.4"
    },
    {
      "id": "pdf-scratch-doc:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70",
      "type": "pdf-scratch-doc",
      "layerFile": "layers/sdoc.json",
      "label": "整本草稿纸",
      "paper": {
        "pattern": "ruled",
        "tone": "white",
        "spacing": 28,
        "opacity": 0.35
      }
    }
  ],
  "activeTargetId": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
  "assets": {
    "source": "attachments/source.pdf",
    "cover": "thumbnails/cover.png"
  },
  "stats": {
    "strokeCount": 2,
    "noteCount": 1,
    "imageCount": 1,
    "clipCount": 1,
    "clusterCount": 1
  }
}
```

> 示例为节省篇幅只列出第 4 页与整本草稿纸；实际 PDF 文档必须为每一页列出对应目标。

---

## 6. `layers/*.json`

### 6.1 图层语义

| 图层 ID | 名称 | 默认可见 | 默认锁定 | 内容 |
| --- | --- | --- | --- | --- |
| `base` | Base | 是 | 是 | 原始底图的占位层。PDF/DOCX 的页面栅格、白板的纸张纹理由渲染器根据 `source`/`paper` 生成，本层不存放用户笔迹 |
| `main` | Main | 是 | 否 | 白板与草稿纸上的主墨迹 |
| `annotation` | Annotation | 是 | 否 | PDF/DOCX 页面上的批注墨迹、圈画、页边推导，以及与该页关联的摘录卡片 |
| `ai-notes` | AI Notes | 是 | 是 | AI 生成的独立手写图层；可单独显隐、回滚、删除，不污染人工墨迹 |

图层顺序固定为 `base → main → annotation → ai-notes`。渲染器不得因为未知图层而崩溃；未知图层应当被忽略，并在保存时保留。

### 6.2 图层文件结构

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | string | 是 | `1.0` |
| `targetId` | string | 是 | 本文件对应的画布目标 |
| `layers` | object | 是 | 必须包含 `base`、`main`、`annotation`、`ai-notes` 四个键 |
| `notes` | array | 是 | 该目标上的 Markdown + KaTeX 文本框 |
| `images` | array | 是 | 该目标上的图片对象 |
| `clips` | array | 是 | 该目标上的 PDF 框选摘录卡片 |

每个图层对象：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `meta.id` | enum | 是 | 与键名一致 |
| `meta.name` | string | 是 | 图层显示名；未知语言可回退到 ID |
| `meta.visible` | boolean | 是 | 当前可见性 |
| `meta.locked` | boolean | 是 | 当前锁定状态 |
| `meta.isAiLayer` | boolean | 否 | `ai-notes` 必须为 `true` |
| `strokes` | array | 是 | 该层笔迹；空层为空数组 |
| `ai` | object | 否 | AI 生成来源；仅 `ai-notes` 使用 |
| `aiTextRuns` | array | 否 | AI 手写对应的语义文本块；用于换字体重排与搜索 |

### 6.3 笔迹对象

`stroke` 字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 文档内唯一 |
| `targetId` | string | 是 | 必须等于所在文件的 `targetId` |
| `layerId` | enum | 是 | 必须等于所在图层的键名 |
| `brush` | object | 是 | 绘制时的笔刷快照；见 6.3.2 |
| `pressureGamma` | number | 否 | 该笔迹使用的压感曲线 gamma；默认 1.0 |
| `points` | array | 是 | 原始采样点，至少 1 个；不得只存渲染后的轮廓 |
| `snappedShape` | object | 否 | Hold-to-Snap 规整后的几何；原始 `points` 仍必须保留 |
| `bbox` | object | 是 | 轴对齐包围盒，必须覆盖全部 `points` 与 `snappedShape` |
| `cluster_id` | string/null | 是 | 墨迹簇 ID；未聚类为 `null` |
| `dirty` | boolean | 是 | 是否需要重新识别/同步；`true` 表示待处理 |
| `createdAt` | string | 是 | ISO 8601 |
| `updatedAt` | string | 是 | ISO 8601 |

`StrokePoint` 字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `x` | number | 是 | 目标坐标 |
| `y` | number | 是 | 目标坐标 |
| `pressure` | number | 是 | 归一化压感 `[0, 1]`；无压感设备写 `0.5` |
| `tiltX` | number | 是 | x 方向倾角，度，`[-90, 90]`；无倾角写 `0` |
| `tiltY` | number | 是 | y 方向倾角，度，`[-90, 90]`；无倾角写 `0` |
| `timestamp` | integer | 是 | Unix 纪元毫秒，单调递增 |

`brush` 字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 否 | 预设 ID；同 ID 不保证跨文档语义一致 |
| `name` | string | 否 | 预设显示名 |
| `kind` | enum | 是 | `gel`、`fountain`、`pencil`、`highlighter`、`engineering`、`eraser` |
| `color` | string | 是 | `#RRGGBB` 或 `#RRGGBBAA` |
| `size` | number | 是 | 目标坐标单位，`> 0` |
| `opacity` | number | 是 | `[0, 1]` |
| `smoothing` | number | 是 | `[0, 1]`；防抖平滑强度 |
| `engineeringSubMode` | enum | 否 | `dashed`、`dotted`、`arrow`；仅 `engineering` 有意义 |
| `eraserMode` | enum | 否 | `stroke`（整笔擦除）、`partial`（局部切分）；仅 `eraser` 有意义 |

**非破坏性约束**：`brush` 是绘制时的快照，不是指向全局预设的引用。用户之后修改笔刷预设，不得改变既有笔迹的外观。擦除操作必须产生新的笔迹切片或删除记录，不得篡改原始采样点后再声称“无损”。

`snappedShape` 字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `kind` | enum | 是 | `line`、`arrow`、`circle`、`ellipse`、`rectangle`、`square`、`triangle` |
| `points` | array | 是 | 几何顶点/轮廓点，至少 2 个 |
| `center` | object | 否 | 圆心/椭圆中心 |
| `rx` | number | 否 | 椭圆 x 半径，`> 0` |
| `ry` | number | 否 | 椭圆 y 半径，`> 0` |
| `angle` | number | 否 | 椭圆旋转弧度 |

`bbox` 字段：`minX`、`minY`、`maxX`、`maxY`，均为 number。单点笔迹允许四值相等。

### 6.4 文本框 `notes`

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 文档内唯一 |
| `targetId` | string | 是 | 所属目标 |
| `layerId` | enum | 否 | 渲染归属；PDF 页默认 `annotation`，其余默认 `main` |
| `x`、`y` | number | 是 | 左上角目标坐标 |
| `width`、`height` | number | 是 | `> 0`；缩放前的布局尺寸 |
| `content` | string | 是 | Markdown 源文本；可内嵌 KaTeX |
| `format` | string | 否 | 固定为 `markdown+katex`；省略时按此解释 |
| `collapsed` | boolean | 是 | 是否折叠为标题条 |
| `rotation` | number | 否 | 旋转弧度，默认 0 |
| `skew` | number | 否 | 水平切变弧度，默认 0 |
| `createdAt`、`updatedAt` | string | 是 | ISO 8601 |

`content` 的 Markdown 子集至少支持：标题、段落、列表、引用、代码块、链接、粗斜体；公式使用 `$...$` 与 `$$...$$`，由 KaTeX 渲染。不得把渲染后的 HTML 作为权威内容保存；源文本才是权威。

### 6.5 图片 `images`

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 文档内唯一 |
| `targetId` | string | 是 | 所属目标 |
| `layerId` | enum | 否 | 渲染归属 |
| `asset` | string | 是 | `attachments/images/<sha256>.<ext>` |
| `sha256` | string | 否 | 资源哈希；建议填写并与文件校验 |
| `mimeType` | enum | 否 | `image/png`、`image/jpeg`、`image/webp` |
| `originalName` | string | 否 | 剪贴板/拖入时的原始文件名，仅用于显示 |
| `x`、`y` | number | 是 | 左上角目标坐标 |
| `width`、`height` | number | 是 | 显示尺寸，`> 0` |
| `rotation` | number | 否 | 旋转弧度 |
| `skew` | number | 否 | 水平切变弧度 |
| `crop` | object | 否 | 归一化裁剪框；见下 |
| `createdAt` | string | 是 | ISO 8601 |

`crop` 使用图片自身比例坐标：`x`、`y`、`width`、`height` 均在 `[0, 1]`，且 `width`、`height` 大于 0；`x + width <= 1`、`y + height <= 1`。旋转与裁剪同时存在时，先裁剪、再放置、最后旋转。

原始图片不得以 base64 内联进 JSON 作为唯一副本；必须落入 `attachments/images/`。读取器可以为兼容旧数据接受 `imageDataUrl`，但写入器应当迁移为 `asset`。

### 6.6 摘录卡片 `clips`

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 文档内唯一 |
| `targetId` | string | 是 | 卡片所在目标（通常是草稿纸或 PDF 页边） |
| `layerId` | enum | 否 | 渲染归属；PDF 页默认 `annotation` |
| `anchor` | object | 是 | 原页锚点；见下 |
| `asset` | string | 是 | 卡片渲染图，`attachments/clips/<sha256>.png` |
| `excerpt` | string | 否 | 框选区域的可搜索文本；没有文本层时省略 |
| `x`、`y` | number | 是 | 卡片左上角目标坐标 |
| `width`、`height` | number | 是 | 卡片显示尺寸，`> 0` |
| `rotation`、`skew` | number | 否 | 弧度 |
| `createdAt` | string | 是 | ISO 8601 |

`anchor` 字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `docId` | string | 是 | 来源文档 ID |
| `page` | integer | 是 | 来源页，从 1 开始 |
| `rect` | object | 是 | 框选矩形，页面坐标 `bbox` |
| `text` | string | 否 | 锚点处的原文片段，便于反向定位 |

`anchor` 是双向跳转的权威：点击卡片应能回到 `docId + page + rect`；点击原文高亮应能定位到引用它的卡片。卡片图只是视觉快照，不得替代锚点。

> 兼容映射：若实现沿用扁平字段，`sourceDocId`、`sourcePage`、`sourceRect` 分别等价于 `anchor.docId`、`anchor.page`、`anchor.rect`；写入器应当统一迁移到 `anchor`，读取器可以在过渡期接受两种形式。

### 6.7 JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:inkos:schema:1.0:layer",
  "type": "object",
  "required": ["schemaVersion", "targetId", "layers", "notes", "images", "clips"],
  "properties": {
    "schemaVersion": { "type": "string", "pattern": "^1\\.[0-9]+$" },
    "targetId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/targetId" },
    "layers": {
      "type": "object",
      "required": ["base", "main", "annotation", "ai-notes"],
      "properties": {
        "base": {
          "allOf": [
            { "$ref": "#/$defs/layer" },
            { "properties": { "meta": { "properties": { "id": { "const": "base" } } } } }
          ]
        },
        "main": {
          "allOf": [
            { "$ref": "#/$defs/layer" },
            { "properties": { "meta": { "properties": { "id": { "const": "main" } } } } }
          ]
        },
        "annotation": {
          "allOf": [
            { "$ref": "#/$defs/layer" },
            { "properties": { "meta": { "properties": { "id": { "const": "annotation" } } } } }
          ]
        },
        "ai-notes": {
          "allOf": [
            { "$ref": "#/$defs/layer" },
            {
              "properties": {
                "meta": {
                  "properties": {
                    "id": { "const": "ai-notes" },
                    "isAiLayer": { "const": true }
                  },
                  "required": ["isAiLayer"]
                }
              }
            }
          ]
        }
      },
      "additionalProperties": true
    },
    "notes": {
      "type": "array",
      "items": { "$ref": "#/$defs/note" }
    },
    "images": {
      "type": "array",
      "items": { "$ref": "#/$defs/image" }
    },
    "clips": {
      "type": "array",
      "items": { "$ref": "#/$defs/clip" }
    }
  },
  "additionalProperties": true,
  "$defs": {
    "layerMeta": {
      "type": "object",
      "required": ["id", "name", "visible", "locked"],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/layerId" },
        "name": { "type": "string", "minLength": 1, "maxLength": 128 },
        "visible": { "type": "boolean" },
        "locked": { "type": "boolean" },
        "isAiLayer": { "type": "boolean" }
      },
      "additionalProperties": true
    },
    "layer": {
      "type": "object",
      "required": ["meta", "strokes"],
      "properties": {
        "meta": { "$ref": "#/$defs/layerMeta" },
        "strokes": {
          "type": "array",
          "items": { "$ref": "#/$defs/stroke" }
        },
        "ai": { "$ref": "#/$defs/aiProvenance" },
        "aiTextRuns": {
          "type": "array",
          "items": { "$ref": "#/$defs/aiTextRun" }
        }
      },
      "additionalProperties": true
    },
    "aiProvenance": {
      "type": "object",
      "required": ["tool", "generatedAt"],
      "properties": {
        "tool": { "type": "string", "minLength": 1, "maxLength": 128 },
        "fontFamily": { "type": "string", "maxLength": 128 },
        "fontSha256": { "$ref": "urn:inkos:schema:1.0:common#/$defs/sha256" },
        "model": { "type": "string", "maxLength": 128 },
        "promptDigest": { "$ref": "urn:inkos:schema:1.0:common#/$defs/sha256" },
        "generatedAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" }
      },
      "additionalProperties": true
    },
    "aiTextRun": {
      "type": "object",
      "required": ["id", "text", "font", "strokeIds", "bbox", "createdAt"],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" },
        "tool": { "type": "string", "maxLength": 128 },
        "text": { "type": "string" },
        "font": {
          "type": "object",
          "required": ["family"],
          "properties": {
            "family": { "type": "string", "minLength": 1, "maxLength": 128 },
            "sha256": { "$ref": "urn:inkos:schema:1.0:common#/$defs/sha256" }
          },
          "additionalProperties": true
        },
        "strokeIds": {
          "type": "array",
          "items": { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" }
        },
        "bbox": { "$ref": "urn:inkos:schema:1.0:common#/$defs/bbox" },
        "createdAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" }
      },
      "additionalProperties": true
    },
    "stroke": {
      "type": "object",
      "required": [
        "id",
        "targetId",
        "layerId",
        "brush",
        "points",
        "bbox",
        "cluster_id",
        "dirty",
        "createdAt",
        "updatedAt"
      ],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" },
        "targetId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/targetId" },
        "layerId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/layerId" },
        "brush": { "$ref": "urn:inkos:schema:1.0:common#/$defs/brush" },
        "pressureGamma": { "type": "number", "exclusiveMinimum": 0 },
        "points": {
          "type": "array",
          "minItems": 1,
          "items": { "$ref": "urn:inkos:schema:1.0:common#/$defs/point" }
        },
        "snappedShape": { "$ref": "urn:inkos:schema:1.0:common#/$defs/snappedShape" },
        "bbox": { "$ref": "urn:inkos:schema:1.0:common#/$defs/bbox" },
        "cluster_id": {
          "anyOf": [
            { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" },
            { "type": "null" }
          ]
        },
        "dirty": { "type": "boolean" },
        "createdAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" },
        "updatedAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" }
      },
      "additionalProperties": true
    },
    "note": {
      "type": "object",
      "required": [
        "id",
        "targetId",
        "x",
        "y",
        "width",
        "height",
        "content",
        "collapsed",
        "createdAt",
        "updatedAt"
      ],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" },
        "targetId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/targetId" },
        "layerId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/layerId" },
        "x": { "type": "number" },
        "y": { "type": "number" },
        "width": { "type": "number", "exclusiveMinimum": 0 },
        "height": { "type": "number", "exclusiveMinimum": 0 },
        "content": { "type": "string" },
        "format": { "const": "markdown+katex" },
        "collapsed": { "type": "boolean" },
        "rotation": { "type": "number" },
        "skew": { "type": "number" },
        "createdAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" },
        "updatedAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" }
      },
      "additionalProperties": true
    },
    "crop": {
      "type": "object",
      "required": ["x", "y", "width", "height"],
      "properties": {
        "x": { "type": "number", "minimum": 0, "maximum": 1 },
        "y": { "type": "number", "minimum": 0, "maximum": 1 },
        "width": { "type": "number", "exclusiveMinimum": 0, "maximum": 1 },
        "height": { "type": "number", "exclusiveMinimum": 0, "maximum": 1 }
      },
      "additionalProperties": true
    },
    "image": {
      "type": "object",
      "required": ["id", "targetId", "asset", "x", "y", "width", "height", "createdAt"],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" },
        "targetId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/targetId" },
        "layerId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/layerId" },
        "asset": { "$ref": "urn:inkos:schema:1.0:common#/$defs/assetPath" },
        "sha256": { "$ref": "urn:inkos:schema:1.0:common#/$defs/sha256" },
        "mimeType": { "enum": ["image/png", "image/jpeg", "image/webp"] },
        "originalName": { "type": "string", "maxLength": 255 },
        "x": { "type": "number" },
        "y": { "type": "number" },
        "width": { "type": "number", "exclusiveMinimum": 0 },
        "height": { "type": "number", "exclusiveMinimum": 0 },
        "rotation": { "type": "number" },
        "skew": { "type": "number" },
        "crop": { "$ref": "#/$defs/crop" },
        "createdAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" }
      },
      "additionalProperties": true
    },
    "anchor": {
      "type": "object",
      "required": ["docId", "page", "rect"],
      "properties": {
        "docId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/docId" },
        "page": { "type": "integer", "minimum": 1 },
        "rect": { "$ref": "urn:inkos:schema:1.0:common#/$defs/bbox" },
        "text": { "type": "string" }
      },
      "additionalProperties": true
    },
    "clip": {
      "type": "object",
      "required": ["id", "targetId", "anchor", "asset", "x", "y", "width", "height", "createdAt"],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" },
        "targetId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/targetId" },
        "layerId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/layerId" },
        "anchor": { "$ref": "#/$defs/anchor" },
        "asset": { "$ref": "urn:inkos:schema:1.0:common#/$defs/assetPath" },
        "excerpt": { "type": "string" },
        "x": { "type": "number" },
        "y": { "type": "number" },
        "width": { "type": "number", "exclusiveMinimum": 0 },
        "height": { "type": "number", "exclusiveMinimum": 0 },
        "rotation": { "type": "number" },
        "skew": { "type": "number" },
        "createdAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" }
      },
      "additionalProperties": true
    }
  }
}
```

### 6.8 示例

```json
{
  "schemaVersion": "1.0",
  "targetId": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
  "layers": {
    "base": {
      "meta": { "id": "base", "name": "Base", "visible": true, "locked": true },
      "strokes": []
    },
    "main": {
      "meta": { "id": "main", "name": "Main", "visible": true, "locked": false },
      "strokes": []
    },
    "annotation": {
      "meta": {
        "id": "annotation",
        "name": "Annotation",
        "visible": true,
        "locked": false
      },
      "strokes": [
        {
          "id": "st_0001",
          "targetId": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
          "layerId": "annotation",
          "brush": {
            "id": "fountain",
            "name": "Fountain Pen",
            "kind": "fountain",
            "color": "#172554",
            "size": 4,
            "opacity": 1,
            "smoothing": 0.45
          },
          "pressureGamma": 1.0,
          "points": [
            {
              "x": 120.5,
              "y": 204.0,
              "pressure": 0.42,
              "tiltX": -12.5,
              "tiltY": 8.0,
              "timestamp": 1796548500123
            },
            {
              "x": 168.0,
              "y": 198.5,
              "pressure": 0.66,
              "tiltX": -9.0,
              "tiltY": 6.5,
              "timestamp": 1796548500141
            },
            {
              "x": 224.0,
              "y": 196.0,
              "pressure": 0.31,
              "tiltX": -5.0,
              "tiltY": 3.0,
              "timestamp": 1796548500178
            }
          ],
          "bbox": { "minX": 120.5, "minY": 196.0, "maxX": 224.0, "maxY": 204.0 },
          "cluster_id": "cl_0007",
          "dirty": false,
          "createdAt": "2026-12-06T09:15:00Z",
          "updatedAt": "2026-12-06T09:15:01Z"
        },
        {
          "id": "st_0002",
          "targetId": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
          "layerId": "annotation",
          "brush": {
            "id": "engineering",
            "name": "Engineering Pen",
            "kind": "engineering",
            "color": "#202124",
            "size": 1.5,
            "opacity": 1,
            "smoothing": 0.2,
            "engineeringSubMode": "arrow"
          },
          "points": [
            {
              "x": 96.0,
              "y": 520.0,
              "pressure": 0.5,
              "tiltX": 0,
              "tiltY": 0,
              "timestamp": 1796548500201
            },
            {
              "x": 430.0,
              "y": 610.0,
              "pressure": 0.5,
              "tiltX": 0,
              "tiltY": 0,
              "timestamp": 1796548500450
            }
          ],
          "snappedShape": {
            "kind": "arrow",
            "points": [
              { "x": 96.0, "y": 520.0 },
              { "x": 430.0, "y": 610.0 },
              { "x": 414.0, "y": 596.0 },
              { "x": 418.0, "y": 618.0 }
            ]
          },
          "bbox": { "minX": 96.0, "minY": 520.0, "maxX": 430.0, "maxY": 618.0 },
          "cluster_id": "cl_0007",
          "dirty": false,
          "createdAt": "2026-12-06T09:15:02Z",
          "updatedAt": "2026-12-06T09:15:02Z"
        }
      ]
    },
    "ai-notes": {
      "meta": {
        "id": "ai-notes",
        "name": "AI Notes",
        "visible": true,
        "locked": true,
        "isAiLayer": true
      },
      "strokes": [],
      "ai": {
        "tool": "ink_write_handwritten_note",
        "fontFamily": "MyHand 2026",
        "fontSha256": "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
        "generatedAt": "2026-12-06T09:16:00Z"
      },
      "aiTextRuns": []
    }
  },
  "notes": [
    {
      "id": "note_0001",
      "targetId": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
      "layerId": "annotation",
      "x": 520,
      "y": 180,
      "width": 320,
      "height": 180,
      "content": "## 缩放点积注意力\n\n$$\\mathrm{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V$$\n\n- [ ] 核对 $d_k$ 与温度系数的关系",
      "format": "markdown+katex",
      "collapsed": false,
      "rotation": 0,
      "skew": 0,
      "createdAt": "2026-12-06T09:17:00Z",
      "updatedAt": "2026-12-06T09:18:00Z"
    }
  ],
  "images": [
    {
      "id": "img_0001",
      "targetId": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
      "layerId": "annotation",
      "asset": "attachments/images/8f14e45fceea167a5a36dedd4bea2543d6b1f0f7a9c2e3b4d5f6a7b8c9d0e1f2.png",
      "sha256": "8f14e45fceea167a5a36dedd4bea2543d6b1f0f7a9c2e3b4d5f6a7b8c9d0e1f2",
      "mimeType": "image/png",
      "originalName": "attention-matrix.png",
      "x": 560,
      "y": 380,
      "width": 480,
      "height": 320,
      "rotation": 0,
      "skew": 0,
      "crop": { "x": 0.1, "y": 0.05, "width": 0.8, "height": 0.7 },
      "createdAt": "2026-12-06T09:19:00Z"
    }
  ],
  "clips": [
    {
      "id": "clip_0001",
      "targetId": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
      "layerId": "annotation",
      "anchor": {
        "docId": "0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70",
        "page": 3,
        "rect": { "minX": 96.0, "minY": 520.0, "maxX": 430.0, "maxY": 610.0 },
        "text": "Scaled dot-product attention is identical to our algorithm"
      },
      "asset": "attachments/clips/9a3c5e7f1b2d4f6a8c0e2f4a6b8d0c2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a2b4c.png",
      "excerpt": "Scaled dot-product attention is identical to our algorithm",
      "x": 520,
      "y": 720,
      "width": 360,
      "height": 120,
      "rotation": 0,
      "skew": 0,
      "createdAt": "2026-12-06T09:20:00Z"
    }
  ]
}
```

---

## 7. `frames.json`

Frame 是白板上的边界框预设，用于把无限画布切成 A4、A3、16:9、4:3 或自定义版式。PDF/DOCX 页面的边界来自源页，不由 `frames.json` 覆盖；但可以在 `document.targets[].frameId` 上引用一个与源页等尺寸的 Frame，以便统一导出。

### 7.1 字段定义

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | string | 是 | `1.0` |
| `units` | string | 否 | 固定为 `px`；省略时按 `px` |
| `frames` | array | 是 | Frame 清单，可为空 |

`frames[]` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | `frame-` 前缀；文档内唯一 |
| `label` | string | 否 | 显示名，例如 `A4 纵向` |
| `preset` | enum | 是 | `A4`、`A3`、`16:9`、`4:3`、`custom` |
| `orientation` | enum | 否 | `portrait`、`landscape`、`square` |
| `x`、`y` | number | 否 | 左上角白板坐标，默认 0；可为负 |
| `width`、`height` | number | 是 | 目标坐标单位，`> 0` |
| `unit` | string | 否 | 固定为 `px` |
| `rotation` | number | 否 | 旋转弧度，默认 0 |
| `source` | enum | 否 | `preset`（预设生成）、`pdf-page`（对齐源页）、`custom`（用户手绘） |
| `physical` | object | 否 | 物理尺寸 `widthMm`、`heightMm`，用于打印/导出 |

预设的推荐像素尺寸（96 dpi）：

| 预设 | 纵向 | 横向 |
| --- | --- | --- |
| A4 | 794 × 1123 | 1123 × 794 |
| A3 | 1123 × 1587 | 1587 × 1123 |
| 16:9 | — | 1600 × 900（或 1920 × 1080） |
| 4:3 | — | 1200 × 900（或 1024 × 768） |
| custom | 用户定义 | 用户定义 |

### 7.2 JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:inkos:schema:1.0:frames",
  "type": "object",
  "required": ["schemaVersion", "frames"],
  "properties": {
    "schemaVersion": { "type": "string", "pattern": "^1\\.[0-9]+$" },
    "units": { "const": "px" },
    "frames": {
      "type": "array",
      "items": { "$ref": "#/$defs/frame" }
    }
  },
  "additionalProperties": true,
  "$defs": {
    "frame": {
      "type": "object",
      "required": ["id", "preset", "width", "height"],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/frameId" },
        "label": { "type": "string", "maxLength": 128 },
        "preset": { "enum": ["A4", "A3", "16:9", "4:3", "custom"] },
        "orientation": { "enum": ["portrait", "landscape", "square"] },
        "x": { "type": "number", "default": 0 },
        "y": { "type": "number", "default": 0 },
        "width": { "type": "number", "exclusiveMinimum": 0 },
        "height": { "type": "number", "exclusiveMinimum": 0 },
        "unit": { "const": "px" },
        "rotation": { "type": "number", "default": 0 },
        "source": { "enum": ["preset", "pdf-page", "custom"] },
        "physical": {
          "type": "object",
          "required": ["widthMm", "heightMm"],
          "properties": {
            "widthMm": { "type": "number", "exclusiveMinimum": 0 },
            "heightMm": { "type": "number", "exclusiveMinimum": 0 }
          },
          "additionalProperties": true
        }
      },
      "additionalProperties": true
    }
  }
}
```

### 7.3 示例

```json
{
  "schemaVersion": "1.0",
  "units": "px",
  "frames": [
    {
      "id": "frame-a4",
      "label": "A4 纵向",
      "preset": "A4",
      "orientation": "portrait",
      "x": 0,
      "y": 0,
      "width": 794,
      "height": 1123,
      "unit": "px",
      "rotation": 0,
      "source": "preset",
      "physical": { "widthMm": 210, "heightMm": 297 }
    },
    {
      "id": "frame-16-9",
      "label": "16:9 幻灯片",
      "preset": "16:9",
      "orientation": "landscape",
      "x": 900,
      "y": 0,
      "width": 1600,
      "height": 900,
      "unit": "px",
      "rotation": 0,
      "source": "preset"
    },
    {
      "id": "frame-poster",
      "label": "自定义海报",
      "preset": "custom",
      "orientation": "portrait",
      "x": 2600,
      "y": 0,
      "width": 1080,
      "height": 1920,
      "unit": "px",
      "rotation": 0,
      "source": "custom"
    }
  ]
}
```

---

## 8. `clusters.json`

Cluster 是墨迹的语义单元，也是 Set-of-Mark 的编号载体。每个 Cluster 把若干 `stroke.id` 聚成一块，分配稳定编号，并缓存本地或云端转写文本。编号用于多模态模型以“区域 7”这样的方式引用墨迹，而不必回传坐标。

### 8.1 字段定义

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | string | 是 | `1.0` |
| `clusters` | array | 是 | Cluster 清单，可为空 |

`clusters[]` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 文档内唯一 |
| `targetId` | string | 是 | 墨迹所在目标 |
| `layerId` | enum | 是 | 墨迹所在图层 |
| `strokeIds` | array | 是 | 至少 1 个；必须存在于对应图层文件 |
| `bbox` | object | 是 | 簇的轴对齐包围盒 |
| `mark` | object | 是 | Set-of-Mark 编号与颜色 |
| `order` | integer | 是 | 阅读顺序，从 0 开始；同一目标内建议唯一 |
| `transcriptions` | array | 否 | 本地/云端转写缓存；按 `createdAt` 排序，读取器取 `sourceHash` 匹配当前笔迹且最新的一条 |
| `dirty` | boolean | 否 | 簇内容变化后待重新转写 |
| `summary` | string | 否 | 可选的短摘要，不替代转写全文 |
| `updatedAt` | string | 是 | ISO 8601 |

`mark` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `number` | integer | 是 | 目标内唯一的正整数编号，从 1 开始 |
| `color` | string | 否 | 标记颜色；不填由渲染器分配 |

`transcriptions[]` 子字段：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `origin` | enum | 是 | `local`（本机离线 OCR/识别）或 `cloud`（用户明确授权的云端识别） |
| `text` | string | 是 | 转写文本；可为空字符串表示“识别为空” |
| `confidence` | number | 是 | `[0, 1]` |
| `engine` | string | 是 | 引擎名，例如 `local-ocr`、`cloud-vlm`；不得写账号或密钥 |
| `engineVersion` | string | 否 | 引擎版本 |
| `language` | string | 否 | BCP 47，例如 `zh-Hans`、`en` |
| `createdAt` | string | 是 | ISO 8601 |
| `sourceHash` | string | 是 | 参与转写的笔迹采样哈希；用于判断缓存是否失效 |

`sourceHash` 的计算建议：按 `strokeIds` 顺序拼接每条笔迹的 `id`、`points` 的 `x/y/pressure/tiltX/tiltY`（保留 3 位小数），再做 SHA-256。实现可以不同，但必须在同一文档内稳定。

### 8.2 JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:inkos:schema:1.0:clusters",
  "type": "object",
  "required": ["schemaVersion", "clusters"],
  "properties": {
    "schemaVersion": { "type": "string", "pattern": "^1\\.[0-9]+$" },
    "clusters": {
      "type": "array",
      "items": { "$ref": "#/$defs/cluster" }
    }
  },
  "additionalProperties": true,
  "$defs": {
    "mark": {
      "type": "object",
      "required": ["number"],
      "properties": {
        "number": { "type": "integer", "minimum": 1 },
        "color": {
          "type": "string",
          "pattern": "^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$"
        }
      },
      "additionalProperties": true
    },
    "transcription": {
      "type": "object",
      "required": ["origin", "text", "confidence", "engine", "createdAt", "sourceHash"],
      "properties": {
        "origin": { "enum": ["local", "cloud"] },
        "text": { "type": "string" },
        "confidence": { "type": "number", "minimum": 0, "maximum": 1 },
        "engine": { "type": "string", "minLength": 1, "maxLength": 128 },
        "engineVersion": { "type": "string", "maxLength": 64 },
        "language": { "type": "string", "maxLength": 64 },
        "createdAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" },
        "sourceHash": { "$ref": "urn:inkos:schema:1.0:common#/$defs/sha256" }
      },
      "additionalProperties": true
    },
    "cluster": {
      "type": "object",
      "required": [
        "id",
        "targetId",
        "layerId",
        "strokeIds",
        "bbox",
        "mark",
        "order",
        "updatedAt"
      ],
      "properties": {
        "id": { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" },
        "targetId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/targetId" },
        "layerId": { "$ref": "urn:inkos:schema:1.0:common#/$defs/layerId" },
        "strokeIds": {
          "type": "array",
          "minItems": 1,
          "items": { "$ref": "urn:inkos:schema:1.0:common#/$defs/id" }
        },
        "bbox": { "$ref": "urn:inkos:schema:1.0:common#/$defs/bbox" },
        "mark": { "$ref": "#/$defs/mark" },
        "order": { "type": "integer", "minimum": 0 },
        "transcriptions": {
          "type": "array",
          "items": { "$ref": "#/$defs/transcription" }
        },
        "dirty": { "type": "boolean" },
        "summary": { "type": "string" },
        "updatedAt": { "$ref": "urn:inkos:schema:1.0:common#/$defs/timestamp" }
      },
      "additionalProperties": true
    }
  }
}
```

### 8.3 示例

```json
{
  "schemaVersion": "1.0",
  "clusters": [
    {
      "id": "cl_0007",
      "targetId": "pdf-page:0190f3a2-7c1e-7d4b-9a2f-3e5c8b1d6a70:4",
      "layerId": "annotation",
      "strokeIds": ["st_0001", "st_0002"],
      "bbox": { "minX": 96.0, "minY": 196.0, "maxX": 430.0, "maxY": 618.0 },
      "mark": { "number": 7, "color": "#B34E29" },
      "order": 3,
      "transcriptions": [
        {
          "origin": "local",
          "text": "缩放点积注意力，箭头指向 softmax 前的分数矩阵",
          "confidence": 0.91,
          "engine": "local-ocr",
          "engineVersion": "2.4.0",
          "language": "zh-Hans",
          "createdAt": "2026-12-06T09:21:00Z",
          "sourceHash": "b1946ac92492d2347c6235b4d2611184a2b3c4d5e6f708192a3b4c5d6e7f8091"
        },
        {
          "origin": "cloud",
          "text": "Scaled dot-product attention; the arrow points to the score matrix before softmax.",
          "confidence": 0.97,
          "engine": "cloud-vlm",
          "language": "en",
          "createdAt": "2026-12-06T09:22:00Z",
          "sourceHash": "b1946ac92492d2347c6235b4d2611184a2b3c4d5e6f708192a3b4c5d6e7f8091"
        }
      ],
      "dirty": false,
      "summary": "对缩放点积注意力的圈画与箭头批注",
      "updatedAt": "2026-12-06T09:22:00Z"
    }
  ]
}
```

> `sourceHash` 示例为占位哈希；实现必须按 8.1 的规则计算，并在笔迹变化后使缓存失效。

---

## 9. `attachments/*` 与 `thumbnails/*`

### 9.1 附件

| 目录 | 内容 | 格式 | 约束 |
| --- | --- | --- | --- |
| `attachments/source.pdf` | 原始 PDF | PDF 1.4–2.0 | 不得内嵌可执行脚本；加密 PDF 必须先由用户解密后导入 |
| `attachments/source.docx` | 原始 Word | OOXML `.docx` | 不得是 `.docm`；不得包含宏；外部关系应当剥离或保留为不可执行链接 |
| `attachments/images/` | 画布图片 | PNG、JPEG、WebP | 内容寻址；不得存放 SVG（避免脚本与外部引用） |
| `attachments/clips/` | 摘录卡片图 | PNG、WebP | 由源页框选区域渲染；必须带原页锚点 |
| `attachments/fonts/` | 可选字体 | TrueType `.ttf` | 仅在许可证允许嵌入时写入；记录 SHA-256 与许可证名称。制作与导入见 [`custom-handwriting-font.md`](./custom-handwriting-font.md) |

附件必须是普通文件，不得是可执行文件、脚本、符号链接、嵌套 `.inkos`/`.zip` 或带密码的容器。读取器应当限制解压总大小与单条目大小，防止 ZIP 炸弹。

### 9.2 缩略图

- `thumbnails/cover.png`：文档封面，建议长边 512–1024 px，sRGB，PNG 或 WebP。
- `thumbnails/p0001.png`：页预览，建议长边 256–512 px；文件名与页目标键一致。
- 缩略图是派生资源，可由 `document.json` 与源文件重新生成；缺失时读取器应当回退到占位图，而不是拒绝打开文档。
- 缩略图可能包含用户阅读内容，导出/分享前应当提示；不得把缩略图上传到任何未授权服务。

---

## 10. 开放可迁移承诺

### 10.1 无厂商锁定

InkOS 对 `.inkos` 作出以下承诺：

1. **标准容器**：只用标准 ZIP；不引入私有归档、私有压缩、私有分块或私有索引。
2. **纯文本结构**：所有结构数据是 UTF-8 JSON；`unzip` 后用任意文本编辑器即可阅读。
3. **标准附件**：PDF、DOCX、PNG、JPEG、WebP、TTF 均为公开格式；不使用厂商私有图像编码。
4. **无服务器依赖**：打开、编辑、导出、重建预览均可在离线环境完成；不要求登录、订阅或云端密钥。
5. **可完整导出**：任何兼容实现都应当能读取全部图层、对象、锚点与转写缓存，不因缺少某个客户端而丢失语义。
6. **可重建**：只要保留 `points`、`brush`、`bbox`，就能重新渲染；不要求保存厂商的私有渲染缓存。

验收方法很简单：把 `.inkos` 改名为 `.zip`，解压，确认能用文本编辑器读到 `manifest.json`，能用通用图片查看器打开 `attachments/images/*`，能用 PDF 阅读器打开 `attachments/source.pdf`。

### 10.2 零专有二进制加密

- `.inkos` 容器本身**不得**加密、混淆、加壳、DRM 或绑定设备。
- 不得把关键字段编码进只有厂商 SDK 能解析的二进制块。
- 允许的“二进制”仅限标准附件本身，例如 PDF 的压缩流、PNG 的 IDAT、TTF 的 `glyf` 表；这些是公开格式，不是私有加密。
- 用户若需要静态加密，应当在 `.inkos` 之外使用标准加密容器（例如用户自行用 7z/age 包裹），并明确告知“加密后不再是可直接读取的 `.inkos`”。InkOS 不把这种外层加密伪装成格式特性。

### 10.3 向后兼容演进

版本策略：

| 变化 | 示例 | 规则 |
| --- | --- | --- |
| 补丁/编辑 | 文案修正 | 不改变 `schemaVersion` |
| 小版本 | 1.0 → 1.1 | 只增可选字段、只增枚举值、只增对象类型；不改变既有字段语义 |
| 大版本 | 1.x → 2.0 | 允许删除/重命名/改变语义；必须提供迁移器 |

读取器行为：

1. 读取 `schemaVersion`，取 `MAJOR`。若 `MAJOR` 大于自身支持的最大版本，必须拒绝打开，并给出“需要更新 InkOS”的明确提示；不得猜测或静默截断。
2. 若 `MAJOR` 相同、`MINOR` 更高，应当继续读取；未知字段忽略，未知枚举值按“未知”处理，不得崩溃。
3. 往返保存时，必须保留未知字段与未知对象；不得因为当前版本不认识就删除。
4. 删除字段必须先标记 `deprecated: true`，至少保留两个小版本或一个大版本；迁移器负责把旧字段映射到新字段，映射必须幂等。
5. 重命名字段时，过渡期同时写入新旧字段；读取器优先新字段，缺失时回退旧字段。
6. 枚举扩展必须保持旧值语义不变；不得把旧值重新解释为新含义。
7. 所有迁移器必须可离线运行，并在迁移前生成备份或只读副本。

### 10.4 隐私与安全

- 归档内**不得**写入：本机用户名、主机名、绝对路径、IP 地址、账号 ID、Cookie、访问令牌、许可证密钥、私有域名或任何凭证。
- `generator` 只允许写产品名、版本、平台；不得写安装路径或设备指纹。
- 云端转写必须由用户明确授权；`transcriptions.origin = "cloud"` 只保存文本与引擎名，不保存请求头、密钥或账号。
- 读取器必须校验 `asset`/`source` 路径，拒绝路径穿越、绝对路径、符号链接与未知可执行附件。
- 读取器必须限制解压大小、条目数、JSON 嵌套深度与字符串长度，防止 ZIP 炸弹与内存耗尽。
- DOCX 只接受无宏 `.docx`；PDF 不得自动执行 JavaScript；字体只接受 TrueType 轮廓，不执行字体中的脚本表。
- 缩略图、转写文本、AI 图层都可能包含用户隐私；导出、分享、云端识别前必须由用户确认。

---

## 11. 校验与互操作清单

一个合格的 v1 读取器至少应通过以下检查：

- [ ] ZIP 可解压，CRC 正确，无重复条目、无路径穿越。
- [ ] `manifest.json` 存在，且通过 4.2 Schema。
- [ ] `document.json` 存在，且通过 5.2 Schema。
- [ ] `manifest.docId` 与 `document.docId`、所有 `targetId` 中的 docId 一致。
- [ ] `document.activeTargetId` 是 `document.targets[].id` 之一。
- [ ] `manifest.sourceFile.sha256` 与 `attachments/source.*` 的实际字节匹配。
- [ ] 每个 `target.layerFile` 存在，且文件内 `targetId` 与目标一致。
- [ ] 每个图层文件通过 6.7 Schema；四个图层键齐全。
- [ ] 每条 `stroke.targetId` 等于文件 `targetId`，`stroke.layerId` 等于所在图层键。
- [ ] 每条 `stroke.bbox` 覆盖所有 `points` 与 `snappedShape.points`。
- [ ] `cluster.strokeIds` 均能在对应图层找到；`cluster.bbox` 覆盖这些笔迹。
- [ ] 每个 `clip.anchor.page` 不超过源文件页数；`rect` 在页面范围内。
- [ ] 每个 `asset` 指向存在的附件；有 `sha256` 时校验通过。
- [ ] 缩略图缺失时能回退，不阻断打开。
- [ ] 未知字段在“读取 → 保存”往返后仍然存在。
- [ ] 大版本高于支持范围时明确拒绝，而不是部分加载。

### 11.1 最小读取器伪代码

```text
open archive
read manifest.json
if manifest.schemaVersion.MAJOR > supported.MAJOR: reject with message
read document.json
for each target in document.targets:
    read target.layerFile
    for each layerId in [base, main, annotation, ai-notes]:
        for each stroke in layer.strokes:
            validate points, brush, bbox
            queue stroke for rendering
    for each note: parse Markdown + KaTeX
    for each image: resolve asset, apply crop/rotation
    for each clip: draw card, keep anchor
read frames.json, clusters.json (optional but recommended)
render in layer order: base -> main -> annotation -> ai-notes
```

---

## 附录 A：v1 变更记录

| 版本 | 日期 | 说明 |
| --- | --- | --- |
| 1.0 | 2026-12-06 | 首个公开基线：ZIP 容器、四层模型、原始采样点、Frame、Set-of-Mark 聚类、转写缓存、开放承诺 |

---

## 附录 B：术语

| 术语 | 含义 |
| --- | --- |
| CanvasTarget | 一个可独立渲染和持久化的画布目标：白板、PDF 页、伴生草稿纸页或整本草稿纸 |
| Stroke | 一次落笔产生的笔迹，保留原始采样点与笔刷快照 |
| Cluster | 一组被语义聚合的笔迹，带 Set-of-Mark 编号与转写缓存 |
| Frame | 白板上的边界框预设，不等同于 PDF 页 |
| Base 图层 | 原始底图的占位层，不存放用户笔迹 |
| AI Notes 图层 | AI 生成内容的独立图层，可显隐、锁定、回滚 |
| 非破坏性 | 修改笔刷/颜色/规整形状不篡改原始采样点，且可逆 |
