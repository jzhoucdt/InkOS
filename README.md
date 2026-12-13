<p align="center"><img src="docs/media/hero-banner.png" alt="InkOS" width="100%"></p>

<p align="center"><b>A local-first spatial canvas for PDF study and handwritten notes, with 18 public MCP tools. Web / Windows / macOS / Linux / iPad browsers.</b></p>

<p align="center">
  <a href="https://github.com/jzhoucdt/InkOS"><img src="https://img.shields.io/github/stars/jzhoucdt/InkOS?style=flat-square&amp;logo=github" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="AGPL-3.0 license"></a>
  <a href="#architecture"><img src="https://img.shields.io/badge/stack-Tauri%20%2B%20React%20%2B%20FastAPI-2f6f73?style=flat-square" alt="Tauri + React + FastAPI"></a>
  <a href="#self-hosting"><img src="https://img.shields.io/badge/local--first-100%25%20Self--Hostable-467257?style=flat-square" alt="Local-first, 100% Self-Hostable"></a>
  <a href="#mcp-tools"><img src="https://img.shields.io/badge/MCP-18%20public%20tools-6554a6?style=flat-square" alt="18 public MCP tools"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> · <a href="#visual-tour">Visual Tour</a> · <a href="#mcp-tools">18 MCP Tools</a> · <a href="#self-hosting">Self-Hosting</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

## Visual Tour

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/hero-dark.png">
  <img src="docs/media/hero-light.png" alt="Split-pane PDF and handwritten canvas with the Liquid Glass Orbital Pen Wheel" width="100%">
</picture>

Keep a PDF and an infinite scratch canvas in view while you write. The Orbital Pen Wheel keeps brushes and presets next to the page.

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/media/bookshelf-dark.png">
        <img src="docs/media/bookshelf-light.png" alt="Bookshelf with nested folders and cloud sync status" width="100%">
      </picture>
      <sub><b>Bookshelf</b> · Organize workspaces in nested folders and see their sync state.</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/media/collab-share-dark.png">
        <img src="docs/media/collab-share-light.png" alt="Unified share panel and a canvas showing base, collaborator, and AI layers" width="100%">
      </picture>
      <sub><b>Sharing and collaboration</b> · Manage share links and see who added each mark.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/media/ai-mcp-showcase-dark.png">
        <img src="docs/media/ai-mcp-showcase-light.png" alt="Handwritten math recognition and AI notes added through MCP" width="100%">
      </picture>
      <sub><b>AI math and OCR</b> · Inspect recognized handwriting and review agent feedback on the AI layer.</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/media/external-drive-dark.png">
        <img src="docs/media/external-drive-light.png" alt="Lecture video beside study notes with a WebDAV, OpenList, or Netdisk media source" width="100%">
      </picture>
      <sub><b>Lecture video and drives</b> · Watch beside your notes and browse WebDAV, OpenList, or Baidu Netdisk.</sub>
    </td>
  </tr>
</table>

## Highlights

| Area | What you can do |
| --- | --- |
| **Liquid Glass** | Use Apple-inspired optical surfaces in Light and Dark Obsidian. |
| **Stylus** | Switch among seven pen types with the Orbital Pen Wheel. Pressure, tilt, and taper shape the ink. Shape Snap, Cutout Lasso, and an R-tree spatial index support canvas editing. |
| **Spatial workspace** | Read a PDF next to an infinite canvas, keep block notes, or watch a lecture alongside your work. |
| **Local-first sync** | Work offline in IndexedDB via Dexie and sync changes from an operation log. Access WebDAV, including OpenList, and Baidu Netdisk with direct streaming on desktop. |
| **Collaboration** | Share a workspace and write together in real time. Base Ink, the Collab Layer, and the AI Layer have separate write permissions and per-author attribution. |
| **AI and MCP** | Connect Claude Desktop, Cursor, Gemini CLI, or Codex to read spatial content and add scoped feedback. |

## Quick Start

### Web development

Use a supported Node.js version, such as 22.13+ in the 22.x line or 24.x.

```sh
git clone https://github.com/jzhoucdt/InkOS.git
cd InkOS
npm ci && npm run dev
```

Open `http://localhost:5173`. Create a blank canvas or import a PDF. Local editing works without a sync server.

### Sync API and desktop

From the checkout root, use Python 3.12 in a virtual environment and start FastAPI in a separate terminal.

```sh
python -m pip install -r server/requirements.txt
python -m uvicorn server.app.main:app --host 127.0.0.1 --port 8765
```

To exercise sync and collaboration, set `VITE_SYNC_SERVER_URL=http://127.0.0.1:8765` in `.env.local` and restart Vite. For the desktop app, install Rust and your platform's Tauri 2 prerequisites, stop the standalone Vite process, and launch the desktop shell. The checked-in Windows bundle targets are NSIS and MSI. On macOS and Linux, use the web app or run the desktop app from source with the platform prerequisites. On iPad, use the web app. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
npm run tauri:dev
```

## Self-Hosting

### 1-Click AI Deployment

Paste into a coding agent with access to your deployment host.

```text
Deploy the public InkOS release from https://github.com/jzhoucdt/InkOS. Read
docs/SELF-HOSTING.md and follow its Docker Compose recipe. Check Docker and the
intended HTTPS origin, generate independent secrets locally, configure the Web
build's sync URL, start the stack, and verify /api/health, sign-in, and sync.
If I request MCP, verify the public tool registry, enable the MCP profile, and
test /mcp/ with a scoped token. Report the URL and backup locations.
```

### Manual setup

Install Docker Engine with Compose v2. From the InkOS checkout, save the Compose, build, and proxy templates from the guide, copy its `.env.example` to `.env`, and fill in the generated secrets and HTTPS origin. [Self-hosting guide](docs/SELF-HOSTING.md)

```sh
docker compose up -d --build --wait
curl -fsS https://inkos.example.com/api/health
```

## MCP Tools

On a deployment with the public MCP registry enabled, add the HTTPS Streamable HTTP endpoint to Cursor's `mcp.json`. Replace `YOUR_INKOS_PAT` with the raw InkOS personal access token. Start with `read` access and add `write` when the agent needs to annotate. [Tool catalog, authentication, and client setup](docs/MCP-GUIDE.md)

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

## Architecture

```mermaid
flowchart LR
  Clients["Web / Tauri desktop"] <-->|"Sync operations and collaboration"| Sync["FastAPI sync API"]
  Sync <--> Data[("PostgreSQL")]
  Sync <--> Blobs["Local disk / S3-compatible blob storage"]
  Sync <--> Drives["External drives"]
  Sync <-->|"Shared workspace storage and permissions"| MCP["MCP server · 18 public tools"]
  MCP <-->|"Streamable HTTP /mcp/ or local stdio"| Agents["Claude / Cursor / Codex / Gemini"]
```

Licensed under the GNU Affero General Public License v3.0. [License](LICENSE)

## Credits & Sponsors

Supported financially and technically by Zheyue (Nanjing) Technology Co., Ltd. (折跃（南京）科技有限公司) and Jieming (Hangzhou) Technology Co., Ltd. (杰鸣（杭州）科技有限公司).
