<p align="center"><img src="docs/media/hero-banner.png" alt="InkOS" width="100%"></p>

<p align="center"><b>本地优先的空间画布，用于 PDF 精读和手写笔记，提供 18 个公开 MCP 工具。支持 Web / Windows / macOS / Linux / iPad 浏览器。</b></p>

<p align="center">
  <a href="https://github.com/jzhoucdt/InkOS"><img src="https://img.shields.io/github/stars/jzhoucdt/InkOS?style=flat-square&amp;logo=github" alt="GitHub Stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="AGPL-3.0 许可证"></a>
  <a href="#架构"><img src="https://img.shields.io/badge/stack-Tauri%20%2B%20React%20%2B%20FastAPI-2f6f73?style=flat-square" alt="Tauri + React + FastAPI"></a>
  <a href="#自托管"><img src="https://img.shields.io/badge/local--first-100%25%20Self--Hostable-467257?style=flat-square" alt="本地优先，100% 可自托管"></a>
  <a href="#mcp-工具"><img src="https://img.shields.io/badge/MCP-18%20public%20tools-6554a6?style=flat-square" alt="18 个公开 MCP 工具"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#界面一览">界面一览</a> · <a href="#mcp-工具">18 个 MCP 工具</a> · <a href="#自托管">自托管</a> · <a href="README.md">English</a>
</p>

## 界面一览

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/hero-dark.png">
  <img src="docs/media/hero-light.png" alt="PDF 与手写画布分栏，页面上浮动着液态玻璃环形笔轮" width="100%">
</picture>

左边读 PDF，右边在无限画布上演算。用环形笔轮在页面旁切换笔刷和预设。

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/media/bookshelf-dark.png">
        <img src="docs/media/bookshelf-light.png" alt="书架中的多级文件夹与云同步状态" width="100%">
      </picture>
      <sub><b>书架</b> · 用多级文件夹整理工作区，随时查看同步状态。</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/media/collab-share-dark.png">
        <img src="docs/media/collab-share-light.png" alt="统一分享面板与包含原始、协作和 AI 三层笔迹的画布" width="100%">
      </picture>
      <sub><b>分享与协作</b> · 管理分享链接，在画布上查看每条笔迹的作者。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/media/ai-mcp-showcase-dark.png">
        <img src="docs/media/ai-mcp-showcase-light.png" alt="手写公式识别与通过 MCP 添加的 AI 批注" width="100%">
      </picture>
      <sub><b>AI 公式识别与 OCR</b> · 检查手写识别结果，在 AI 图层查看反馈。</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/media/external-drive-dark.png">
        <img src="docs/media/external-drive-light.png" alt="讲课视频和笔记并排，媒体来源可选 WebDAV、OpenList 或网盘" width="100%">
      </picture>
      <sub><b>讲课视频与外部云盘</b> · 边看边记，浏览 WebDAV、OpenList 或百度网盘。</sub>
    </td>
  </tr>
</table>

## 功能亮点

| 功能 | 用法 |
| --- | --- |
| **液态玻璃** | 采用 Apple 液态玻璃的光学设计，提供亮色与深色黑曜石主题。 |
| **触控笔** | 用环形笔轮切换 7 种笔型。笔迹随压感、倾角与笔锋变化，支持图形吸附、剪切套索和 R 树空间索引。 |
| **分栏工作区** | 并排阅读 PDF 和使用无限画布，整理块笔记，或边看讲课视频边写。 |
| **本地优先同步** | 通过 Dexie 将数据保存在 IndexedDB，离线编辑后按操作日志同步。支持 WebDAV、OpenList 和百度网盘，桌面端可直连播放。 |
| **实时协作** | 通过链接共享工作区。原始笔迹、协作图层和 AI 图层分别控制写入权限，并记录作者。 |
| **AI 与 MCP** | 用 Claude Desktop、Cursor、Gemini CLI 或 Codex 读取画布，按权限写入反馈。 |

## 快速开始

### Web 开发

安装受支持的 Node.js，例如 22.x 系列的 22.13 及以上版本，或 24.x。

```sh
git clone https://github.com/jzhoucdt/InkOS.git
cd InkOS
npm ci && npm run dev
```

打开 `http://localhost:5173`，新建白板或导入 PDF。本地编辑无需启动同步服务。

### 同步服务与桌面端

在项目根目录使用 Python 3.12 虚拟环境，在另一个终端启动 FastAPI。

```sh
python -m pip install -r server/requirements.txt
python -m uvicorn server.app.main:app --host 127.0.0.1 --port 8765
```

要测试同步与协作，在 `.env.local` 中设定 `VITE_SYNC_SERVER_URL=http://127.0.0.1:8765`，再重启 Vite。运行桌面端前，安装 Rust 与对应平台的 Tauri 2 依赖，并停止独立运行的 Vite。仓库配置的 Windows 安装包目标为 NSIS 和 MSI。macOS 和 Linux 可使用网页版，或备齐依赖后从源码运行桌面端。iPad 使用网页版。 [Tauri 环境要求](https://v2.tauri.app/start/prerequisites/)

```sh
npm run tauri:dev
```

## 自托管

### 一键 AI 部署

把以下提示词发给可访问部署主机的编程智能体。

```text
请从 https://github.com/jzhoucdt/InkOS 部署 InkOS 的公开发行版。
先阅读 docs/SELF-HOSTING.md，检查 Docker 和拟使用的 HTTPS 地址，
在主机生成独立随机密钥，配置 Web 构建的同步地址，再按指南启动 Compose。
验证 /api/health、登录与同步。如果我需要 MCP，请先核对公开工具清单，
再启用 MCP profile，并用限定权限的令牌验证 /mcp/。最后汇报访问地址和备份位置。
```

### 手动部署

安装 Docker 和 Compose v2。在 InkOS 项目根目录保存指南里的 Compose、构建和代理模板，将 `.env.example` 复制为 `.env`，填入随机生成的密钥和 HTTPS 地址。 [自托管指南（含中文速查）](docs/SELF-HOSTING.md)

```sh
docker compose up -d --build --wait
curl -fsS https://inkos.example.com/api/health
```

## MCP 工具

部署启用公开 MCP 工具后，将 Streamable HTTP 地址加入 Cursor 的 `mcp.json`，用 InkOS 个人访问令牌原文替换 `YOUR_INKOS_PAT`。查询先授予 `read`，需要批注时再加 `write`。 [工具清单、认证和各客户端配置](docs/MCP-GUIDE.md)

```json
{
  "mcpServers": {
    "inkos": {
      "url": "https://inkos.example.com/mcp/",
      "headers": { "Authorization": "Bearer YOUR_INKOS_PAT" }
    }
  }
}
```

## 架构

```mermaid
flowchart LR
  Clients["Web / Tauri 桌面端"] <-->|"操作同步与实时协作"| Sync["FastAPI 同步 API"]
  Sync <--> Data[("PostgreSQL")]
  Sync <--> Blobs["本地磁盘 / S3 兼容对象存储"]
  Sync <--> Drives["外部云盘"]
  Sync <-->|"共用工作区存储与权限"| MCP["MCP 服务 · 18 个公开工具"]
  MCP <-->|"Streamable HTTP /mcp/ 或本地 stdio"| Agents["Claude / Cursor / Codex / Gemini"]
```

使用 GNU Affero 通用公共许可证第 3 版发布。 [许可证](LICENSE)

## 赞助与致谢

本产品由折跃（南京）科技有限公司、杰鸣（杭州）科技有限公司提供技术与资金支持。
