# Contributing to Folven Canvas

Thank you for your interest in contributing to **Folven Canvas (素幅)**.

## Development setup

Use Node 22+, Python 3.12+, and a stable Rust toolchain (for the Tauri desktop shell). From the repository root, run the checks that correspond to your changes:

```sh
# Frontend (TypeScript, Biome, Vitest)
npm ci
npm run lint
npm test
```

```sh
# Backend & MCP (Ruff, pytest)
python -m pip install -r server/requirements.txt -r mcp/requirements.txt -r mcp/requirements-http.txt ruff
ruff check server/app mcp sidecar
pytest server/tests
(cd mcp && pytest tests)
```

```sh
# Desktop shell (Clippy, cargo test)
cd src-tauri
cargo clippy --all-targets -- -D warnings
cargo test
```

## Pull requests

- Keep changes focused on a single topic and describe both the behavior change and how you tested it.
- Link a related issue when available, and add regression tests for bug fixes or behavior changes.
- Include only code and assets that you have the legal right to contribute.

## Contributor License Agreement (CLA)

All contributors are required to sign the [Contributor License Agreement (CLA)](CLA.md) before their first Pull Request can be merged. You retain copyright to your original contributions while granting **Zheyue (Nanjing) Technology Co., Ltd.** (折跃（南京）科技有限公司) the license rights needed to maintain and distribute the project.

When you open your first Pull Request, the **CLA Assistant** bot will leave a comment guiding you to sign electronically by replying:

```text
I have read the CLA Document and I hereby sign the CLA
```

Folven Canvas is licensed under **GNU AGPL-3.0-only**. [License](LICENSE) · [CLA](CLA.md) · [Trademark policy](TRADEMARKS.md)
