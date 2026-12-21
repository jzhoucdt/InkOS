# Folven Canvas

<p align="center"><img src="docs/assets/en/hero-banner.png" width="100%" alt="Folven Canvas Public Beta" /></p>

<p align="center"><strong>PDFs, lecture videos, web pages, notes, and handwriting on one canvas — linked by <em>where</em> things sit on the page, not just by file.</strong><br>
Local-first, zero login, open source on Windows, Web, and Android. Your AI can read your ink and write back — strictly into its own layer, removable in one undo.</p>

<p align="center">
  <a href="https://github.com/jzhoucdt/folven-canvas/releases"><img src="https://img.shields.io/badge/status-Public%20Beta-8f5c36?style=flat-square" alt="Public Beta" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-18181B?style=flat-square" alt="AGPL-3.0-only license" /></a>
  <a href="#local-first-and-sync"><img src="https://img.shields.io/badge/Local--First-0--Login-3F3F46?style=flat-square" alt="Local-First / 0-Login" /></a>
  <a href="#spatial-mcp-tools"><img src="https://img.shields.io/badge/MCP-18%20Native%20Tools-18181B?style=flat-square" alt="18 Native MCP Tools" /></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/platforms-Windows%20%7C%20Web%20%7C%20Android-3F3F46?style=flat-square" alt="Windows | Web | Android" /></a>
</p>

<p align="center"><strong><a href="#quick-start">Quick Start</a></strong> · <a href="#real-app-ui-gallery">UI Gallery</a> · <a href="#multimodal-study-desk">Study Desk</a> · <a href="#spatial-mcp-tools">MCP Tools</a> · <a href="#live-collaboration-and-replay">Live Collaboration</a> · <a href="#self-hosting-and-sync">Self-Hosting</a> · <a href="https://github.com/jzhoucdt/folven-day">Sister app: Day</a> · <a href="./README_CN.md">简体中文</a></p>

> **Public Beta**. PDF reading, expandable margins, handwriting, and export are ready for daily study.<br>
> Live collaboration and sync are still evolving, and their formats may change before 1.0. Your files stay on your device, and you can always export a copy of your notes to keep through an upgrade.<br>
> Hit a bug or a rough edge? We read every report. [Open an Issue](https://github.com/jzhoucdt/folven-canvas/issues)

**Windows** · Double-click the installer to start offline with zero login. [GitHub Releases](https://github.com/jzhoucdt/folven-canvas/releases)<br>
**Web / Android** · Run the Web app locally from source. During Public Beta, build Android from source while the signed APK is pending. [Android build guide](docs/android-build-setup.md)

## Real-App UI Gallery

<p align="center"><a href="docs/assets/showcase-light-dark.png"><img src="docs/assets/showcase-light-dark.png" width="100%" alt="Light Ceramic and Dark workspaces" /></a><br>
<sub>Light Ceramic and Dark workspaces side by side. Screenshots currently show the Simplified Chinese UI.</sub></p>

<table>
  <tr>
    <th width="50%">Quantum Mechanics Split Study</th>
    <th width="50%">Linear Algebra SVD Derivation</th>
  </tr>
  <tr>
    <td width="50%"><a href="docs/assets/screenshot-workspace-light.png"><img src="docs/assets/screenshot-workspace-light.png" alt="Quantum mechanics split study" width="100%"></a></td>
    <td width="50%"><a href="docs/assets/screenshot-workspace-linalg-dark.png"><img src="docs/assets/screenshot-workspace-linalg-dark.png" alt="Linear algebra SVD derivation" width="100%"></a></td>
  </tr>
  <tr>
    <th width="50%">Transformer Paper · Expanded Margins</th>
    <th width="50%">Block Docs &amp; Spatial Link Preview</th>
  </tr>
  <tr>
    <td width="50%"><a href="docs/assets/screenshot-workspace-attention-light.png"><img src="docs/assets/screenshot-workspace-attention-light.png" alt="Transformer paper with expanded margins" width="100%"></a></td>
    <td width="50%"><a href="docs/assets/screenshot-multimodal-desk.png"><img src="docs/assets/screenshot-multimodal-desk.png" alt="Multimodal desk with block document, canvas, and spatial-link preview" width="100%"></a></td>
  </tr>
  <tr>
    <th width="50%">Live Collab · 3-Layer Isolation &amp; Replay</th>
    <th width="50%">Desktop Bookshelf</th>
  </tr>
  <tr>
    <td width="50%"><a href="docs/assets/screenshot-layers-timemachine.png"><img src="docs/assets/screenshot-layers-timemachine.png" alt="Live collaboration, isolated annotation layers, and time machine" width="100%"></a></td>
    <td width="50%"><a href="docs/assets/screenshot-bookshelf-light.png"><img src="docs/assets/screenshot-bookshelf-light.png" alt="Desktop bookshelf" width="100%"></a></td>
  </tr>
</table>

<p align="center"><a href="docs/assets/screenshot-mobile-bookshelf.png"><img src="docs/assets/screenshot-mobile-bookshelf.png" width="260" alt="Mobile bookshelf" /></a><br /><em>Mobile bookshelf</em></p>

## Why We Built Folven Canvas

When we read a paper or work through a math or physics derivation, the real thinking happens in the margins. The margins of a PDF barely fit a few lines of working. We built margins you can pull wider and put lecture videos, web pages, notes, and high-refresh ink on the same canvas, with links to exact spots on the page. We gave AI its own annotation layer so it can work through a step alongside you and leave your handwriting intact.

## Multimodal Study Desk

<p align="center"><a href="docs/assets/en/card-multimodal-links.png"><img src="docs/assets/en/card-multimodal-links.png" width="100%" alt="Multimodal study desk and bidirectional spatial links" /></a></p>

- Rearrange docked panels as you work, or pop a lecture out onto a second monitor while the paper and your notes stay on the main screen.
- Link an exact passage in a PDF to a moment in a lecture or a derivation in your notes. Hover to see the linked region in place.

## Expandable PDF Margins

<p align="center"><a href="docs/assets/en/card-study-desk.png"><img src="docs/assets/en/card-study-desk.png" width="100%" alt="Expandable PDF annotations beside an infinite canvas" /></a></p>

- Write with pressure sensitivity, tilt, and palm rejection. Hold your pen at the end of a stroke to snap it into a clean shape. Ink runs at up to 120Hz on high-refresh displays.
- Pull a PDF margin wider to make scratch paper right beside the passage you’re working through.
- Keep an infinite canvas, Markdown notes, and math cards in the same window for easy reference.

## Spatial MCP Tools

<p align="center"><a href="docs/assets/en/card-mcp.png"><img src="docs/assets/en/card-mcp.png" width="100%" alt="18 native MCP tools and isolated AI annotation layer" /></a></p>

MCP runs through the backend `/mcp` endpoint and is not available in pure local-offline mode; enable it by running the self-hosted backend (locally or on a server) or connecting to Folven Cloud.

> Write out the derivation of the equation in Section 3 and place it in the open margin.

- **Undo an entire AI annotation pass in one click**. Revert a batch of AI writing while keeping your own ink intact.
- **Personal handwriting font synthesis**. Make and import a font from your own letterforms so AI annotations can use your handwriting style. [Custom handwriting font guide](docs/custom-handwriting-font.md)

The 18 native MCP tools cover these workflows.

| Capability | What you can do |
| --- | --- |
| Workspace & documents | Inspect and manage workspaces, folders, documents, sharing, and permissions |
| Spatial & element queries | Find elements and open space, resolve coordinate anchors, and manage links |
| PDF/OCR content extraction | Import material and extract PDF text, excerpts, and handwriting OCR results |
| Isolated AI layers & annotations | Manage layers and annotations, edit elements, and write in batches on the AI layer |
| Snapshots & batch revert | Save a workspace snapshot or revert a batch of edits |

[MCP setup guide](docs/mcp-setup.md) · [Tool source](mcp/tools/)

## Live Collaboration and Replay

<p align="center"><a href="docs/assets/en/card-ink-craft.png"><img src="docs/assets/en/card-ink-craft.png" width="100%" alt="Live collaboration, isolated ink layers, and time-machine replay" /></a></p>

- Co-annotate in real time with an invite link or room code, see live cursors, and follow the presenter’s view while the room creator sets read-only or write access. Live multi-user collaboration requires a self-hosted service (on your machine or a server) or Folven Cloud; local annotation and time-machine replay work fully offline.
- Your original ink, collaborators’ ink, and AI annotations each stay on their own layer.
- Use the time machine to replay a derivation stroke by stroke or restore an earlier workspace state.
- Mount WebDAV or Jianguoyun (Nutstore) drives directly to read large PDF libraries in place without duplicating files.

## Local-First and Sync

<p align="center"><a href="docs/assets/en/card-sync-offline.png"><img src="docs/assets/en/card-sync-offline.png" width="100%" alt="Local-first, safe offline use, and optional sync" /></a></p>

Pure local-offline mode covers core multimodal reading, handwritten annotations, and local export, without cross-device cloud sync, live multi-user collaboration, or MCP. Whenever you need those capabilities, connect a self-hosted backend (locally or on a server) or Folven Cloud.

Before switching back to offline-only mode, Canvas checks which workspaces and attachments are already on your device and which still need downloading. Pull down the rest in one click, and Canvas verifies the complete local copy before disconnecting.

Export annotated PDF, PNG, SVG, Markdown with LaTeX math, or a portable `.inkos` ZIP archive. The `.inkos` extension is retained for compatibility with existing archives.

## How Folven Canvas Compares

| Capability | Folven Canvas | Familiar workflows |
| --- | --- | --- |
| Multimodal splits (PDF / video / web / block docs) | Study sources side by side or pop a panel onto another screen | Draw diagrams on an Excalidraw or tldraw whiteboard |
| Spatial coordinate anchors and hover source preview | Link to a spot on the original page and hover to see it | Organize and connect cards in Obsidian Canvas or Heptabase |
| Expandable PDF margins, high-refresh ink, and stroke replay | Work out a derivation beside the page and replay each stroke | Write on notebook pages or imported PDFs in Goodnotes |
| Three-layer isolation for original, collaborative, and AI ink | Give your original ink, collaborators, and AI separate layers | Edit together on a shared whiteboard or in a shared notebook |
| Cross-platform open source and portable open format | AGPL-3.0-only · Windows / Web / Android · `.inkos` | Open a whiteboard in the browser or keep notes in local Markdown files |

## Quick Start

### Windows Desktop

Get the Windows installer and double-click it to start writing or import a PDF offline. [GitHub Releases](https://github.com/jzhoucdt/folven-canvas/releases)

### Android (Build from Source During Beta)

The signed APK hasn’t been published during Public Beta. You can build and install the app from source. [Android build guide](docs/android-build-setup.md)

<details>
<summary>Build Web & Desktop from source (developers)</summary>

Use Node.js 22.13 or later in the 22.x series, 24.x, or 26+. The Windows Tauri desktop client also requires stable Rust with MSVC and Visual Studio C++ Build Tools.

```sh
git clone https://github.com/jzhoucdt/folven-canvas.git
cd folven-canvas
npm install
npm run dev
```

Open the Web address shown in the terminal. To launch the desktop client, run this from the repository root.

```sh
npm run tauri:dev
```

</details>

## Self-Hosting and Sync

### Docker Compose

Copy `.env.example` to `.env`, set the public port and authentication options, then build and start the Web app, Sync API, collaboration WebSocket, and MCP endpoint together:

```sh
docker compose up --build -d
```

Open `http://localhost:8000` (or the configured `PORT`). Data is stored in the persistent `inkos-data` volume. Authentication is required by default. The first account can initialize a new server even when `INKOS_SIGNUP_MODE=closed`. Create a user MCP token in **Settings → MCP Access Tokens** or through the authenticated `POST /api/mcp/tokens` endpoint, then configure the client to use `https://your-host.example.com/mcp` with `Authorization: Bearer <token>`. See the [MCP setup guide](docs/mcp-setup.md) for client examples.

### 1-Click AI Docker Self-Hosting Prompt

```text
Deploy Folven Canvas self-hosted sync and Web service from https://github.com/jzhoucdt/folven-canvas.
Clone the repository and inspect server/ and docs/MULTIDEVICE-SYNC.md, then check Docker and network setup.
Confirm the domain and port, database (SQLite or PostgreSQL), and storage (local volume or S3),
create a Docker Compose setup, start the service, and verify Web, Sync API, and /mcp access.
```

### Manual FastAPI Setup

FastAPI uses SQLite and local files by default, with support for PostgreSQL and S3-compatible object storage. Run these commands from the repository root and enter the server address in sync settings.

```sh
python -m pip install -r server/requirements.txt
python -m server.app
```

[Server source](server/) · [Multi-device sync notes](docs/MULTIDEVICE-SYNC.md)

## Also from Folven

We also build Folven Day, a local-first app for calendars, tasks, focus, and habits.<br>
The v1.0.0 general release includes 42 native MCP tools. [**Folven Day**](https://github.com/jzhoucdt/folven-day)

## Community and Acknowledgements

Thank you to everyone at LINUX DO who tried Canvas in their own study routine and told us where it got in the way. And thank you to the open-source maintainers whose work on ink, PDF rendering, math layout, and desktop tooling gave us something to build on.

[Acknowledgements](ACKNOWLEDGEMENTS.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

<p align="center">
    <a href="https://linux.do">
        <img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg%2bxml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" height="24" alt="LINUX DO" /></a>
</p>

## License and Copyright

Folven Canvas is released under the GNU Affero General Public License v3.0 only (**AGPL-3.0-only**). [License text](LICENSE)

Project operator · 折跃（南京）科技有限公司 (Zheyue (Nanjing) Technology Co., Ltd.)
