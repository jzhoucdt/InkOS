#!/usr/bin/env python3
"""Compare the workspace metadata query before and after its PostgreSQL index."""

from __future__ import annotations

import argparse
import math
import os
import statistics
import time

import psycopg


INDEX_NAME = "metadata_documents_parent_workspace"
QUERY = """
SELECT payload
FROM metadata
WHERE owner = %s
  AND kind = 'documents'
  AND (id = %s OR ((payload::jsonb)->>'parentWorkspaceId') = %s)
"""
INDEX_SQL = f"""CREATE INDEX IF NOT EXISTS {INDEX_NAME}
ON metadata(owner, kind, ((payload::jsonb)->>'parentWorkspaceId'))
WHERE kind = 'documents'"""


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace_id", help="workspace document id")
    parser.add_argument("owner", help="metadata owner/account id")
    parser.add_argument("--apply", action="store_true", help="create the index before the after measurement")
    parser.add_argument("--iterations", type=int, default=20, help="benchmark query count (default: 20)")
    return parser.parse_args()


def explain(connection: psycopg.Connection, workspace_id: str, owner: str) -> str:
    with connection.cursor() as cursor:
        cursor.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) " + QUERY, (owner, workspace_id, workspace_id))
        return "\n".join(row[0] for row in cursor.fetchall())


def has_index_scan(plan: str) -> bool:
    return any(
        marker in line
        for line in plan.splitlines()
        for marker in ("Index Scan", "Index Only Scan", "Bitmap Index Scan")
    )


def extract_metric(plan: str, label: str) -> str:
    for line in plan.splitlines():
        if label in line:
            return line.strip()
    return "n/a"


def format_ms(value: float | None) -> str:
    return f"{value:.3f}" if value is not None else "not run"


def benchmark(connection: psycopg.Connection, workspace_id: str, owner: str, iterations: int) -> tuple[float, float]:
    samples: list[float] = []
    for _ in range(iterations):
        started = time.perf_counter()
        with connection.cursor() as cursor:
            cursor.execute(QUERY, (owner, workspace_id, workspace_id))
            cursor.fetchall()
        samples.append((time.perf_counter() - started) * 1000)
    ordered = sorted(samples)
    p95 = ordered[max(0, math.ceil(len(ordered) * 0.95) - 1)]
    return statistics.median(ordered), p95


def main() -> None:
    args = parse_args()
    if args.iterations < 1:
        raise SystemExit("--iterations must be at least 1")
    dsn = os.environ.get("INKOS_PG_DSN")
    if not dsn:
        raise SystemExit("INKOS_PG_DSN is required")

    with psycopg.connect(dsn) as connection:
        before = explain(connection, args.workspace_id, args.owner)
        before_p50, before_p95 = benchmark(connection, args.workspace_id, args.owner, args.iterations)
        after = None
        after_p50 = after_p95 = None
        if args.apply:
            with connection.cursor() as cursor:
                cursor.execute(INDEX_SQL)
            connection.commit()
            after = explain(connection, args.workspace_id, args.owner)
            after_p50, after_p95 = benchmark(connection, args.workspace_id, args.owner, args.iterations)

    print("# PG metadata index benchmark")
    print()
    print(f"- Workspace: `{args.workspace_id}`")
    print(f"- Owner: `{args.owner}`")
    print(f"- Index applied: `{'yes' if args.apply else 'no'}`")
    print()
    print("| Metric | Before | After |")
    print("|---|---:|---:|")
    print(f"| Plan | {'Index/Bitmap Scan' if has_index_scan(before) else 'Seq/Other'} | {('Index/Bitmap Scan' if has_index_scan(after) else 'Seq/Other') if after else 'not run'} |")
    print(f"| Buffers | {extract_metric(before, 'Buffers:')} | {extract_metric(after, 'Buffers:') if after else 'not run'} |")
    print(f"| Execution Time | {extract_metric(before, 'Execution Time:')} | {extract_metric(after, 'Execution Time:') if after else 'not run'} |")
    print(f"| Benchmark p50 (ms) | {format_ms(before_p50)} | {format_ms(after_p50)} |")
    print(f"| Benchmark p95 (ms) | {format_ms(before_p95)} | {format_ms(after_p95)} |")
    print()
    print("## EXPLAIN before")
    print("```text")
    print(before)
    print("```")
    if after is not None:
        print()
        print("## EXPLAIN after")
        print("```text")
        print(after)
        print("```")


if __name__ == "__main__":
    main()
