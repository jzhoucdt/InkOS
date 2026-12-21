# Folven Canvas Branding Unification & Frozen Contracts

This document tracks the phased **Expand → Migrate → Contract** branding unification from legacy `InkOS` / `DailyOS` identifiers to **Folven Canvas** across `jzhoucdt/folven-canvas`, and explicitly lists contracts that are **frozen** to prevent data loss or companion-app regressions.

---

## 1. Frozen Persistent, Crypto, Bundle & Cross-Suite Contracts (DO NOT RENAME)

The following identifiers are bound to persisted user data, cryptographic key derivation, OS installer upgrade identity, archive formats, or companion-app (`folven-day`) schemas. **They MUST NOT be renamed in place:**

| Area | Frozen Identifier(s) | Location | Why Frozen |
| --- | --- | --- | --- |
| **Browser IndexedDB** | `InkOSDB`, `InkOSGuest-*` | `src/db/inkDb.ts` | Renaming orphans existing local notebooks, strokes, and cached blobs on upgrade. |
| **Integration Crypto** | `inkos-integration-aesgcm-v1:`, `inkos-integration-hmac-v1:` | `server/app/integrations/crypto.py` | Key derivation domain separators for AES-GCM ciphertexts (`v1:`) and HMAC tokens; direct renaming breaks decryption of stored integration credentials. Requires a versioned `v2:` envelope reader before any future rotation. |
| **OS Bundle Identifier** | `org.inkos.app` | `src-tauri/tauri.conf.json`, `src-tauri/tauri.android.conf.json` | Preserves OS app-data directories, Windows NSIS in-place upgrade paths, and Android package identity. |
| **Backup Archive Format** | `.inkos` archive extension & manifest | `src/export/backupFormat.ts` | Preserves user backup import/export compatibility across releases. |
| **Cross-Suite Folven Day Contracts** | `dailyos:` actor prefixes, `dailyos_profiles` table, `inkos_used_bytes` field | `server/app/cloud_storage_db.py`, `server/app/access_guard.py`, `server/app/main.py` | Shared quota, account purge, and profile contracts with `jzhoucdt/folven-day`; cannot be renamed without a coordinated cross-repo release. |
| **Default Storage Key Prefix & SQLite Filename** | `inkos` / `dev/inkos` default prefix, `.data/inkos.sqlite3` | `server/app/storage/base.py`, `server/app/db.py` | Preserves existing object-storage keys and default SQLite database locations on self-hosted upgrades. |

---

## 2. Phase 1: Category A Safe Internal Identifiers (Completed)

Safe internal names that do not affect stored data or external wire compatibility have been unified to Folven Canvas:

- **Package & Crate Manifests**: `package.json` (`"name": "folven-canvas"`), `src-tauri/Cargo.toml` (`name = "folven-canvas"`, `lib.name = "folven_canvas_lib"`).
- **UI & Window Chrome**: `src-tauri/tauri.conf.json` (`productName: "Folven Canvas"`, window `title: "Folven Canvas"`), `src-tauri/tauri.android.conf.json` (`title: "Folven Canvas"`), tray menu & tooltip in `src-tauri/src/lib.rs`, FastAPI title `"Folven Canvas Sync"` in `server/app/main.py`.
- **Internal CSS & Style Hrefs**: `.cloud-storage-folven-canvas` (`src/components/cloudStorageManager.css`, `CloudStorageManager.tsx`), `folven-canvas-companion-chrome`, `folven-canvas-layer-panel`.
- **Internal DOM & Tauri Events**: `folven-canvas:request-offline-detach`, `folven-canvas:request-account-logout`, `folven-canvas:sync-diagnostic`, `folven-canvas://tray-sync`, `folven-canvas://updater-progress`, `folven-canvas://deep-link`.

---

## 3. Phase 2: Expand Dual-Read Compatibility (Active)

During the Expand compatibility window, both new `Folven` names and legacy `InkOS` names are accepted simultaneously. **Do not remove legacy fallbacks until at least one full release cycle after deprecation warnings have shipped.**

### 3.1 Environment Variables (`FOLVEN_*` primary → `INKOS_*` fallback)
Implemented via shared helpers in `server/app/env.py` and `mcp/env.py` (and `src-tauri/src/ocr_sidecar.rs` for desktop sidecar):

- Every `FOLVEN_<SUFFIX>` variable is read first.
- If unset/empty, `INKOS_<SUFFIX>` is read as a fallback and emits a one-time deprecation warning (`Environment variable INKOS_<SUFFIX> is deprecated; please migrate to FOLVEN_<SUFFIX>`).
- Applies across `server/app/` (`REQUIRE_AUTH`, `SIGNUP_MODE`, `DATA_DIR`, `DB_PATH`, `BLOB_DIR`, `SNAPSHOT_DIR`, `STATIC_DIR`, `UVICORN_WORKERS`, `DB_POOL_SIZE`, `MAX_SEATS`, `CANONICAL_ORIGIN`, `ALLOWED_ORIGINS`, `AUTH_RATE_LIMIT`, `OCR_SECRET`, `OCR_OWNER_EXEMPT`, `OCR_PREWARM`, `OCR_RATE_LIMIT_PER_MIN`, `INTEGRATION_SECRET`, `ACCESS_CACHE_TTL_SECONDS`, `DEFAULT_STORAGE_QUOTA_BYTES`, `MAX_FILE_BYTES`, `DEFAULT_MAX_FILE_BYTES`, `MEDIA_GC_GRACE_HOURS`, `TRASH_RETENTION_DAYS`, `ALLOW_PUBLIC_ANON_SHARE`, `SHARE_SIGNED_URL_TTL_SECONDS`, `SHARE_BUNDLE_CACHE_BYTES`, `SHARE_BUNDLE_MAX_RAW_BYTES`, `PPTX_*`, `OCR_UPSTREAM_URL`, `UPSTREAM_OCR_URL`, `UPSTREAM_OCR_SECRET`, `COMPUTE_*`, `CLOUD_*`, `LOCAL_GPU_*`, `MEDIA_STORAGE_*`, `S3_*`, `ENV`, `STORAGE_KEY_PREFIX`, `SERVER_VERSION`) and `mcp/` (`MCP_DB_PATH`, `MCP_STATEMENT_TIMEOUT_MS`, `MCP_TOKEN`, `MCP_OWNER`, `MCP_TRUST_ACTOR_HEADER`, `BLOB_DIR`).

### 3.2 HTTP Headers (`X-Folven-*` primary ↔ `X-InkOS-*` fallback)
Implemented via `server/app/headers.py`, `mcp/ink_mcp_http.py`, and `src/sync/headers.ts`:

| Primary Header | Legacy Fallback Header | Direction & Usage |
| --- | --- | --- |
| `X-Folven-OCR-Secret` | `X-InkOS-OCR-Secret` | Request header (CORS `allow_headers` + OCR/PPTX auth) |
| `X-Folven-Share-Token` | `X-InkOS-Share-Token` | Request header (CORS `allow_headers` + share room/blob auth) |
| `X-Folven-Share-Session` | `X-InkOS-Share-Session` | Request header (CORS `allow_headers` + unlocked share sessions) |
| `X-Folven-Converter` | `X-InkOS-Converter` | Response header (CORS `expose_headers` + PPTX converter backend) |
| `X-Folven-Error-Code` | `X-InkOS-Error-Code` | Response header (CORS `expose_headers` + structured error codes) |
| `X-Folven-Actor` | `X-InkOS-Actor` | MCP delegated actor header |
| `X-Folven-Actor-Role` | `X-InkOS-Actor-Role` | MCP delegated actor role header |
| `X-Folven-Scopes` | `X-InkOS-Scopes` | MCP delegated scopes header |

### 3.3 Deep-Link Schemes (`folven-canvas://` ↔ `inkos://`)
- **Desktop Rust (`src-tauri/src/deep_link.rs`)**: Parses and extracts both `folven-canvas://` and `inkos://` URIs (`s/`, `w/`, `open?url=`, `auth/callback`).
- **Windows NSIS (`src-tauri/nsis/hooks.nsh`) & Android (`src-tauri/tauri.android.conf.json`)**: Registers both `folven-canvas` and `inkos` URL schemes.
- **Frontend (`src/runtime/deepLink.ts`, `src/auth/oidcClient.ts`) & OIDC Server (`server/app/auth/oidc.py`)**: Accept both `folven-canvas://` and `inkos://` routes and OIDC desktop callbacks (`folven-canvas://auth/callback`, `inkos://auth/callback`).

---

## 4. Phase 3: Contract (Future Release)

Removal of `INKOS_*` env var fallbacks, `X-InkOS-*` headers, and `inkos://` deep links must wait at least one full release cycle after Phase 2 deprecation warnings ship and operators have migrated their deployment configs and OIDC redirect URIs.
