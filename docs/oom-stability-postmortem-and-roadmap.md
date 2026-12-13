# InkOS Memory Stability Postmortem, Fix Record & Follow-Up Roadmap

This document records the root causes, engineering fixes, browser memory verification benchmarks, and phased follow-up roadmap for the multi-gigabyte browser memory (OOM) and IndexedDB stability campaign spanning `v0.2.0` through the `v0.2.2` OOM hotfix.

---

## 1. Detailed Fix Record (`v0.2.0` → `v0.2.2` OOM Hotfix)

### 1.1 `v0.2.0` → `v0.2.1`: Startup Indexing, Legacy Queue Upgrade & Stroke Commit

1. **Disabled Eager Full-Library PDF Text Indexing at Boot** (`32a153a`):
   - Eliminated eager startup PDF text extraction across unopened documents, preventing multi-GB memory growth before the user opened a reader.
2. **GPU Hover, O(1) Stroke Commit & Queue Self-Heal** (`0b20acf`):
   - Reduced stroke commit work to O(1) incremental updates, moved hover styling onto composited layers, and added queue overflow guards (`MAX_PENDING_SYNC_OPS = 10,000`) plus FTS/backend/MCP hardening.
3. **Instant Legacy Queue Drop via Dexie `v6.1` / `v8` (`syncOpsV2`) Migration** (`307e7ba`):
   - Databases upgraded from Dexie `v6` with hundreds of thousands of legacy `syncOps` rows previously timed out or OOM'd while building the new `[collection+entityId]` compound index inside `onupgradeneeded`.
   - Introduced a clean physical store replacement (`syncOps: null` + fresh `syncOpsV2` aliased as `db.syncOps`) while marking endpoints `seeded: false`, making schema upgrade finish in `< 50 ms` without data loss.
4. **Stroke-Flush Race, 2 MB Byte-Budget Sync Pagination & Timeout Removal** (`85e73dd`):
   - Eliminated a race where rapid strokes could be dropped during `flushPersistence`.
   - Added 2 MB UTF-8 byte-budget pagination on `/api/sync/ops` and removed artificial total-request hard timeouts (`timeoutMs = null`) on large sync pulls/pushes so slow networks do not fail mid-transfer.

### 1.2 `v0.2.2`: Metadata-First Lazy Loading, LRU Eviction & `transcription.strokeIds` O(N²) Bloat

- **Root Cause (`transcription.strokeIds`)**: Legacy handwriting OCR wrote an array of every member `strokeId` in a cluster onto *every* stroke in that cluster. On dense multi-thousand-stroke boards, this produced $O(N^2)$ payload bloat (up to `376.8 KB` per individual stroke — ~9,600 UUID strings repeated per row).
- **Fix (`f4c0f8c`)**: Replaced `strokeIds` with compact constant-size fingerprints (`strokeCount` + 64-bit `strokeHash`), added metadata-first lazy workspace loading with LRU workspace eviction, and stripped legacy `strokeIds` on newly written/synced strokes and server responses.

### 1.3 `v0.2.2` Live OOM Hotfix (This Release): Eliminating Residual Multi-GB IndexedDB & Canvas Allocators

Even after `v0.2.2`, existing long-lived IndexedDB profiles still contained gigabytes of historical bloated records on disk. Telemetry from a real heavy profile (124 documents including 99 child PDFs, 13,228 strokes up to `376.8 KB` each totaling ~2.5–3.0 GB raw, 7 `workspaceSnapshots` rows totaling `1.67 GB` raw with up to `300.4 MB` per row, and 5,521 pending `syncOpsV2` rows totaling ~`560 MB` raw) exposed **four compounding allocators** that exhausted Chrome's renderer heap within ~20–35 seconds of opening a large workspace:

1. **Unstripped `.toArray()` Fan-Out on `strokes`** (`src/db/workspaceContent.ts`, `src/store/useInkStore.ts`, `src/db/workspaceIndex.ts`, `src/store/spatialLinkPreview.ts`, `src/store/timeMachine.ts`):
   - `readTargetRows()` issued up to `1,164` concurrent `.toArray()` promises (for ~97 child PDFs across 4 tables) and materialized the entire unstripped `strokes` array in V8 RAM *before* `.map(stripLegacyTranscriptionStrokeIds)` ran.
   - **Fix**: Replaced unbounded `Promise.all(.toArray())` with deduplicated scope queries, `anyOf` for exact targets, bounded prefix concurrency (`12`), and cursor streaming via `.each()`, stripping `transcription.strokeIds` (while backfilling `strokeCount`/`strokeHash` for FTS compatibility) **inside `.each()`** before inserting into the result map. Converted all remaining non-test `strokes...toArray()` reads to streaming `.each()`.
2. **Multi-GB `workspaceSnapshots` Deserialization on Boot, Sync & Prune** (`src/store/timeMachine.ts`, `src/store/snapshotMedia.ts`, `src/store/library.ts`):
   - `pruneAllWorkspaceSnapshots()` previously scanned all snapshot payloads via `.each()`. Furthermore, replacing it with `where('kind').notEqual('manual').count()` triggered a subtle Dexie 4 trap: `notEqual()` is not a `PlainKeyRange`, causing Dexie's `.count()` to fall back to `openCursor()` and deserialize all `1.67 GB` of snapshot payloads just to increment a counter.
   - `syncWorkspaceDiskSnapshots()` also scanned all local rows via `.each()` and called `.get(id)` for every remote snapshot ID even when already present locally, deserializing `300 MB` rows repeatedly.
   - Permanent workspace deletion (`library.ts:deleteForever`) called `toArray()` / `bulkGet()` over all snapshots of a deleted workspace simultaneously.
   - **Fix**:
     - `pruneAllWorkspaceSnapshots()` now computes `nonManualCount = count() - where('kind').equals('manual').count()` using two `PlainKeyRange` index-only counts (`0` payload bytes, `< 1 ms`, verified with a Dexie `core.openCursor` spy).
     - Introduced a lightweight `kv`-backed snapshot metadata cache (`snapshot-meta:<id>`) with zero heavy `onupgradeneeded` migration.
     - `syncWorkspaceDiskSnapshots()` uses index-only `.primaryKeys()` to skip both already-synced remote IDs and local-only `auto` snapshots (`where('kind').equals('auto').primaryKeys()`), reading **0 bytes** of local auto-snapshots during cloud sync. Any unsynced local manual/safety snapshot read one-at-a-time is stripped of legacy `strokeIds` and rewritten compactly before upload.
     - `captureAutomatically` checks the 3-minute interval via index-only `createdAt` + `workspaceId` `.primaryKeys()`.
     - `deleteForever` deletes snapshots via `removeWorkspaceSnapshotIds` (index-only for `auto` rows, no `bulkGet` of full payloads).
     - `collectSnapshotMediaGarbage()` exits immediately via `primaryKeys()` when no snapshot media blobs exist, and walks snapshots one-at-a-time if GC is needed.
     - Capture, load/preview, and restore paths all strip legacy `transcription.strokeIds`.
3. **Unstripped `syncOpsV2` Retention & Re-Injection** (`src/sync/legacySyncPayload.ts`, `src/sync/pendingSyncOps.ts`, `src/sync/syncClient.ts`, `src/sync/workspaceSync.ts`, `src/sync/collabBridge.ts`, `src/store/popoutInkCheckpoint.ts`):
   - Owner collaboration room auto-join (`collabBridge`) and sync compaction/push previously retained thousands of unstripped `syncOpsV2` rows concurrently with workspace hydration.
   - **Fix**: Stripped legacy `strokeIds` inside `.each()` of `readLatestPendingSyncOps`, `forEachPendingSyncOps`, and `syncOps` cursors before accumulating winners; stripped at every write/replay entry point (`createSyncOperation`, `putCoalescedSyncOps`, `seedEndpoint`, `collabBridge`, `popoutInkCheckpoint`, `timeMachine`); added a `1.5 MiB` UTF-8 byte budget alongside the 75-op cap in `pushPendingOps`; replaced `collabBridge` / `roomP2pTransfer` concurrent media `.toArray()` fan-out with bounded streaming reads.
4. **Silent, Sync-Isolated Background On-Disk Slimming** (`src/db/legacyStrokeCleanup.ts`):
   - Added a per-`InkOSDB` (`WeakMap`) idle background cleaner triggered both on discovery (recording primary-key IDs only, never stroke objects) and via a one-time post-boot idle key-range sweep (`where(':id').above(lastKey).limit(32)`).
   - Re-reads live rows inside short `rw` transactions (`bulkGet` → strip `strokeIds` + backfill `strokeCount`/`strokeHash` → `bulkPut`), preserving `createdAt`, `updatedAt`, geometry, `bbox`, and OCR text losslessly, never resurrecting deleted rows, and creating **zero** new `syncOps`, version writes, or multi-window broadcasts.
   - Defers initial writes (`3–5 s`) and yields between 32-row slices so initial hydration and sync run without IndexedDB write-lock contention. Marks completion in `kv` (`maintenance:legacy-stroke-ids-cleaned:v1`) once both tables are clean.
5. **Tier-1 Canvas, Camera, Cover & PDF Safety Guards** (`src/canvas/InkCanvas.tsx`, `src/canvas/tileCache.ts`, `src/canvas/paperRenderer.ts`, `src/components/StudyWorkspaceView.tsx`, `src/canvas/clipboard.ts`, `src/App.tsx`, `src/pdf/PdfPageFrame.tsx`, `src/pdf/PdfWorkspace.tsx`, `src/export/pdfExport.ts`):
   - Clamped restored camera `zoom` (`[0.1, 5]`) and finite world coordinates on mount; added hard visible-tile/loop caps and float-precision `next === current` termination guards in `InkTileCache` and `paperRenderer` so extreme restored camera state (e.g., `zoom: 0.0001` or `cameraX: -5e18`) cannot allocate hundreds of millions of tile records or spin infinitely.
   - Serialized `useBoardCover` capture and bounded concurrent image/clip decoding (`clipboard.ts`) plus aggregate mounted canvas backing-store pixel budgets (`InkCanvas.tsx`).
   - Applied the PDF raster pixel cap to PDF virtual-note pages (`PdfPageFrame.tsx`) and avoided unnecessary duplicate source `ArrayBuffer` retention when opening PDFs.

---

## 2. Chrome CDP Verification Benchmarks (BEFORE vs AFTER)

Measured in real Headless Chrome (`--headless=new`) via CDP (`Performance.getMetrics`, `HeapProfiler.startSampling`) and Windows OS process memory counters (`WorkingSet64`, `PrivateMemorySize64`) against a **bit-for-bit identical pre-seeded `2,860.08 MiB` IndexedDB v80 profile**:

- **Fixture shape**: 122 documents (root board workspace + 97 child PDFs + 24 other docs), `3,600` strokes (`840.20 MiB` raw, `6,200` legacy `strokeIds` per stroke ≈ `245 KB/stroke`), `3,600` unstripped `syncOpsV2` rows (`385.78 MiB` raw), `7` bloated auto `workspaceSnapshots` (`1,634.04 MiB` raw, `~233 MiB` each, 5 mirrored remotely), active owner share WebSocket (`welcome`), and cloud sync enabled (`cursor: 41081`, `seeded: true`).

| Metric | BEFORE (`v0.2.2`, `f4c0f8c`) | AFTER (This Hotfix) | Delta |
| --- | ---: | ---: | ---: |
| **Peak V8 `JSHeapUsedSize`** | `2,428.60 MiB` | **`114.10 MiB`** | **-95.3% (21.3× lower)** |
| **Peak V8 `JSHeapTotalSize`** | `2,464.75 MiB` | **`152.50 MiB`** | **-93.8% (16.2× lower)** |
| **Peak Renderer `WorkingSet64`** | `3,916.11 MiB` | **`579.82 MiB`** | **-85.2% (6.8× lower)** |
| **Peak Renderer `PrivateMemorySize64`** | `3,820.74 MiB` | **`476.07 MiB`** | **-87.5% (8.0× lower)** |
| **Peak Chrome Tree `WorkingSet64`** | `4,291.53 MiB` | **`931.18 MiB`** | **-78.3% (4.6× lower)** |
| **Peak Chrome Tree `PrivateMemorySize64`** | `4,169.24 MiB` | **`806.36 MiB`** | **-80.7% (5.2× lower)** |
| **Steady-State V8 Heap (end of run)** | `1,181.43 MiB` (35 s) | **`113.20 MiB`** (40 s) | **-90.4% (10.4× lower)** |
| **Top Dexie IDB Allocator (`HeapProfiler`)** | `1,343.01 MiB` | **`60.13 MiB`** | **-95.5% (22.3× lower)** |
| **Console / Runtime Errors** | `0` (near 4 GiB V8 cage) | **`0`** (all sync & WS milestones passed) | Clean |
| **Wire `POST /api/sync/ops` `strokeIds`** | `0` (after 18 s stall) | **`0` across 5 batches (375 ops)** | Clean |
| **On-Disk Background Slimming (first 14 s post-hydrate)** | None (`840.20 MiB` unchanged) | **`672 / 3,600` strokes slimmed (`-155 MiB` freed), lossless** | Active |

### Automated Test Gate

- **Vitest**: `89 / 89` test files, `1,267 / 1,267` tests passed (including new regression suite `src/db/__tests__/oomAndLegacyCleanup.test.ts` covering streaming hydration without `strokes.toArray()`, lossless sync-isolated disk slimming, zero-`openCursor` snapshot pruning & cloud sync, anti-re-injection across all sync/checkpoint entry points, and extreme camera/paper bounds).
- **TypeScript & Production Bundle**: `tsc --noEmit && vite build` passed with zero errors.

---

## 3. Phased Follow-Up Development Roadmap

### Phase 1 — Immediate (`v0.2.3` Stability & Full-Stack Performance Closure)

1. **Server & Database Hardening**:
   - Prevent HTTP, share room, and MCP write paths from re-injecting legacy `strokeIds`.
   - Stream `GET /api/sync/ops` with named PostgreSQL cursors / `fetchmany` so the 2 MB byte budget bounds server memory *before* materializing rows.
   - Optimize `GET /api/sync/workspace/{id}` and `POST /api/shares` using PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` findings (narrow parent-workspace metadata lookup, database-side winner selection or projection, shorter `sync_sequence` lock hold time, narrow snapshot indexes, and bounded single-request memory for snapshot/render/conversion endpoints).
   - Run a backed-up, lossless server-side migration to strip historical `transcription.strokeIds` from the `operations` table.
2. **Remaining Frontend P1 Audit Items**:
   - Targeted per-target refresh after remote collaboration batches (avoiding full-library metadata reloads on pure ink updates).
   - Collab outbound backpressure & ACK/reconnect continuation hardening.
   - Multi-pane high-DPR PDF raster pool concurrency cap and coalesced scroll reading-state updates.
3. **Full-Stack Stress Report & Desktop `v0.2.3` Release**:
   - Re-verify end-to-end latency, memory, and sync throughput across Web + Desktop, then cut the signed `v0.2.3` desktop installer.

### Phase 2 — Short-Term (Daily-Driver Hardening & Polish)

- **Canvas Rendering & Editing**:
  - Avoid full committed-stroke rescans during long active strokes on a fixed viewport; composite active ink cleanly over static tiles.
  - Incremental hit-tested eraser preview & commit updates; avoid restarting sibling OCR clusters when one cluster writes back.
- **FTS & Search**:
  - Preserve exact top-K ranking while bounding wide-prefix candidate scans.
- **Canvas Hygiene Tooling**:
  - Optional layer/timestamp inspection and non-destructive cleanup helpers for boards that accumulated duplicate or overlapping layers across earlier sync versions.
- **Resource Lifecycle**:
  - Cancel stale geometry worker requests, thumbnail jobs, and export canvases on unmount or rapid zoom changes.

### Phase 3 — Next Feature Phase (Resume Only After `v0.2.3` Stability Gate Passes)

- Mind Map / Outline view integration with spatial canvas nodes.
- Multi-account / OIDC authentication polish.
- AI Sidebar & upgraded handwriting/math OCR workflows.
- Math Notes 2.0 (symbolic evaluation & interactive formula editing).
