from base64 import b64decode
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO
import json
import re
import sqlite3
from threading import Barrier

from PIL import Image
import pytest

from mcp import ink_render, ink_store as store_module
from mcp.ink_mcp_server import (
    ink_export_markdown, ink_get_changes_by_date, ink_list_snapshots, ink_render_page_overview,
    ink_render_region, ink_upsert_text_note,
)
from mcp.ink_store import (
    StoreConnection, _filtered_operations_sql, append_operations, cached_clusters, clear_store_cache,
    clusters_for, create_pre_write_snapshot, database, live_entities, make_operation, render_strokes,
    spatial_link_deletions,
)


DOC = "example"
TARGETS = tuple(f"pdf-scratch-page:{DOC}:{page}" for page in (1, 2))
DAY = "1970-01-01"


def stroke(target, bbox=True):
    value = {
        "targetId": target, "layerId": "annotation", "brush": {"kind": "gel", "size": 2},
        "points": [{"x": 1, "y": 2, "pressure": .5}, {"x": 4, "y": 8, "pressure": .7}],
        "rawPoints": [{"x": 1, "y": 2}], "pressure": [.5, .7], "dirty": True,
    }
    if bbox:
        value["bbox"] = {"minX": 0, "minY": 1, "maxX": 5, "maxY": 9}
    return value


@pytest.fixture
def store_path(tmp_path, monkeypatch):
    path = tmp_path / "sync.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.setenv("INKOS_MCP_OWNER", "local")
    clear_store_cache()
    with database(write=True) as (db, owner):
        append_operations(db, owner, [
            make_operation(DOC, "documents", DOC, 1, {"id": DOC, "title": "Example", "kind": "pdf"}),
            make_operation(DOC, "notes", "note", 1,
                           {"id": "note", "targetId": TARGETS[0], "content": 'A note about "workspaceSnapshots"'}),
            *(make_operation(DOC, "strokes", f"s{index}", 1, {"id": f"s{index}", **stroke(target)})
              for index, target in enumerate(TARGETS)),
            make_operation(DOC, "workspaceSnapshots", "native", 1,
                           {"id": "native", "workspaceId": DOC, "createdAt": 1, "kind": "manual",
                            "label": "Example snapshot", "summary": {}}),
        ])
        create_pre_write_snapshot(db, owner, DOC, tool="test")
    yield path
    clear_store_cache()


@pytest.fixture
def queries(monkeypatch):
    calls = []
    execute = StoreConnection.execute

    def track(db, sql, params=()):
        calls.append((sql, tuple(params)))
        return execute(db, sql, params)

    monkeypatch.setattr(StoreConnection, "execute", track)
    return calls


def owner_loads(queries):
    return [(sql, params) for sql, params in queries
            if sql.startswith("SELECT cursor, op_id, payload FROM operations")]


def target_loads(queries):
    return [(sql, params) for sql, params in queries
            if sql.startswith("SELECT payload FROM operations WHERE owner = ? AND cursor IN")]


def png(result):
    with Image.open(BytesIO(b64decode(result["png_base64"], validate=True))) as image:
        assert image.format == "PNG"
        image.load()


def test_only_snapshot_tool_reads_snapshots(store_path, queries):
    for call in (lambda: ink_get_changes_by_date(DAY, DOC, timezone="UTC"),
                 lambda: ink_render_page_overview(DOC, TARGETS[0]),
                 lambda: ink_export_markdown(DOC)):
        queries.clear()
        call()
        assert not any(re.search(r"\bsnapshots\b", sql, re.I) or "snapshots" in params for sql, params in queries)
        assert all("workspaceSnapshots" in sql for sql, _ in owner_loads(queries))
    queries.clear()
    entries = ink_list_snapshots(DOC)["snapshots"]
    assert len(entries) == 2 and any(entry["id"] == "native" for entry in entries)
    assert any(re.search(r"\bFROM snapshots\b", sql, re.I) for sql, _ in queries)


def test_prefix_guard_filters_large_payloads_and_keeps_small_candidates(store_path):
    # The payloads are below the threshold in characters and above it in bytes.
    operations = [
        ("snapshot-compact", {"collection": "workspaceSnapshots", "value": "纸" * 1400}, (",", ":")),
        ("snapshot-spaced", {"collection": "workspaceSnapshots", "value": "纸" * 1400}, (", ", ": ")),
        ("stroke-compact", {"collection": "strokes", "value": "纸" * 1400}, (",", ":")),
        ("stroke-spaced", {"collection": "strokes", "value": "纸" * 1400}, (", ", ": ")),
        ("note-large", {"collection": "notes", "value": "纸" * 1400}, (", ", ": ")),
        ("note-nested", {"collection": "notes", "value": {"collection": "workspaceSnapshots"}}, (", ", ": ")),
    ]
    with closing(sqlite3.connect(store_path)) as connection, connection:
        for cursor, (op_id, operation, separators) in enumerate(operations, 100):
            connection.execute("INSERT INTO operations (cursor, owner, op_id, payload) VALUES (?, ?, ?, ?)",
                               (cursor, "local", op_id, json.dumps(operation, ensure_ascii=False, separators=separators)))
    with database() as (db, owner):
        def candidates(collections, *, snapshots_only=False):
            cte = _filtered_operations_sql(db, collections, snapshots_only=snapshots_only)
            assert cte.startswith("WITH filtered_ops AS (")
            return {row["op_id"] for row in db.execute(f"{cte} SELECT op_id FROM filtered_ops WHERE cursor >= 100",
                                                      (owner,))}

        assert candidates(("notes",)) == {"note-large", "note-nested"}
        assert candidates(("strokes",)) == {"note-large", "note-nested", "stroke-compact", "stroke-spaced"}
        assert candidates(("workspaceSnapshots",)) == {
            "snapshot-compact", "snapshot-spaced", "note-large", "note-nested",
        }
        assert candidates(("workspaceSnapshots",), snapshots_only=True) == {
            "snapshot-compact", "snapshot-spaced", "note-nested",
        }


def test_postgres_prefix_guard_uses_materialized_cte_and_escaped_like_patterns():
    db = StoreConnection(None, postgres=True)
    sql = _filtered_operations_sql(db, ("notes",))
    assert sql.startswith("WITH filtered_ops AS MATERIALIZED")
    assert sql.count("octet_length(payload) > 4096") == 2
    for collection in ("workspaceSnapshots", "strokes"):
        assert f"""left(payload, 260) LIKE '%%"collection":"{collection}"%%'""" in sql
        assert f"""left(payload, 260) LIKE '%%"collection": "{collection}"%%'""" in sql
    assert "substring" not in sql and "::json" not in sql
    assert "strokes" not in _filtered_operations_sql(db, ("strokes",))
    snapshots = _filtered_operations_sql(db, ("workspaceSnapshots",), snapshots_only=True)
    assert "OR octet_length(payload) <= 4096" in snapshots


def test_warm_cache_and_cluster_geometry(store_path, queries):
    with database() as (db, owner):
        assert live_entities(db, owner, ("notes",))["notes"]
        (sql, params), = owner_loads(queries)
        assert params == (owner,)
        assert "json" not in sql and "ROW_NUMBER" not in sql
        assert db.owner_state.stroke_summaries
        full = live_entities(db, owner, ("strokes",), full_strokes=True)["strokes"]
        expected = [cluster.summary() for cluster in clusters_for(full)]
        queries.clear()
        clusters = cached_clusters(db, owner)
        assert not owner_loads(queries)
        assert [cluster.summary() for cluster in clusters] == expected
        assert cached_clusters(db, owner) is clusters
        slim = db.owner_state.stroke_summaries
        assert all(not {"points", "rawPoints", "pressure"} & value.keys() for _, _, value in slim)
        assert [value["bbox"] for _, _, value in slim] == [value["bbox"] for _, _, value in full]
    queries.clear()
    with database() as (db, owner):
        rows = live_entities(db, owner, ("notes", "strokes"))
        rows["notes"][0][2]["content"] = "Changed by caller"
        assert live_entities(db, owner, ("notes",))["notes"][0][2]["content"].startswith("A note")
        assert cached_clusters(db, owner) is clusters
    operations_queries = [sql for sql, _ in queries if re.search(r"\bFROM operations\b", sql)]
    assert len(operations_queries) == 1 and "MAX(cursor)" in operations_queries[0]


def test_missing_bbox_is_derived_before_points_are_stripped(store_path):
    with database(write=True) as (db, owner):
        append_operations(db, owner, [make_operation(DOC, "strokes", "legacy", 2,
                          {"id": "legacy", **stroke(TARGETS[0], bbox=False)})])
    with database() as (db, owner):
        clusters = [cluster.summary() for cluster in cached_clusters(db, owner)]
        rows = live_entities(db, owner, ("strokes",))["strokes"]
        legacy = next(value for _, _, value in rows if value["id"] == "legacy")
        assert "points" not in legacy
        assert legacy["bbox"] == {"minX": 1, "minY": 2, "maxX": 4, "maxY": 8}
        for target in TARGETS:
            full = render_strokes(db, owner, DOC, target)
            assert [cluster.summary() for cluster in clusters_for(full)] == [
                cluster for cluster in clusters if cluster["cluster_id"] in
                {f"ocr:{value['id']}" for _, _, value in full}
            ]


def test_external_updates_and_write_commit_evict_both_tiers(store_path):
    def load():
        with database() as (db, owner):
            notes = live_entities(db, owner, ("notes",))["notes"]
            render_strokes(db, owner, DOC, TARGETS[0])
            key = db.cache_key
            return key, store_module._OWNER_CACHE[key], {value["id"] for _, _, value in notes}

    key, original, _ = load()
    target_key = (key, DOC, TARGETS[0])
    original_target = store_module._TARGET_CACHE[target_key]
    with closing(sqlite3.connect(store_path)) as connection, connection:
        note = make_operation(DOC, "notes", "external", 2, {"id": "external", "targetId": TARGETS[0]})
        cursor = connection.execute("SELECT MAX(cursor) + 1 FROM operations").fetchone()[0]
        connection.execute("INSERT INTO operations (cursor, owner, op_id, payload) VALUES (?, ?, ?, ?)",
                           (cursor, "local", note["opId"], json.dumps(note)))
        connection.execute("UPDATE sync_sequence SET cursor = ?", (cursor,))
    _, after_insert, ids = load()
    assert original is not after_insert and "external" in ids
    assert store_module._TARGET_CACHE[target_key] is not original_target

    with closing(sqlite3.connect(store_path)) as connection, connection:
        connection.execute("UPDATE metadata SET payload = ?, timestamp = 2 WHERE id = ?",
                           ('{"deleted":true}', DOC))
    _, after_metadata, ids = load()
    assert after_metadata is not after_insert and not ids
    with closing(sqlite3.connect(store_path)) as connection, connection:
        connection.execute("UPDATE metadata SET payload = ?, timestamp = 3 WHERE id = ?",
                           ('{"deleted":false}', DOC))
    load()
    result = ink_upsert_text_note(DOC, TARGETS[0], "Written by MCP")
    assert key not in store_module._OWNER_CACHE and target_key not in store_module._TARGET_CACHE
    assert result["note"]["id"] in load()[2]


def test_two_renders_and_export_share_one_owner_load(store_path, queries):
    start = Barrier(3)

    def call(function, *args):
        start.wait(timeout=5)
        return function(*args)

    with ThreadPoolExecutor(max_workers=3) as pool:
        renders = [pool.submit(call, ink_render_page_overview, DOC, target) for target in TARGETS]
        export = pool.submit(call, ink_export_markdown, DOC)
        for future in renders:
            png(future.result(timeout=15))
        assert "A note about" in export.result(timeout=15)["markdown"]
    assert len(owner_loads(queries)) == 1
    assert len(target_loads(queries)) == 2


def test_date_changes_warm_export_and_render_owner_cache(store_path, queries):
    changed = ink_get_changes_by_date(DAY, timezone="UTC")
    assert changed["summary"]["clusters"] == 2
    assert len(owner_loads(queries)) == 1
    assert not any("ORDER BY cursor" in sql for sql, _ in queries)
    queries.clear()
    assert "A note about" in ink_export_markdown(DOC)["markdown"]
    assert not owner_loads(queries) and not target_loads(queries)
    result = ink_render_page_overview(DOC, TARGETS[0])
    png(result)
    assert not owner_loads(queries)
    (_, (owner, cursor)), = target_loads(queries)
    assert owner == "local" and isinstance(cursor, int)
    queries.clear()
    png(ink_render_region(result["legend"][0]["cluster_id"]))
    assert not owner_loads(queries) and not target_loads(queries)


def test_spatial_link_deletions_share_owner_load_and_invalidate(store_path, queries):
    with database(write=True) as (db, owner):
        append_operations(db, owner, [
            make_operation(DOC, "spatialLinks", "newer-date", 3),
            make_operation(DOC, "spatialLinks", "restored", 2),
            make_operation(DOC, "spatialLinks", "restored", 4, {"id": "restored"}),
        ])
        expected = [(DOC, 3, "newer-date"), (DOC, 2, "restored")]
        assert spatial_link_deletions(db, owner, 2, 3) == expected
    with database() as (db, owner):
        live_entities(db, owner, ("notes",))
        queries.clear()
        assert spatial_link_deletions(db, owner, 2, 3) == expected
        assert spatial_link_deletions(db, owner, 2, 2) == expected[1:]
        assert not any("FROM operations" in sql for sql, _ in queries)

    with closing(sqlite3.connect(store_path)) as connection, connection:
        deletion = make_operation(DOC, "spatialLinks", "external-link", 2)
        connection.execute("INSERT INTO operations (cursor, owner, op_id, payload) SELECT MAX(cursor) + 1, ?, ?, ? FROM operations",
                           ("local", deletion["opId"], json.dumps(deletion)))
    queries.clear()
    with database() as (db, owner):
        assert spatial_link_deletions(db, owner, 2, 3) == [*expected, (DOC, 2, "external-link")]
        assert len(owner_loads(queries)) == 1


def test_render_fetches_only_winning_stroke_cursors_and_chunks_large_targets(store_path, queries):
    winner = make_operation(DOC, "strokes", "s1", 6, {"id": "s1", **stroke(TARGETS[0], bbox=False)})
    winner["opId"] = "zz-winner"
    same_timestamp = make_operation(DOC, "strokes", "s1", 6, {"id": "s1", **stroke(TARGETS[1])})
    same_timestamp["opId"] = "aa-loser"
    additions = [make_operation(DOC, "strokes", f"extra-{i}", 3,
                                {"id": f"extra-{i}", **stroke(TARGETS[0])}) for i in range(500)]
    with database(write=True) as (db, owner):
        cursors = append_operations(db, owner, [
            winner, same_timestamp, make_operation(DOC, "strokes", "s0", 5),
            make_operation(DOC, "strokes", "s0", 4, {"id": "s0", **stroke(TARGETS[0])}),
            *additions,
        ])
    with database() as (db, owner):
        live_entities(db, owner, ("strokes",))
        queries.clear()
        assert render_strokes(db, owner, DOC, TARGETS[1]) == []
        assert not queries
        rows = render_strokes(db, owner, DOC, TARGETS[0])
        assert {value["id"] for _, _, value in rows} == {"s1", *(op["entityId"] for op in additions)}
        rendered_winner, = [value for _, _, value in rows if value["id"] == "s1"]
        assert rendered_winner["points"] and rendered_winner["bbox"] == {
            "minX": 1, "minY": 2, "maxX": 4, "maxY": 8,
        }
        loads = target_loads(queries)
        assert queries == loads
        assert sorted(len(params) - 1 for _, params in loads) == [1, 500]
        assert {cursor for _, params in loads for cursor in params[1:]} == {cursors[0], *cursors[4:]}
        queries.clear()
        assert render_strokes(db, owner, DOC, TARGETS[0]) == rows
        assert not queries


def test_render_cursor_fetches_for_different_targets_can_overlap(store_path, monkeypatch):
    with database() as (db, owner):
        live_entities(db, owner, ("notes",))
    both_fetching = Barrier(2)
    execute = StoreConnection.execute

    def overlap(db, sql, params=()):
        if sql.startswith("SELECT payload FROM operations WHERE owner = ? AND cursor IN"):
            both_fetching.wait(timeout=5)
        return execute(db, sql, params)

    def render(target):
        with database() as (db, owner):
            return [value["id"] for _, _, value in render_strokes(db, owner, DOC, target)]

    monkeypatch.setattr(StoreConnection, "execute", overlap)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(render, target) for target in TARGETS]
        assert [future.result(timeout=10) for future in futures] == [["s0"], ["s1"]]


def test_pdf_bitmap_lifetime_stays_under_lock_and_resize_runs_outside(monkeypatch):
    class LockProbe:
        held = False

        def __enter__(self):
            assert not self.held
            self.held = True

        def __exit__(self, *_):
            self.held = False

    lock = LockProbe()
    events = []
    monkeypatch.setattr(ink_render, "_PDF_LOCK", lock)

    class Bitmap:
        def to_pil(self):
            assert lock.held
            events.append("to_pil")
            return Image.new("RGB", (1, 1), "red")

        def close(self):
            assert lock.held
            events.append("close")

    class Page:
        def get_size(self):
            assert lock.held
            return (10, 10)

        def render(self, **_):
            assert lock.held
            events.append("render")
            return Bitmap()

    resize = Image.Image.resize

    def check_resize(image, *args, **kwargs):
        assert not lock.held
        events.append("resize")
        return resize(image, *args, **kwargs)

    monkeypatch.setattr(Image.Image, "resize", check_resize)
    with Image.new("RGB", (10, 10)) as destination:
        ink_render._pdf_underlay(destination, Page(), None, (0, 0, 10, 10), 1, 1)
        assert destination.getpixel((0, 0)) == (255, 0, 0)
    assert events == ["render", "to_pil", "close", "resize"]


def test_single_flight_releases_on_exception_and_empty_scope(store_path, monkeypatch):
    execute = StoreConnection.execute

    def fail(db, sql, params=()):
        if sql.startswith("SELECT cursor, op_id, payload FROM operations"):
            raise sqlite3.OperationalError("injected load failure")
        return execute(db, sql, params)

    with monkeypatch.context() as patch:
        patch.setattr(StoreConnection, "execute", fail)
        with pytest.raises(sqlite3.OperationalError, match="injected"):
            with database() as (db, owner):
                live_entities(db, owner, ("notes",))
    assert not store_module._FLIGHT_LOCKS
    with database() as (db, owner):
        assert not live_entities(db, owner, ("notes",), doc_ids=())
        assert live_entities(db, owner, ("notes",))["notes"]
    assert not store_module._FLIGHT_LOCKS


def test_owner_isolation_and_owner_lru(store_path, monkeypatch):
    def inspect(owner):
        monkeypatch.setenv("INKOS_MCP_OWNER", owner)
        with database() as (db, owner):
            return db.cache_key, [value["id"] for _, _, value in live_entities(db, owner, ("notes",))["notes"]]

    first, notes = inspect("local")
    assert notes == ["note"]
    for owner in ("other", "third"):
        monkeypatch.setenv("INKOS_MCP_OWNER", owner)
        with database(write=True) as (db, owner):
            assert db.cache_key is None
            append_operations(db, owner, [make_operation(DOC, "notes", owner, 1, {"id": owner})])
        assert inspect(owner)[1] == [owner]
    assert len(store_module._OWNER_CACHE) == 2 and first not in store_module._OWNER_CACHE
    assert inspect("local")[1] == ["note"]


def test_target_lru_count_and_raw_payload_weight(store_path, monkeypatch):
    targets = [f"pdf-scratch-page:{DOC}:{index}" for index in range(20, 33)]
    operations = [make_operation(DOC, "strokes", target, 3, {"id": target, **stroke(target)}) for target in targets]
    with database(write=True) as (db, owner):
        append_operations(db, owner, operations)
    with database() as (db, owner):
        key = db.cache_key
        for target in targets[:12]:
            assert render_strokes(db, owner, DOC, target)[0][2]["points"]
        render_strokes(db, owner, DOC, targets[0])
        render_strokes(db, owner, DOC, targets[12])
        assert len(store_module._TARGET_CACHE) == 12
        assert (key, DOC, targets[0]) in store_module._TARGET_CACHE
        assert (key, DOC, targets[1]) not in store_module._TARGET_CACHE
        weights = {row["op_id"]: len(row["payload"]) for row in db.execute("SELECT op_id, payload FROM operations")}
        assert all(item.weight == weights[op["opId"]] for op in operations
                   if (item := store_module._TARGET_CACHE.get((key, DOC, op["entityId"]))))
        assert store_module._TARGET_MAX_BYTES == 16 * 1024**2
    clear_store_cache()
    monkeypatch.setattr(store_module, "_TARGET_MAX_BYTES", max(weights[op["opId"]] for op in operations))
    with database() as (db, owner):
        for target in targets[:2]:
            render_strokes(db, owner, DOC, target)
        assert list(store_module._TARGET_CACHE) == [(db.cache_key, DOC, targets[1])]
        assert sum(item.weight for item in store_module._TARGET_CACHE.values()) <= store_module._TARGET_MAX_BYTES
