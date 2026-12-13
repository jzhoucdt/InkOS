#!/usr/bin/env python3
"""
并发读与大批量写压测（真实本地 HTTP：uvicorn + async httpx）。

覆盖两条 v0.2.6-B 验收线：
  1. 50 并发读：关键 GET 接口，每接口 N 个请求，记录 p50/p95/p99/mean/max，
     验收线 p95 ≤ 300 ms；
  2. 大批量写：
       - HTTP API 批量 500（协议上限 `OperationBatch.max_length = 500`）重复 M 次；
       - DAL 层直接 `Database.append_operations` 1000 ops 重复 M 次，测底层写入路径，
         验收线 ≤ 200 ms。
     说明：HTTP 单批 >500 会被 422 请求校验拒绝（协议/参数限制），不属于服务端性能问题；
     1000 ops 数字来自 DAL 层，不含 HTTP 序列化与网络栈。

口径：本机回环（127.0.0.1）真实 HTTP，单 worker uvicorn；数据库可用
`--database-url` 切到 PostgreSQL（与生产同构），默认落到临时 SQLite。
生产运行库是 PostgreSQL，SQLite 数字只作对照，不代表生产。

CLI:
  python scripts/perf/concurrency-bench.py --out bench/output/concurrency.json \
      --concurrency 50 --requests-per-endpoint 200 --write-batches 20
  python scripts/perf/concurrency-bench.py --database-url postgresql://inkos:bench@127.0.0.1:55432/inkos \
      --apply-migrations --out bench/output/concurrency-pg.json
"""
from __future__ import annotations

import argparse
import asyncio
import json
import platform
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from server.app.db import Database  # noqa: E402
from server.app.main import create_app  # noqa: E402

READ_ENDPOINTS = [
    ("GET /health", "/health"),
    ("GET /api/documents", "/api/documents"),
    ("GET /api/sync/bootstrap-metadata", "/api/sync/bootstrap-metadata"),
    ("GET /api/sync/ops", "/api/sync/ops?since=0&limit=1000"),
    ("GET /api/sync/workspace/{id}", "/api/sync/workspace/ws-bench"),
    ("GET /api/sync/workspace/{id}?mode=snapshot", "/api/sync/workspace/ws-bench?mode=snapshot"),
]


def percentile(samples: list[float], p: float) -> float:
    if not samples:
        return float("nan")
    ordered = sorted(samples)
    rank = (len(ordered) - 1) * p
    lo = int(rank)
    hi = min(len(ordered) - 1, lo + 1)
    if lo == hi:
        return ordered[lo]
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (rank - lo)


def summarize(samples: list[float], statuses: list[int], threshold_ms: float) -> dict[str, Any]:
    if not samples:
        return {"count": 0, "thresholdMs": threshold_ms, "pass": None}
    summary: dict[str, Any] = {
        "count": len(samples),
        "mean": round(statistics.mean(samples), 3),
        "p50": round(percentile(samples, 0.50), 3),
        "p95": round(percentile(samples, 0.95), 3),
        "p99": round(percentile(samples, 0.99), 3),
        "max": round(max(samples), 3),
        "min": round(min(samples), 3),
        "non2xx": [s for s in statuses if s // 100 != 2],
        "thresholdMs": threshold_ms,
        "pass": percentile(samples, 0.95) <= threshold_ms,
    }
    return summary


def make_stroke_op(index: int, workspace_id: str, batch_tag: str) -> dict[str, Any]:
    entity = f"stroke-{batch_tag}-{index}-{uuid.uuid4().hex[:8]}"
    return {
        "opId": uuid.uuid4().hex,
        "documentId": workspace_id,
        "collection": "strokes",
        "entityId": entity,
        "action": "put",
        "value": {
            "id": entity,
            "targetId": f"board:{workspace_id}",
            "layerId": "layer-base",
            "points": [{"x": 1, "y": 2, "pressure": 0.8, "timestamp": int(time.time() * 1000)}],
            "bbox": {"minX": 1, "minY": 2, "maxX": 2, "maxY": 3},
        },
        "timestamp": int(time.time() * 1000) - index,
    }


def seed(client: TestClient, workspace_id: str, seed_docs: int, seed_strokes: int) -> None:
    root_doc = {
        "id": workspace_id, "title": "bench-workspace", "kind": "board", "folderId": None,
        "tags": [], "starred": False, "pinned": False, "trashedAt": None, "pageCount": 0,
        "syncState": "synced", "lastOpenedAt": int(time.time() * 1000),
        "createdAt": int(time.time() * 1000), "updatedAt": int(time.time() * 1000),
    }
    client.put(f"/api/documents/{workspace_id}", json=root_doc)
    for i in range(seed_docs):
        child = {
            "id": f"doc-{i}", "title": f"child-{i}", "kind": "board",
            "parentWorkspaceId": workspace_id, "folderId": None, "tags": [],
            "starred": False, "pinned": False, "trashedAt": None, "pageCount": 0,
            "syncState": "synced", "lastOpenedAt": int(time.time() * 1000),
            "createdAt": int(time.time() * 1000), "updatedAt": int(time.time() * 1000),
        }
        client.put(f"/api/documents/doc-{i}", json=child)
    batch = [make_stroke_op(i, workspace_id, "seed") for i in range(seed_strokes)]
    # 协议上限 OperationBatch.max_length = 500，seed 必须分批，否则整批 422 被拒。
    for start in range(0, len(batch), 500):
        client.post("/api/sync/ops", json={"operations": batch[start:start + 500]})


def apply_migrations(url: str, directory: Path) -> list[str]:
    """按生产同构顺序应用 server/migrations/*.sql，返回已执行文件列表。"""
    import psycopg

    applied: list[str] = []
    files = sorted(directory.glob("*.sql"))
    if not files:
        return applied
    with psycopg.connect(url, autocommit=True) as conn:
        for path in files:
            raw = path.read_text(encoding="utf-8")
            for chunk in raw.split(";"):
                body = "\n".join(
                    line for line in chunk.splitlines() if not line.strip().startswith("--")
                ).strip()
                if body:
                    conn.execute(body)
            applied.append(path.name)
    return applied


async def bench_reads(client: httpx.AsyncClient, concurrency: int, requests_per: int) -> list[dict[str, Any]]:
    semaphore = asyncio.Semaphore(concurrency)
    results: list[dict[str, Any]] = []

    async def one(label: str, path: str) -> tuple[float, int]:
        async with semaphore:
            start = time.perf_counter_ns()
            try:
                resp = await client.get(path)
                code = resp.status_code
            except httpx.HTTPError:
                code = 0  # 超时/连接错误，单独计数，不混入时延分位
            return (time.perf_counter_ns() - start) / 1e6, code

    for label, path in READ_ENDPOINTS:
        tasks = [one(label, path) for _ in range(requests_per)]
        pairs = await asyncio.gather(*tasks)
        ok = [p[0] for p in pairs if p[1] // 100 == 2]
        bad = [p[1] for p in pairs if p[1] // 100 != 2]
        summary = summarize(ok, [200] * len(ok), 300.0)
        summary["count"] = len(pairs)
        summary["errorCount"] = len(bad)
        summary["non2xx"] = bad
        summary["pass"] = summary.get("pass") is True and not bad
        summary["note"] = "时延分位只统计 2xx；0 = 超时/连接错误，单独计入 errorCount"
        results.append({"name": label, "path": path, **summary})
    return results


async def bench_http_write(client: httpx.AsyncClient, workspace_id: str, batches: int, batch_size: int) -> dict[str, Any]:
    samples: list[float] = []
    statuses: list[int] = []
    for i in range(batches):
        ops = [make_stroke_op(j, workspace_id, f"http{i}") for j in range(batch_size)]
        start = time.perf_counter_ns()
        resp = await client.post("/api/sync/ops", json={"operations": ops})
        samples.append((time.perf_counter_ns() - start) / 1e6)
        statuses.append(resp.status_code)
    return {"batchSize": batch_size, "batches": batches, **summarize(samples, statuses, 200.0)}


async def bench_dal_write(db: Database, workspace_id: str, batches: int, batch_size: int) -> dict[str, Any]:
    samples: list[float] = []
    loop = asyncio.get_running_loop()

    def one_batch(tag: str) -> None:
        ops = [make_stroke_op(j, workspace_id, tag) for j in range(batch_size)]
        start = time.perf_counter_ns()
        db.append_operations("local", ops)
        samples.append((time.perf_counter_ns() - start) / 1e6)

    for i in range(batches):
        await loop.run_in_executor(None, one_batch, f"dal{i}")
    return {
        "batchSize": batch_size, "batches": batches, "layer": "DAL (Database.append_operations, 无 HTTP/网络)",
        **summarize(samples, [200] * batches, 200.0),
    }


def git_head() -> str | None:
    try:
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except Exception:
        return None


async def main_async(args: argparse.Namespace) -> dict[str, Any]:
    workspace_id = "ws-bench"
    serial: list[dict[str, Any]] = []
    migrations: list[str] = []
    if args.database_url:
        db = Database(args.database_url)
        db.initialize()
        if args.apply_migrations:
            migrations = apply_migrations(args.database_url, REPO_ROOT / args.migrations_dir)
        backend = "postgresql"
    else:
        tmp_dir = tempfile.mkdtemp(prefix="inkos-conc-")
        db_path = Path(tmp_dir) / "conc.sqlite3"
        db = Database(f"sqlite:///{db_path}")
        backend = "sqlite"
    app = create_app(db)
    workspace_id_meta = {"database": backend, "migrationsApplied": migrations}

    with TestClient(app) as client:
        if not args.skip_seed:
            seed(client, workspace_id, args.seed_docs, args.seed_strokes)

    config = uvicorn.Config(app, host="127.0.0.1", port=args.port, log_level="warning", lifespan="on")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{args.port}", timeout=args.request_timeout) as client:
            # 就绪探测：等待 uvicorn 监听并返回 200
            for _ in range(100):
                try:
                    if (await client.get("/health")).status_code == 200:
                        break
                except httpx.TransportError:
                    await asyncio.sleep(0.1)
            else:
                raise RuntimeError("uvicorn 启动超时")
            # 预热：先触发一次折叠并落 bundle 快照，后续 ?mode=snapshot 读快照命中，
            # 度量快照先行路径，避免与首冷折叠混在同一批并发里。预热是 setup，不算入测量。
            try:
                await client.get(f"/api/sync/workspace/{workspace_id}?mode=snapshot", timeout=120.0)
            except httpx.HTTPError:
                pass
            reads = await bench_reads(client, args.concurrency, args.requests_per_endpoint)
            if args.serial_probe:
                serial = await bench_reads(client, 1, args.serial_requests)
            http_write = await bench_http_write(client, workspace_id, args.write_batches, args.http_batch_size)
        dal_write = await bench_dal_write(db, workspace_id, args.write_batches, args.dal_batch_size)
    finally:
        server.should_exit = True
        thread.join(timeout=10)

    return {
        "reads": reads,
        "serialReads": serial if args.serial_probe else [],
        "writes": {"httpApi": http_write, "dal": dal_write},
        **workspace_id_meta,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="bench/output/concurrency.json")
    parser.add_argument("--port", type=int, default=8931)
    parser.add_argument("--concurrency", type=int, default=50)
    parser.add_argument("--requests-per-endpoint", type=int, default=200)
    parser.add_argument("--write-batches", type=int, default=20)
    parser.add_argument("--http-batch-size", type=int, default=500)
    parser.add_argument("--dal-batch-size", type=int, default=1000)
    parser.add_argument("--seed-docs", type=int, default=200)
    parser.add_argument("--seed-strokes", type=int, default=5000)
    parser.add_argument("--database-url", default=None,
                        help="postgresql://... 切到 PG（与生产同构）；缺省用临时 SQLite")
    parser.add_argument("--apply-migrations", action="store_true",
                        help="把 server/migrations/*.sql 应用到 --database-url 指向的 PG")
    parser.add_argument("--migrations-dir", default="server/migrations")
    parser.add_argument("--request-timeout", type=float, default=10.0,
                        help="单请求超时秒数；超时计入 errorCount，不混入时延分位")
    parser.add_argument("--serial-probe", action="store_true",
                        help="额外跑一遍并发 1 的串行探针，用于区分服务器排队与查询本身")
    parser.add_argument("--serial-requests", type=int, default=20)
    parser.add_argument("--skip-seed", action="store_true", help="复用已有数据，不重复灌数据")
    args = parser.parse_args()

    body = asyncio.run(main_async(args))

    report = {
        "meta": {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "commit": git_head(),
            "python": platform.python_version(),
            "platform": platform.platform(),
            "database": body.get("database", "sqlite"),
            "migrationsApplied": body.get("migrationsApplied", []),
            "transport": "真实本地回环 HTTP (uvicorn + async httpx, 单 worker)",
        },
        "methodology": {
            "readThresholdMs": 300.0,
            "writeThresholdMs": 200.0,
            "concurrency": args.concurrency,
            "requestsPerEndpoint": args.requests_per_endpoint,
            "requestTimeoutSec": args.request_timeout,
            "serialProbeRequests": args.serial_requests if args.serial_probe else 0,
            "writeBatches": args.write_batches,
            "note": "HTTP 单批 >500 被协议校验拒绝（OperationBatch.max_length=500）；1000 ops 为 DAL 层计时，不含 HTTP/网络。",
        },
        **body,
    }

    out_path = REPO_ROOT / args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"concurrency bench -> {out_path}")
    for ep in report["reads"]:
        print(f"  {ep['name']}: p50={ep['p50']}ms p95={ep['p95']}ms p99={ep['p99']}ms err={ep['errorCount']} pass={ep['pass']}")
    for ep in report.get("serialReads", []):
        print(f"  [serial] {ep['name']}: p50={ep['p50']}ms p95={ep['p95']}ms err={ep['errorCount']}")
    w = report["writes"]
    print(f"  HTTP 批 {w['httpApi']['batchSize']}: p95={w['httpApi']['p95']}ms pass={w['httpApi']['pass']}")
    print(f"  DAL 批 {w['dal']['batchSize']}: p95={w['dal']['p95']}ms pass={w['dal']['pass']}")


if __name__ == "__main__":
    main()
