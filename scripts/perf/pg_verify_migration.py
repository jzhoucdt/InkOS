#!/usr/bin/env python3
"""
PG 迁移脚本可执行验证（operations 分区/索引 DDL）。

用途：
  - 在真实 PostgreSQL 上落地 `server/migrations/0001_operations_partition_indexes.sql`
    的可执行语句，验证索引可建、可被查询计划使用；
  - 对三条关键 SQL 跑 EXPLAIN ANALYZE 与重复计时 p50/p95；
  - 输出索引清单与覆盖结论，供 `docs/perf-baseline.md` 回填。

环境：
  INKOS_PG_DSN=postgresql://user:pass@host:5432/db
  未配置时默认连接本地容器 postgresql://postgres:postgres@127.0.0.1:55432/inkosperf。

本地起容器（镜像 postgres:16-alpine 已在本机）：
  docker run -d --name inkos-pg-verify -p 55432:5432 \
    -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=inkosperf postgres:16-alpine

说明：
  - 本脚本在验证库内 DROP/CREATE 示例表，不触碰业务库；
  - 分区表（PARTITION BY HASH）在迁移文件中仅为注释示例：既有堆表不能被 IF NOT EXISTS
    原地转成分区表，需新建分区表 + 回填 + 校验 + 切换，脚本只验证非注释的索引 DDL；
  - 连不上 PG 时写 `available: false` + 复现命令，不伪造数字。
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import re
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
MIGRATION_SQL = REPO_ROOT / "server" / "migrations" / "0001_operations_partition_indexes.sql"

# 验证库示例表（对齐 server/app/db.py 的 PG 表结构）。
SCHEMA_STATEMENTS = [
    """
    CREATE TABLE IF NOT EXISTS operations (
        cursor BIGINT PRIMARY KEY, owner TEXT NOT NULL, op_id TEXT NOT NULL,
        payload TEXT NOT NULL, UNIQUE (owner, op_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS metadata (
        owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
        timestamp BIGINT NOT NULL, op_id TEXT NOT NULL, PRIMARY KEY (owner, kind, id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS sync_sequence (
        id INTEGER PRIMARY KEY, cursor BIGINT NOT NULL
    )
    """,
    "INSERT INTO sync_sequence VALUES (1, 0) ON CONFLICT (id) DO NOTHING",
    # 对齐 db.py 的 PG 分支：metadata 父工作区部分索引（非 0001 迁移文件内容，一并在真 PG 验证可建）。
    """
    CREATE INDEX IF NOT EXISTS metadata_documents_parent_workspace
        ON metadata(owner, kind, ((payload::jsonb)->>'parentWorkspaceId'))
        WHERE kind = 'documents'
    """,
]

QUERIES = {
    "ops-pull": {
        "sql": "SELECT cursor, payload FROM operations WHERE owner = %s AND cursor > %s ORDER BY cursor LIMIT 1000",
        "params": ["local", 0],
    },
    "metadata-list": {
        "sql": "SELECT kind, payload FROM metadata WHERE owner = %s AND kind IN ('documents', 'folders') ORDER BY id",
        "params": ["local"],
    },
    "workspace-docs": {
        "sql": (
            "SELECT payload FROM metadata WHERE owner = %s AND kind = 'documents' "
            "AND (id = %s OR (payload::jsonb)->>'parentWorkspaceId' = %s)"
        ),
        "params": ["local", "ws-bench", "ws-bench"],
    },
}


def percentile(samples: list[float], p: float) -> float:
    ordered = sorted(samples)
    rank = (len(ordered) - 1) * p
    lo = int(rank)
    hi = min(len(ordered) - 1, lo + 1)
    if lo == hi:
        return ordered[lo]
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (rank - lo)


def split_sql_statements(sql_text: str) -> list[str]:
    """去掉 -- 行注释后按分号切分，返回非空语句。"""
    lines = []
    for line in sql_text.splitlines():
        stripped = line.strip()
        if stripped.startswith("--"):
            continue
        # 去掉行内注释
        line = re.sub(r"--.*$", "", line)
        lines.append(line)
    body = "\n".join(lines)
    statements = [s.strip() for s in body.split(";") if s.strip()]
    return statements


def git_head() -> str | None:
    try:
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except Exception:
        return None


def seed_sample_data(conn, ops_count: int, docs_count: int) -> None:
    cur = conn.cursor()
    for i in range(ops_count):
        payload = json.dumps({
            "opId": f"op-{i}", "documentId": "ws-bench", "collection": "strokes",
            "entityId": f"stroke-{i}", "action": "put", "timestamp": 1_700_000_000_000 - i,
            "value": {"id": f"stroke-{i}", "targetId": "board:ws-bench", "points": [{"x": 1, "y": 2}]},
        })
        cur.execute(
            "INSERT INTO operations (cursor, owner, op_id, payload) VALUES (%s, %s, %s, %s)",
            (i + 1, "local", f"op-{i}", payload),
        )
    for i in range(docs_count):
        payload = json.dumps({
            "id": f"doc-{i}", "title": f"child-{i}", "kind": "board",
            "parentWorkspaceId": "ws-bench" if i else None, "deleted": False,
        })
        cur.execute(
            "INSERT INTO metadata (owner, kind, id, payload, timestamp, op_id) VALUES (%s, %s, %s, %s, %s, %s)",
            ("local", "documents", f"doc-{i}", payload, 1_700_000_000_000 - i, f"op-doc-{i}"),
        )
    conn.commit()


def collect_indexes(conn) -> dict[str, list[dict[str, Any]]]:
    cur = conn.cursor()
    cur.execute(
        """
        SELECT tablename, indexname, indexdef
        FROM pg_indexes
        WHERE tablename IN ('operations', 'metadata')
        ORDER BY tablename, indexname
        """
    )
    grouped: dict[str, list[dict[str, Any]]] = {}
    for table, name, definition in cur.fetchall():
        grouped.setdefault(table, []).append({"name": name, "definition": definition})
    return grouped


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="bench/results/pg-migration-verify.json")
    parser.add_argument("--iterations", type=int, default=20)
    parser.add_argument("--seed-ops", type=int, default=5000)
    parser.add_argument("--seed-docs", type=int, default=200)
    args = parser.parse_args()

    dsn = os.environ.get("INKOS_PG_DSN", "postgresql://postgres:postgres@127.0.0.1:55432/inkosperf")
    report: dict[str, Any] = {
        "meta": {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "commit": git_head(),
            "python": platform.python_version(),
            "platform": platform.platform(),
            "database": "postgresql",
            "dsn": dsn.replace(os.environ.get("POSTGRES_PASSWORD", "postgres"), "***"),
        },
        "migrationFile": str(MIGRATION_SQL.relative_to(REPO_ROOT)),
    }

    try:
        import psycopg
    except ImportError as exc:
        report["available"] = False
        report["note"] = f"未安装 psycopg：{exc}；复现：pip install 'psycopg[binary,pool]>=3.2,<4'"
        _write(args.out, report)
        return

    statements = split_sql_statements(MIGRATION_SQL.read_text(encoding="utf-8"))

    conn = None
    last_error: Exception | None = None
    for attempt in range(30):
        try:
            conn = psycopg.connect(dsn, connect_timeout=3)
            break
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            time.sleep(1)
    if conn is None:
        report["available"] = False
        report["note"] = (
            f"连不上 PostgreSQL：{last_error}。复现：先起容器 "
            "docker run -d --name inkos-pg-verify -p 55432:5432 "
            "-e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=inkosperf postgres:16-alpine，"
            "再设置 INKOS_PG_DSN 后运行本脚本。"
        )
        _write(args.out, report)
        return

    try:
        conn.autocommit = True
        cur = conn.cursor()
        # 验证库：清空示例表，保证可重复执行。
        cur.execute("DROP TABLE IF EXISTS operations CASCADE")
        cur.execute("DROP TABLE IF EXISTS metadata CASCADE")
        cur.execute("DROP TABLE IF EXISTS sync_sequence CASCADE")
        for stmt in SCHEMA_STATEMENTS:
            cur.execute(stmt)

        applied: list[str] = []
        for stmt in statements:
            cur.execute(stmt)
            applied.append(stmt)

        seed_sample_data(conn, args.seed_ops, args.seed_docs)
        indexes = collect_indexes(conn)

        query_results: dict[str, Any] = {}
        for name, q in QUERIES.items():
            samples: list[float] = []
            plan = ""
            for i in range(args.iterations):
                started = time.perf_counter_ns()
                with conn.cursor() as cursor:
                    if i == 0:
                        cursor.execute(f"EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) {q['sql']}", q["params"])
                        plan = "\n".join(row[0] for row in cursor.fetchall())
                    else:
                        cursor.execute(q["sql"], q["params"])
                        cursor.fetchall()
                samples.append((time.perf_counter_ns() - started) / 1e6)
            query_results[name] = {
                "count": len(samples),
                "p50": round(percentile(samples, 0.50), 3),
                "p95": round(percentile(samples, 0.95), 3),
                "max": round(max(samples), 3),
                "explain": plan,
            }

        report.update({
            "available": True,
            "appliedStatements": applied,
            "indexes": indexes,
            "queries": query_results,
            "conclusions": {
                "partitionKey": (
                    "迁移文件建议声明式 HASH(owner) 哈希分区：PG 内部对 owner 取哈希，固定模数 8，"
                    "支持 owner 等值剪枝；单一大 owner 仍落在同一分区。LIST(owner) 需为选定租户"
                    "预建分区并做生命周期管理。既有堆表不能被 CREATE INDEX/IF NOT EXISTS 原地转为分区表，"
                    "转换需新建分区表、回填保序、校验计数与键、配合写停或 CDC 切换。"
                ),
                "indexCoverage": (
                    "operations_owner_cursor(owner, cursor) 服务 owner 等值 + cursor 排序翻页（ops-pull）；"
                    "operations_owner_collection_document_timestamp(owner, collection, documentId, timestamp, cursor) "
                    "服务按 owner/collection/documentId 过滤再按时间范围的查询；metadata 侧由 "
                    "metadata(owner, kind, id) 主键与 metadata_documents_parent_workspace 部分索引覆盖。"
                    "视口矩形重叠查询无法靠 JSON GIN 回答，需写入/回填时落物化 bbox 列并用 GiST/PostGIS 几何索引。"
                ),
            },
        })
    except Exception as exc:  # noqa: BLE001
        report["available"] = False
        report["note"] = f"PG 验证执行失败：{exc}"
    finally:
        conn.close()

    _write(args.out, report)
    print(f"pg migration verify -> {REPO_ROOT / args.out}")
    if report.get("available"):
        for name, q in report["queries"].items():
            print(f"  {name}: p50={q['p50']}ms p95={q['p95']}ms")
    else:
        print(report["note"])


def _write(out: str, report: dict[str, Any]) -> None:
    out_path = REPO_ROOT / out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
