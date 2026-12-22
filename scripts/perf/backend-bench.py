#!/usr/bin/env python3
"""
后端性能基准（SQLite 环境，进程内 TestClient）。

采集：
  - 关键接口 p50 / p95 / 平均 / 最大耗时；
  - 进程 RSS 增量（平台支持时）；
  - 慢请求清单（默认阈值 200 ms）。

说明：
  - 本脚本只读取/调用公开 API，不改 `server/app/` 产品实现；
  - PostgreSQL 环境不在本脚本覆盖范围；PG 基准见 `pg_perf_bench.py`；
  - 进程内 TestClient 不含真实网络栈，测得的是“应用 + SQLite”处理成本，
    用于跨版本相对对比。

CLI:
  python scripts/perf/backend-bench.py --out bench/results/backend-baseline.json \
      --iterations 20 --warmup 5 --seed-docs 200 --seed-strokes 5000
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import statistics
import subprocess
import tempfile
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

try:  # resource 模块在 Windows 上不存在
    import resource  # type: ignore
    _HAS_RESOURCE = True
except ImportError:  # pragma: no cover
    _HAS_RESOURCE = False

from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[2]
import sys  # noqa: E402

sys.path.insert(0, str(REPO_ROOT))

from server.app.db import Database  # noqa: E402
from server.app.main import create_app  # noqa: E402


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


def summarize(samples: list[float]) -> dict[str, Any]:
    if not samples:
        return {"count": 0, "mean": None, "p50": None, "p95": None, "max": None}
    return {
        "count": len(samples),
        "mean": round(statistics.mean(samples), 3),
        "p50": round(percentile(samples, 0.50), 3),
        "p95": round(percentile(samples, 0.95), 3),
        "max": round(max(samples), 3),
    }


def git_head() -> str | None:
    try:
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except Exception:
        return None


def make_stroke_op(index: int, workspace_id: str) -> dict[str, Any]:
    entity = f"stroke-{index}"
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
        "id": workspace_id,
        "title": "bench-workspace",
        "kind": "board",
        "folderId": None,
        "tags": [],
        "starred": False,
        "pinned": False,
        "trashedAt": None,
        "pageCount": 0,
        "syncState": "synced",
        "lastOpenedAt": int(time.time() * 1000),
        "createdAt": int(time.time() * 1000),
        "updatedAt": int(time.time() * 1000),
    }
    client.put(f"/api/documents/{workspace_id}", json=root_doc)

    for i in range(seed_docs):
        child = {
            "id": f"doc-{i}",
            "title": f"child-{i}",
            "kind": "board",
            "parentWorkspaceId": workspace_id,
            "folderId": None,
            "tags": [],
            "starred": False,
            "pinned": False,
            "trashedAt": None,
            "pageCount": 0,
            "syncState": "synced",
            "lastOpenedAt": int(time.time() * 1000),
            "createdAt": int(time.time() * 1000),
            "updatedAt": int(time.time() * 1000),
        }
        client.put(f"/api/documents/doc-{i}", json=child)

    batch = [make_stroke_op(i, workspace_id) for i in range(seed_strokes)]
    client.post("/api/sync/ops", json={"operations": batch})


def bench_endpoint(
    client: TestClient,
    name: str,
    method: str,
    path: str,
    iterations: int,
    warmup: int,
    body: Callable[[], Any] | None,
    slow_threshold_ms: float,
) -> dict[str, Any]:
    samples: list[float] = []
    slow: list[dict[str, Any]] = []
    status = None
    for i in range(warmup + iterations):
        started = time.perf_counter_ns()
        if method == "GET":
            resp = client.get(path)
        elif method == "POST":
            resp = client.post(path, json=body() if body else None)
        elif method == "PUT":
            resp = client.put(path, json=body() if body else None)
        else:
            raise ValueError(method)
        elapsed_ms = (time.perf_counter_ns() - started) / 1e6
        status = resp.status_code
        if i >= warmup:
            samples.append(elapsed_ms)
            if elapsed_ms > slow_threshold_ms:
                slow.append({"iter": i - warmup, "ms": round(elapsed_ms, 3), "status": status})
    result = summarize(samples)
    result["status"] = status
    result["slow"] = slow
    return {"name": name, **result}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="bench/results/backend-baseline.json")
    parser.add_argument("--iterations", type=int, default=20)
    parser.add_argument("--warmup", type=int, default=5)
    parser.add_argument("--seed-docs", type=int, default=200)
    parser.add_argument("--seed-strokes", type=int, default=5000)
    parser.add_argument("--batch-size", type=int, default=200)
    parser.add_argument("--slow-threshold-ms", type=float, default=200.0)
    args = parser.parse_args()

    workspace_id = "ws-bench"
    tmp_dir = tempfile.mkdtemp(prefix="inkos-perf-")
    db = Database(f"sqlite:///{Path(tmp_dir) / 'perf.sqlite3'}")
    app = create_app(db)

    rss_before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss if _HAS_RESOURCE else None

    with TestClient(app) as client:
        seed(client, workspace_id, args.seed_docs, args.seed_strokes)

        push_batch_body = lambda: {
            "operations": [make_stroke_op(i, workspace_id) for i in range(args.batch_size)]
        }

        endpoints = [
            bench_endpoint(client, "GET /health", "GET", "/health", args.iterations, args.warmup, None, args.slow_threshold_ms),
            bench_endpoint(client, "GET /api/documents", "GET", "/api/documents", args.iterations, args.warmup, None, args.slow_threshold_ms),
            bench_endpoint(client, "GET /api/sync/bootstrap-metadata", "GET", "/api/sync/bootstrap-metadata", args.iterations, args.warmup, None, args.slow_threshold_ms),
            bench_endpoint(client, "GET /api/sync/ops", "GET", "/api/sync/ops?since=0&limit=1000", args.iterations, args.warmup, None, args.slow_threshold_ms),
            bench_endpoint(client, "GET /api/sync/workspace/{id}", "GET", f"/api/sync/workspace/{workspace_id}", args.iterations, args.warmup, None, args.slow_threshold_ms),
            bench_endpoint(client, "POST /api/sync/ops (batch)", "POST", "/api/sync/ops", args.iterations, args.warmup, push_batch_body, args.slow_threshold_ms),
        ]

    rss_after = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss if _HAS_RESOURCE else None

    report = {
        "meta": {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "commit": git_head(),
            "python": platform.python_version(),
            "platform": platform.platform(),
            "database": "sqlite",
        },
        "scope": "backend",
        "methodology": {
            "transport": "进程内 FastAPI TestClient，不含真实网络栈；数字为应用 + SQLite 处理成本，用于跨版本相对对比。",
            "rss": "ru_maxrss 峰值（Windows 无 resource 模块时记为 null）。",
            "slowThresholdMs": args.slow_threshold_ms,
        },
        "seed": {"documents": args.seed_docs, "strokes": args.seed_strokes, "batchSize": args.batch_size},
        "endpoints": endpoints,
        "rss": {"before": rss_before, "after": rss_after, "unit": "ru_maxrss 原生单位（Linux: KB）"},
    }

    out_path = REPO_ROOT / args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"backend bench -> {out_path}")
    for ep in endpoints:
        print(f"  {ep['name']}: p50={ep['p50']}ms p95={ep['p95']}ms max={ep['max']}ms")


if __name__ == "__main__":
    main()
