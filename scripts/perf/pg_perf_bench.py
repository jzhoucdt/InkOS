#!/usr/bin/env python3
"""
PostgreSQL 基准脚本（仅 PG 环境；SQLite 基准见 `backend-bench.py`）。

覆盖三条关键 SQL 的 EXPLAIN ANALYZE 与重复执行 p50/p95：
  1. ops 增量拉取（operations 按 cursor 排序翻页）；
  2. 元数据列表（metadata 按 owner/kind 过滤）；
  3. 工作区文档束（metadata 按工作区 id / parentWorkspaceId 过滤）。

环境：
  INKOS_PG_DSN=postgresql://user:pass@host:5432/db

CLI:
  INKOS_PG_DSN=... python scripts/perf/pg_perf_bench.py \
      --iterations 20 --out bench/results/pg-baseline.json

说明：
  - 本脚本只做数据库层计时，不含 HTTP 接口 p95；接口层基准请在部署后的
    PG 实例上用 backend-bench.py 指向同一数据库复跑；
  - 未配置 DSN 时脚本直接退出并给出复现说明，不伪造数字。
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import statistics
import subprocess
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]

QUERIES = {
    "ops-pull": {
        "sql": (
            "SELECT cursor, payload FROM operations "
            "WHERE owner = $1 AND cursor > $2 ORDER BY cursor LIMIT 1000"
        ),
        "params": ["local", 0],
    },
    "metadata-list": {
        "sql": (
            "SELECT kind, payload FROM metadata "
            "WHERE owner = $1 AND kind IN ('documents', 'folders') ORDER BY id"
        ),
        "params": ["local"],
    },
    "workspace-docs": {
        "sql": (
            "SELECT payload FROM metadata "
            "WHERE owner = $1 AND kind = 'documents' "
            "AND (id = $2 OR (payload::jsonb)->>'parentWorkspaceId' = $2)"
        ),
        "params": ["local", "ws-bench"],
    },
}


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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="bench/results/pg-baseline.json")
    parser.add_argument("--iterations", type=int, default=20)
    args = parser.parse_args()

    dsn = os.environ.get("INKOS_PG_DSN")
    if not dsn:
        note = (
            "未配置 INKOS_PG_DSN，跳过 PG 基准。复现："
            "export INKOS_PG_DSN=postgresql://user:pass@host:5432/db "
            "&& python scripts/perf/pg_perf_bench.py"
        )
        print(note)
        (REPO_ROOT / Path(args.out)).parent.mkdir(parents=True, exist_ok=True)
        (REPO_ROOT / args.out).write_text(
            json.dumps({"scope": "pg", "available": False, "note": note}, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        return

    import psycopg  # type: ignore

    results: dict[str, Any] = {}
    with psycopg.connect(dsn) as conn:
        for name, q in QUERIES.items():
            samples: list[float] = []
            plan = ""
            for i in range(args.iterations):
                started = time.perf_counter_ns()
                with conn.cursor() as cur:
                    if i == 0:
                        cur.execute(f"EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) {q['sql']}", q["params"])
                        plan = "\n".join(row[0] for row in cur.fetchall())
                    else:
                        cur.execute(q["sql"], q["params"])
                        cur.fetchall()
                samples.append((time.perf_counter_ns() - started) / 1e6)
            results[name] = {**summarize(samples), "explain": plan}

    report = {
        "meta": {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "commit": git_head(),
            "python": platform.python_version(),
            "platform": platform.platform(),
            "database": "postgresql",
        },
        "scope": "pg",
        "methodology": {
            "scope": "数据库层计时；不含 HTTP 接口 p95。接口层请在部署后的 PG 实例上用 backend-bench.py 复跑。",
        },
        "queries": results,
    }

    out_path = REPO_ROOT / args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"pg bench -> {out_path}")


if __name__ == "__main__":
    main()
