# 素幅 · Folven Canvas

<p align="center"><img src="docs/assets/hero-banner.png" width="100%" alt="素幅 · Folven Canvas 桌面端与移动端" /></p>

<p align="center"><strong>把多份 PDF、网课视频、网页、笔记和手写放进同一张画布，并按「位置」互相链接。</strong><br>
0 登录、本地优先，开源跨端（Windows / Web / Android）；AI 可读懂你的手写与页边，但只写进独立图层，一键就能全部撤销。</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-18181B?style=flat-square" alt="AGPL-3.0-only 许可证" /></a>
  <a href="#本地优先与离线同步"><img src="https://img.shields.io/badge/本地优先-0%20登录-3F3F46?style=flat-square" alt="本地优先 / 0 登录" /></a>
  <a href="#空间-mcp-工具"><img src="https://img.shields.io/badge/MCP-18%20Native%20Tools-18181B?style=flat-square" alt="18 个原生 MCP 工具" /></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/platforms-Windows%20%7C%20Web%20%7C%20Android-3F3F46?style=flat-square" alt="支持 Windows、Web 与 Android" /></a>
</p>

<p align="center"><strong><a href="#快速开始">快速开始</a></strong> · <a href="#界面画廊">界面画廊</a> · <a href="#多模态工作台">多模态工作台</a> · <a href="#空间-mcp-工具">MCP 工具</a> · <a href="#多人协作与时光机">多人协作</a> · <a href="#自托管与同步">自托管</a> · <a href="https://github.com/jzhoucdt/folven-day">同门：行板</a> · <a href="./README.md">English</a></p>

> 本地核心书写、PDF 批注与 `.inkos` 备份导出稳定可用；实时云协作处于 Beta 阶段。<br>
> 遇到问题，或哪里用起来不顺手？每条反馈我们都会读，欢迎提交 [Issue](https://github.com/jzhoucdt/folven-canvas/issues)。

**官方发布渠道** · [Windows 安装包](https://github.com/jzhoucdt/folven-canvas/releases)（可离线使用）和 Web（Docker）。[Android 移动端预览](#android-移动端预览)即将推出。

## 快速开始

### Web（Docker）

```sh
git clone https://github.com/jzhoucdt/folven-canvas.git && cd folven-canvas
cp .env.example .env
docker compose up --build -d
```

打开 `http://localhost:8000`。在 `.env` 中用 `PORT` 修改端口（默认 `8000`）。数据持久保存在 `inkos-data` 卷中。

默认启用认证（`INKOS_REQUIRE_AUTH=true`）。创建首个账号以初始化服务器，再在 `.env` 中设置 `INKOS_SIGNUP_MODE=closed`，重新运行 `docker compose up -d` 即可关闭公开注册。

[接入 MCP：配置提示词与 HTTP JSON](#空间-mcp-工具) · [桌面端与移动端](#客户端安装)

## 界面画廊

<p align="center"><a href="docs/assets/hero-ai-margin-demo.gif"><img src="docs/assets/hero-ai-margin-demo.gif" width="100%" alt="扩展页边并书写，AI 在独立图层批注，一键隐藏或撤销" /></a><br>
<sub>扩展页边并书写 → AI 在独立图层书写 → 一键隐藏或撤销</sub></p>

<p align="center"><a href="docs/assets/showcase-light-dark.png"><img src="docs/assets/showcase-light-dark.png" width="100%" alt="白瓷亮色与黑曜暗色工作区的斜向对比" /></a></p>

<table>
  <tr>
    <th width="50%">泰勒级数与页边手写批注</th>
    <th width="50%">线性代数 SVD 推导</th>
  </tr>
  <tr>
    <td width="50%"><a href="docs/assets/screenshot-workspace-light.png"><img src="docs/assets/screenshot-workspace-light.png" alt="泰勒级数公式和页边的手写批注" width="100%"></a></td>
    <td width="50%"><a href="docs/assets/screenshot-workspace-linalg-dark.png"><img src="docs/assets/screenshot-workspace-linalg-dark.png" alt="线性代数 SVD 推导" width="100%"></a></td>
  </tr>
  <tr>
    <th width="50%">注意力权重与 Q/K/V 草图</th>
    <th width="50%">傅里叶 PDF、Markdown 与手写笔记</th>
  </tr>
  <tr>
    <td width="50%"><a href="docs/assets/screenshot-workspace-attention-light.png"><img src="docs/assets/screenshot-workspace-attention-light.png" alt="注意力权重和手绘的 Q/K/V 示意图" width="100%"></a></td>
    <td width="50%"><a href="docs/assets/screenshot-multimodal-desk.png"><img src="docs/assets/screenshot-multimodal-desk.png" alt="并排显示的傅里叶 PDF、Markdown 笔记和手写内容" width="100%"></a></td>
  </tr>
  <tr>
    <th width="50%">注意力笔记的命名快照与版本历史</th>
    <th width="50%">桌面书架</th>
  </tr>
  <tr>
    <td width="50%"><a href="docs/assets/screenshot-layers-timemachine.png"><img src="docs/assets/screenshot-layers-timemachine.png" alt="版本历史中显示的注意力笔记命名快照" width="100%"></a></td>
    <td width="50%"><a href="docs/assets/screenshot-bookshelf-light.png"><img src="docs/assets/screenshot-bookshelf-light.png" alt="桌面书架" width="100%"></a></td>
  </tr>
</table>

<p align="center"><a href="docs/assets/screenshot-mobile-bookshelf.png"><img src="docs/assets/screenshot-mobile-bookshelf.png" width="260" alt="移动书架" /></a><br /><em>移动书架</em></p>

## 为什么做素幅

读论文、推数学或物理公式时，真正动脑的那几步往往写在页边。一份 PDF 留下的白边窄得连几行推导都摆不下。我们做了可以拉宽的页边，把网课视频、网页、笔记和高刷手写放到同一张画布上，链接也能指到原页的具体位置。AI 可以帮忙补上推导，写下的内容有自己的图层，原笔迹由你保留。

## 多模态工作台

<p align="center"><a href="docs/assets/card-multimodal-links.png"><img src="docs/assets/card-multimodal-links.png" width="100%" alt="多模态研读工作台与空间双向链接" /></a></p>

- 拖动面板调整分屏，也可以把网课弹到另一台显示器，主屏留给论文和笔记。
- 用坐标锚点把两份 PDF 的具体段落、视频片段和笔记中的推导连起来，悬停就能预览链接指向的位置。

## PDF 扩页与无限画布

<p align="center"><a href="docs/assets/card-study-desk.png"><img src="docs/assets/card-study-desk.png" width="100%" alt="PDF 扩页批注与无限画布双栏研读台" /></a></p>

- 手写支持压感、倾角和手掌防误触，画完图形后按住笔尖就能规整线条。高刷屏上最高支持 120Hz。
- 把 PDF 页边拉宽，就能贴着原文写批注、打草稿或补完一道推导。
- 把无限画布、Markdown 笔记和公式卡片留在同一窗口，随手对照。

## 空间 MCP 工具

<p align="center"><a href="docs/assets/card-mcp.png"><img src="docs/assets/card-mcp.png" width="100%" alt="18 个原生 MCP 工具与独立 AI 批注层" /></a></p>

在 **设置 → MCP 访问令牌** 中创建用户令牌，或登录后调用 `POST /api/mcp/tokens`。以下提示词可复制给 Claude Code / Codex / Cursor / 豆包 MCP：

```text
请为当前客户端配置 Folven Canvas MCP，使用 Streamable HTTP。
先询问我的服务地址，将 /mcp 作为端点，按客户端格式配置 Authorization: Bearer 请求头。
请指导我在本机填写用户令牌，不要在对话中索取或回显令牌。
连接后列出工具，用 workspace_overview 验证只读访问，不要修改笔记。
```

**HTTP 配置示例** · 在本机将示例域名和令牌占位符替换为自己的值。

```json
{
  "mcpServers": {
    "folven-canvas": {
      "url": "https://canvas.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_USER_ISSUED_MCP_TOKEN"
      }
    }
  }
}
```

也可使用[本机 stdio](docs/mcp-setup.md#local-stdio)连接同步数据库。两种方式都无法直接读取仅保存在浏览器里的离线数据。

> 把第 3 节那个公式的推导步骤，写成批注放在页边空白处。

- **一键撤销整批 AI 批注**。AI 的整轮写入可以一起撤销，原有笔迹保持原样。
- **个人手写字库合成**。用自己的字形制作并导入字体，让 AI 批注也能用你的笔迹风格。[自定义手写字体指南](docs/custom-handwriting-font.md)

| 用途 | 18 个原生 MCP 工具 |
| --- | --- |
| 工作区与权限 | `manage_folder`, `manage_workspace`, `manage_document`, `manage_share`, `query_permissions`, `workspace_overview` |
| 空间查询与链接 | `query_elements`, `query_spatial`, `anchor_to`, `manage_links` |
| 导入与提取 | `import_content`, `extract_content` |
| 图层、批注与编辑 | `manage_layers`, `manage_annotations`, `mutate_elements`, `batch_edit` |
| 快照与撤销 | `manage_snapshots`, `revert_batch` |

[MCP 接入指南](docs/mcp-setup.md) · [工具源码](mcp/tools/)

## 多人协作与时光机

<p align="center"><a href="docs/assets/card-ink-craft.png"><img src="docs/assets/card-ink-craft.png" width="100%" alt="实时多人协作、独立笔迹图层与时光机回放" /></a></p>

- 用邀请链接或房间码一起批注，看到实时光标、跟随主讲人视角，创建者可以为参与者设置只读或可写权限。实时多人协作需连接自托管服务（本机或服务器均可）或织野云（Folven Cloud）；本地批注与时光机回放无需联网。
- 原始笔迹、协作者的笔迹和 AI 批注各有一层，彼此不会覆盖。
- 用时光机逐笔回看一次推导，也可以恢复工作区到先前的状态。
- 直挂 WebDAV 或坚果云，在原位置读取大型 PDF 资料库，省去另存一份的空间。

## 本地优先与离线同步

<p align="center"><a href="docs/assets/card-sync-offline.png"><img src="docs/assets/card-sync-offline.png" width="100%" alt="本地优先、安全离线与按需同步" /></a></p>

纯本机离线覆盖核心多模态研读、手写批注与本地导出，不包含跨设备云同步、实时多人协作与 MCP 接入；需要这些能力时，可随时接入本机或服务器自托管服务端，或织野云（Folven Cloud）。

切回纯离线模式前，素幅会核对本地和云端的工作区与附件，列出哪些还没下载。你可以一键补齐，等完整副本在设备上验证通过后再断开同步。

可导出带批注的 PDF、PNG、SVG、含 LaTeX 公式的 Markdown，以及可迁移的 `.inkos` ZIP 归档。`.inkos` 扩展名沿用至今，以兼容已有归档。

## 与常见工具对比

| 能力 | 素幅 · Folven Canvas | 熟悉的工作方式 |
| --- | --- | --- |
| 多模态分屏（PDF / 视频 / 网页 / 块文档） | 并排研读资料，弹出窗口跨屏使用 | 在 Excalidraw 或 tldraw 白板上绘制图示 |
| 空间坐标锚点与悬停预览 | 链接到原页的具体位置，悬停查看来源 | 在 Obsidian Canvas 或 Heptabase 中组织并连接卡片 |
| PDF 扩页、高刷手写与逐笔回放 | 贴着原页展开演算，回看每一步的笔迹 | 在 Goodnotes 的笔记页或导入的 PDF 上手写批注 |
| 原稿、协作与 AI 笔迹三层隔离 | 原始笔迹、协作者和 AI 各自写入独立图层 | 在共享白板或笔记里一起编辑 |
| 跨平台开源与可迁移格式 | AGPL-3.0-only · Windows / Web / Android · `.inkos` | 用浏览器打开白板，或用本地 Markdown 文件保存笔记 |

## 客户端安装

### Windows 桌面端

下载 Windows 安装包，双击安装后即可离线书写或导入 PDF。[GitHub Releases](https://github.com/jzhoucdt/folven-canvas/releases)

### Android 移动端预览

窄屏单标签书架布局正在收尾，签名版 Preview APK 即将发布。现在可按 [Android 构建指南](docs/android-build-setup.md)从源码构建。

<details>
<summary>从源码运行 Web 与桌面端（开发者）</summary>

需要 Node.js 22.13+（22.x）、24.x 或 26+。运行 Tauri Windows 桌面端还需要 Rust 稳定版（MSVC 工具链）与 Visual Studio C++ 构建工具。

```sh
git clone https://github.com/jzhoucdt/folven-canvas.git
cd folven-canvas
npm ci
npm run dev
```

在浏览器中打开 `http://localhost:5173`。开发桌面端时，请先停止 Web 开发服务器，Tauri 会在同一端口自动启动 Vite：

```sh
npm run tauri:dev
```

</details>

## 自托管与同步

### Docker Compose

按[快速开始](#webdocker)启动 Docker Compose。Web 端、同步 API、协作 WebSocket 和 `/mcp` 共用同一端口。

### 发给 AI 一键部署 Docker 自托管服务

```text
请帮我从 https://github.com/jzhoucdt/folven-canvas 部署素幅自托管同步服务与 Web 端。
克隆仓库并阅读 server/ 与 docs/MULTIDEVICE-SYNC.md，检查 Docker 和网络环境；
确认访问域名与端口、数据库（SQLite 或 PostgreSQL）及对象存储（本地卷或 S3）方案，
生成 Docker Compose 配置并启动服务，验证 Web 端、同步 API 与 /mcp 端点可访问。
```

### 手动启动 FastAPI 服务端

FastAPI 服务端默认使用 SQLite 和本地文件存储，也支持 PostgreSQL 与 S3 兼容对象存储。在仓库根目录执行下列命令，随后在同步设置中填写服务地址。

```sh
python -m pip install -r server/requirements.txt
```

如需启用 `/mcp` 端点，请在启动 FastAPI 前额外安装以下两组依赖：

```sh
python -m pip install -r mcp/requirements.txt -r mcp/requirements-http.txt
```

启动 API 服务，默认地址为 `http://127.0.0.1:8000`：

```sh
python -m server.app
```

[服务端源码](server/) · [多设备同步说明](docs/MULTIDEVICE-SYNC.md)

## 同门 · 织野套件

我们也做了行板，把日历、任务、专注和习惯记录放在一个本地优先的应用里。<br>
[**行板 · Folven Day**](https://github.com/jzhoucdt/folven-day)

## 社区与致谢

谢谢 LINUX DO 社区的朋友愿意把素幅用到自己的研读里，也愿意告诉我们哪里还不顺手。谢谢维护手写、PDF 渲染、公式排版和桌面开发工具的开源作者，让我们能在你们的工作上继续做下去。

[贡献指南](CONTRIBUTING.md) · [贡献者许可协议](CLA.md) · [开源致谢](ACKNOWLEDGEMENTS.md) · [第三方许可声明](THIRD_PARTY_NOTICES.md) · [商标政策](TRADEMARKS.md)

<p align="center">
    <a href="https://linux.do">
        <img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg%2bxml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" height="24" alt="LINUX DO" /></a>
</p>

## 许可证与版权

素幅依据 GNU Affero 通用公共许可证第 3 版（**AGPL-3.0-only**）发布。[许可证全文](LICENSE) · [第三方许可与随附资源](THIRD_PARTY_NOTICES.md#6-随附资源与附加声明)

运营主体：折跃（南京）科技有限公司<br>
特别鸣谢：杰鸣（杭州）科技有限公司提供技术与资金支持
