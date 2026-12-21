from base64 import b64decode, b64encode
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from unittest.mock import MagicMock, Mock

from PIL import Image
import pytest

from mcp import ink_mcp_server as server
from mcp.ink_glyphs import make_strokes
from mcp.ink_render import _layer_stack
from mcp.ink_mcp_server import (
    TOOLS, ink_add_annotation, ink_add_highlight, ink_export_markdown, ink_get_changes_by_date,
    ink_get_current_focus, ink_get_dirty_clusters, ink_get_workspace_overview, ink_list_snapshots,
    ink_manage_ai_layer, ink_manage_spatial_links, ink_render_page_overview, ink_render_region,
    ink_save_transcriptions, ink_upsert_text_note, ink_write_handwritten_note, parse_since_timestamp, parse_time_range,
)
from mcp.ink_store import (
    StoreConnection, append_operations, create_pre_write_snapshot, database, document_id_for_target, list_snapshots,
    live_entities, parse_target_page, pdf_source_for_target, read_blob, render_strokes, resolve_blob_path, resolve_workspace,
    target_category,
)
from server.app.db import Database
from server.app.stroke_codec import decode_compact_points, encode_compact_points


DOC = "example"
TARGET = f"pdf-page:{DOC}:1"


def operation(collection, entity_id, value, timestamp=100, doc_id=DOC):
    return {"opId": f"{timestamp}-{entity_id}", "documentId": doc_id, "collection": collection,
            "entityId": entity_id, "action": "put" if value is not None else "delete", "timestamp": timestamp,
            **({"value": {"id": entity_id, **value}} if value is not None else {})}


def stroke(x, y, target_id=TARGET, kind="gel", cluster_id=None, dirty=True):
    return {"targetId": target_id, "layerId": "annotation", "createdAt": 90, "updatedAt": 100,
            "brush": {"id": kind, "kind": kind, "name": "Test", "color": "#25334a", "size": 2,
                      "opacity": 1, "smoothing": 0},
            "points": [{"x": x, "y": y, "pressure": .5}, {"x": x + 22, "y": y + 10, "pressure": .7}],
            "bbox": {"minX": x - 1, "minY": y - 1, "maxX": x + 23, "maxY": y + 11},
            "cluster_id": cluster_id, "dirty": dirty}


@pytest.fixture
def sync_db(tmp_path, monkeypatch):
    path = tmp_path / "inkos.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("INKOS_MCP_OWNER", raising=False)
    db = Database(f"sqlite:///{path}")
    db.initialize()
    source = b"%PDF-1.7\n"
    key = sha256(source).hexdigest()
    db.put_blob("local", key, source)
    db.append_operations("local", [
        operation("documents", DOC, {"title": "Calculus notes", "kind": "pdf", "sourceSha256": key}),
        operation("notes", "note", {"targetId": TARGET, "content": "Remember: $x^2$", "x": 24, "y": 36}),
        operation("strokes", "a", stroke(10, 20, cluster_id="ocr:a")),
        operation("strokes", "b", stroke(14, 34, dirty=False)),
        operation("strokes", "c", stroke(130, 70), 110),
        operation("strokes", "highlight", stroke(24, 110, kind="highlighter")),
        operation("images", "image", {"targetId": TARGET, "imageDataUrl": "data:image/png;base64,aW1hZ2U="}),
    ])
    db.append_operations("other-owner", [operation("strokes", "hidden", stroke(400, 280))])
    return db


def active_ink_strokes(db):
    operations, _ = db.read_operations("local", 0, 500)
    active = {}
    for entry in sorted(operations, key=lambda operation: (operation["timestamp"], operation["opId"])):
        if entry["collection"] != "strokes":
            continue
        entry_id = entry["entityId"]
        if entry["action"] == "delete":
            active.pop(entry_id, None)
        else:
            active[entry_id] = entry["value"]
    return active


def image(result):
    return Image.open(BytesIO(b64decode(result["png_base64"])))


def test_dirty_clusters_by_document_target_and_since(sync_db):
    groups = ink_get_dirty_clusters()["groups"]
    assert len(groups) == 1
    assert groups[0]["doc_id"] == DOC and groups[0]["target_id"] == TARGET
    assert groups[0]["clusters"] == [
        {"cluster_id": "ocr:a", "bbox": {"minX": 9, "minY": 19, "maxX": 37, "maxY": 45},
         "strokeCount": 2, "updatedAt": 100},
        {"cluster_id": "ocr:c", "bbox": {"minX": 129, "minY": 69, "maxX": 153, "maxY": 81},
         "strokeCount": 1, "updatedAt": 110},
    ]
    assert [item["cluster_id"] for item in ink_get_dirty_clusters(since=100)["groups"][0]["clusters"]] == ["ocr:c"]


def test_set_of_mark_overview_and_svg(sync_db):
    result = ink_render_page_overview(DOC, TARGET)
    rendered = image(result)
    assert rendered.format == "PNG" and rendered.size == (result["width"], result["height"])
    assert [entry["mark"] for entry in result["legend"]] == ["[C1]", "[C2]"]
    colors = rendered.getcolors(rendered.width * rendered.height)
    assert any(r > 170 and g < 70 and b < 95 for _, (r, g, b) in colors)
    assert any(r < 90 and g < 90 and b < 120 for _, (r, g, b) in colors)
    svg = ink_render_page_overview(DOC, TARGET, format="svg")
    assert svg["mimeType"] == "image/svg+xml"
    assert "[C1]" in svg["svg"] and "[C2]" in svg["svg"] and "#d7172f" in svg["svg"]


def test_region_is_cropped_from_vectors_with_png_dpi(sync_db):
    crop = {"minX": 10, "minY": 20, "maxX": 30, "maxY": 29}
    result = ink_render_region("ocr:a", dpi=300, sub_box=crop)
    rendered = image(result)
    assert rendered.format == "PNG" and rendered.size == (63, 29)
    assert rendered.info["dpi"] == pytest.approx((300, 300), abs=.02)
    assert result["bbox"] == crop
    assert rendered.getextrema()[0][0] < 100
    assert image(ink_render_region("ocr:a", dpi=600, sub_box=crop)).size == (125, 57)
    with pytest.raises(ValueError, match="does not intersect"):
        ink_render_region("ocr:a", sub_box={"minX": 900, "minY": 900, "maxX": 901, "maxY": 901})


def test_save_transcription_closes_cluster_refreshes_fts_and_publishes_sync_ops(sync_db):
    cluster_id = "ocr:a"
    local = {"cluster_id": cluster_id, "text": "draft integral", "latex": "x^3", "source": "local-ocr"}
    cloud = {**local, "text": "verified antiderivative", "latex": r"\frac{x^3}{3}", "source": "cloud-vlm"}
    assert ink_save_transcriptions([local]) == {"saved": [cluster_id], "skipped": []}
    assert [item["cluster_id"] for item in ink_get_dirty_clusters()["groups"][0]["clusters"]] == ["ocr:c"]
    assert ink_save_transcriptions([cloud])["saved"] == [cluster_id]
    assert ink_save_transcriptions([local])["skipped"] == [cluster_id]
    active = active_ink_strokes(sync_db)
    for name in ("a", "b"):
        assert active[name]["dirty"] is False and active[name]["cluster_id"] == cluster_id
        assert active[name]["transcription"]["source"] == "cloud-vlm"
    with sqlite3.connect(sync_db.path) as connection:
        rows = connection.execute(
            "SELECT payload FROM operations WHERE owner = ? "
            "AND json_extract(payload, '$.value.transcription.clusterId') = ?", ("local", cluster_id)
        ).fetchall()
        assert len(rows) == 4
        for (payload,) in rows:
            transcription = json.loads(payload)["value"]["transcription"]
            assert "strokeIds" not in transcription
            assert (transcription["strokeCount"], transcription["strokeHash"]) == (2, "10f3abd2d74cf0b6")
        fts = "SELECT text, latex FROM ink_transcriptions_fts WHERE ink_transcriptions_fts MATCH ?"
        assert connection.execute(fts, ("antiderivative",)).fetchall() == [(cloud["text"], cloud["latex"])]
        assert connection.execute(fts, ("draft",)).fetchall() == []
    with pytest.raises(ValueError, match="Unknown cluster"):
        ink_save_transcriptions([{**cloud, "text": "uncommitted"}, {**cloud, "cluster_id": "unknown"}])
    assert active_ink_strokes(sync_db)["a"]["transcription"]["text"] == cloud["text"]


@pytest.mark.parametrize("legacy_storage", [False, True])
def test_locally_synced_ocr_draft_can_be_upgraded(sync_db, legacy_storage):
    members = ["a", "b"]
    draft = {"clusterId": "ocr:a", "strokeIds": members, "text": "local draft", "latex": "", "source": "local-ocr",
             "bbox": {"minX": 9, "minY": 19, "maxX": 37, "maxY": 45}, "updatedAt": 125}
    active = active_ink_strokes(sync_db)
    operations = [operation("strokes", name, {**active[name], "dirty": True,
                            "cluster_id": "ocr:a", "transcription": draft}, 126) for name in members]
    sync_db.append_operations("local", operations)
    if legacy_storage:
        with sqlite3.connect(sync_db.path) as connection:
            connection.executemany("UPDATE operations SET payload = ? WHERE owner = ? AND op_id = ?",
                                   [(json.dumps(op), "local", op["opId"]) for op in operations])
    assert ink_get_dirty_clusters(110)["groups"][0]["clusters"][0]["cluster_id"] == "ocr:a"
    assert ink_export_markdown(DOC, include_attachments=True, include_base64_images=True)["transcriptions"][0]["text"] == "local draft"
    ink_save_transcriptions([{"cluster_id": "ocr:a", "text": "cloud result", "source": "cloud-vlm"}])
    assert ink_export_markdown(DOC, include_attachments=True, include_base64_images=True)["transcriptions"][0]["text"] == "cloud result"


def test_write_handwritten_note_is_synced_as_editable_ai_layer_strokes(sync_db):
    result = ink_write_handwritten_note(TARGET, "Note 2 + \u221a4\n\u4e2d", -12, 15, {"size": 16, "color": "#112233"})
    assert result["layerId"] == "ai-notes" and result["doc_id"] == DOC
    strokes = active_ink_strokes(sync_db)
    vectors = [strokes[stroke_id] for stroke_id in result["strokeIds"]]
    assert len(vectors) > 10
    assert all(stroke["targetId"] == TARGET and stroke["layerId"] == "ai-notes" and
               stroke["brush"]["color"] == "#112233" and stroke["points"] and not stroke["dirty"] for stroke in vectors)
    assert result["bbox"]["maxY"] > 50
    assert len(ink_render_page_overview(DOC, TARGET)["legend"]) == 2


def test_mcp_reads_compact_strokes_and_replays_metadata_patches(sync_db):
    points = [{"x": 17.25, "y": 29.5, "pressure": .4, "timestamp": 10},
              {"x": 20.75, "y": 35.25, "pressure": .8, "timestamp": 20}]
    compact_value = {"id": "compact-mcp", "targetId": TARGET, "layerId": "annotation",
                     "brush": {"kind": "gel", "size": 2}, "compactPoints": encode_compact_points(points)}
    stale_patch = {"opId": "111-compact-mcp", "documentId": DOC, "collection": "strokes",
                   "entityId": "compact-mcp", "action": "patch", "timestamp": 112,
                   "value": {"transcription": {"text": "stale"}}}
    latest_patch = {**stale_patch, "opId": "120-compact-mcp", "timestamp": 120,
                    "value": {"transcription": {"text": "recognized"}, "dirty": False}}
    sync_db.append_operations("local", [
        operation("strokes", "compact-mcp", compact_value, 115), stale_patch, latest_patch,
    ])

    with database() as (store, owner):
        live = {stroke["id"]: stroke for _, _, stroke in live_entities(
            store, owner, ("strokes",), DOC, target_id=TARGET)["strokes"]}
        rendered = {stroke[2]["id"]: stroke[2] for stroke in render_strokes(store, owner, DOC, TARGET)}

    for strokes in (live, rendered):
        decoded = strokes["compact-mcp"]
        assert decoded["points"] == decode_compact_points(encode_compact_points(points))
        assert "compactPoints" not in decoded
        assert decoded["transcription"] == {"text": "recognized"}
        assert decoded["dirty"] is False

    sync_db.append_operations("local", [operation("strokes", "compact-mcp", None, 130)])
    with database() as (store, owner):
        assert all(stroke["id"] != "compact-mcp" for _, _, stroke in
                   live_entities(store, owner, ("strokes",), DOC, target_id=TARGET)["strokes"])


def test_export_has_highlights_markdown_transcription_and_owned_attachments(sync_db):
    ink_save_transcriptions([{"cluster_id": "ocr:a", "text": "an integral", "latex": "x^2", "source": "cloud-vlm"}])
    bundle = ink_export_markdown(DOC, include_attachments=True, include_base64_images=True)
    assert bundle["title"] == "Calculus notes"
    assert bundle["highlights"][0]["id"] == "highlight"
    assert "Remember: $x^2$" in bundle["markdown"]
    assert "an integral" in bundle["markdown"] and "$$\nx^2\n$$" in bundle["markdown"]
    assert bundle["attachments"][0]["data_base64"] == b64encode(b"%PDF-1.7\n").decode()
    assert bundle["attachments"][1]["path"] == "attachments/image-1.png"
    without = ink_export_markdown(DOC, include_transcriptions=False, include_attachments=True, include_base64_images=True)
    assert "an integral" not in without["markdown"] and without["transcriptions"] == []


@pytest.mark.parametrize("argv", [["-m", "mcp.ink_mcp_server"], ["mcp/ink_mcp_server.py"]])
def test_json_rpc_over_stdio(sync_db, argv, monkeypatch):
    token = "stdio-test-reference"
    monkeypatch.setenv("INKOS_MCP_TOKEN", token)
    with sync_db.transaction(write=True) as run:
        run("""INSERT INTO mcp_sessions(token_hash, user_id, scope, issued_at)
               VALUES (?, 'local', 'read', 1)""", (sha256(token.encode()).hexdigest(),))
    requests = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                                                    "clientInfo": {"name": "test", "version": "1"}}},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/list"},
        {"id": "3", "method": "tools/call", "params": {"name": "extract_content",
                                                       "arguments": {"operation": "preview", "canvasTargetId": TARGET}}},
        {"id": 4, "method": "tools/call", "params": {"name": "batch_edit", "arguments": {"ops": []}}},
    ]
    stdin = "\n".join(json.dumps({"jsonrpc": "2.0", **request}) for request in requests) + "\ninvalid json\n"
    process = subprocess.run([sys.executable, *argv], input=stdin, encoding="utf-8", capture_output=True,
                             cwd=Path(__file__).resolve().parents[2], check=True, timeout=15)
    assert not process.stderr
    replies = [json.loads(line) for line in process.stdout.splitlines()]
    assert [reply["id"] for reply in replies] == [1, 2, "3", 4, None]
    assert replies[0]["result"]["protocolVersion"] == "2025-03-26"
    assert {tool["name"] for tool in replies[1]["result"]["tools"]} == set(TOOLS)
    assert all(tool["inputSchema"]["type"] == "object" for tool in replies[1]["result"]["tools"])
    assert replies[2]["result"]["content"][1]["type"] == "image"
    assert image(replies[2]["result"]["structuredContent"]).format == "PNG"
    assert replies[3]["error"]["code"] == -32602
    assert replies[4]["error"]["code"] == -32700


def test_can_initialize_empty_store_before_sync_server(tmp_path, monkeypatch):
    path = tmp_path / "fresh" / "inkos.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    assert ink_get_dirty_clusters() == {"groups": []}
    result = ink_write_handwritten_note("board:demo", "A", 0, 0)
    db = Database(f"sqlite:///{path}")
    db.initialize()
    assert [entry["entityId"] for entry in db.read_operations("local", 0, 10)[0]] == result["strokeIds"]


DAY = "2026-12-06"
PAGE_2 = f"pdf-page:{DOC}:2"
POSITION = {"x": 30, "y": 40}
HIGHLIGHT_BOX = {"minX": 30, "minY": 50, "maxX": 100, "maxY": 62}


@pytest.mark.parametrize("separator", ["..", "/"])
def test_time_ranges_include_local_day_end_and_support_iso_offsets(separator):
    start, end = parse_time_range(DAY)
    assert start == parse_since_timestamp("2026-12-05T16:00:00Z")
    assert end - start == 86_399_999
    assert parse_time_range(start) == (start, start)
    assert parse_time_range(f"2026-12-05{separator}{DAY}") == (start - 86_400_000, end)
    assert parse_time_range(f"2026-12-06T04:00:00+08:00{separator}2026-12-06T04:00:00.001+08:00") == (
        start + 14_400_000, start + 14_400_001)
    assert parse_time_range("2026-03-08", "America/New_York")[1] - parse_since_timestamp(
        "2026-03-08", "America/New_York") == 23 * 3_600_000 - 1
    with pytest.raises(ValueError, match="range end"):
        parse_time_range(f"{DAY}{separator}2026-12-05")


def test_changes_only_return_touched_targets_and_use_latest_entity_time(sync_db):
    start, end = parse_time_range(DAY)
    sync_db.append_operations("local", [
        operation("strokes", "page-2-ink", {**stroke(10, 20, PAGE_2), "createdAt": start}, start - 1),
        operation("notes", "page-2-note", {"targetId": PAGE_2, "content": "New note", "updatedAt": end}, start - 1),
        operation("clips", "page-2-clip", {"targetId": PAGE_2, "sourceDocId": DOC, "sourcePage": 1}, end),
        operation("images", "page-2-image", {"targetId": PAGE_2, "layerId": "annotation"}, start),
        operation("strokes", "page-2-highlight", {**stroke(10, 110, PAGE_2, "highlighter"), "text": "Read this"}, start),
        operation("strokes", "page-2-ai", {**stroke(80, 80, PAGE_2), "layerId": "ai-notes"}, start),
        operation("notes", "later", {"targetId": f"pdf-page:{DOC}:3", "content": "Later"}, end + 1),
    ])
    result = ink_get_changes_by_date(DAY, DOC)
    assert result["summary"] == {"documents": 1, "targets": 1, "clusters": 1, "notes": 1, "clips": 1, "highlights": 1}
    document, = result["documents"]
    assert (document["doc_id"], document["title"], document["kind"]) == (DOC, "Calculus notes", "pdf")
    target, = document["targets"]
    assert (target["target_id"], target["page"], target["ai_strokes_count"]) == (PAGE_2, 2, 1)
    assert target["clusters"][0] == {"cluster_id": "ocr:page-2-ink", "bbox": stroke(10, 20)["bbox"],
                                     "strokeCount": 1, "updatedAt": start, "dirty": True, "transcription": None}
    assert target["notes"][0]["updatedAt"] == end and target["notes"][0]["content"] == "New note"
    assert target["clips"][0]["sourcePage"] == 1
    assert target["highlights"][0]["text"] == "Read this"
    assert target["images"][0]["id"] == "page-2-image"
    assert {target["page"] for target in ink_get_changes_by_date(f"{DAY}/2026-12-07")["documents"][0]["targets"]} == {2, 3}
    assert ink_get_changes_by_date(DAY, "unknown")["documents"] == []


def test_export_page_and_date_filters_are_read_only(sync_db, monkeypatch):
    start, _ = parse_time_range(DAY)
    for page in range(2, 7):
        target = f"pdf-page:{DOC}:{page}"
        sync_db.append_operations("local", [operation("notes", f"note-{page}", {"targetId": target, "content": f"Note {page}"}, start)])
    sync_db.append_operations("local", [operation("clips", "clip-2", {"targetId": PAGE_2, "sourceDocId": DOC, "sourcePage": 1}, start)])
    before = sync_db.read_operations("local", 0, 500)
    assert [parse_target_page(item["targetId"]) for item in ink_export_markdown(DOC, "1,3-5")["notes"]] == [1, 3, 4, 5]
    assert [item["id"] for item in ink_export_markdown(DOC, [1])["notes"]] == ["note"]
    assert [item["id"] for item in ink_export_markdown(DOC, [PAGE_2])["notes"]] == ["note-2"]
    dated = ink_export_markdown(DOC, DAY)
    assert len(dated["notes"]) == 5 and dated["highlights"] == []
    assert dated["clips"][0]["id"] == "clip-2" and "## Clips" in dated["markdown"]
    assert dated["filter"]["start_ms"] == start and "## Attachments" not in dated["markdown"]
    assert sync_db.read_operations("local", 0, 500) == before


def test_export_strips_base64_images_by_default_and_preserves_opt_in(sync_db):
    huge = "data:image/png;base64," + ("a" * 250_000)
    sync_db.append_operations("local", [operation("notes", "image-note", {
        "targetId": TARGET, "content": f"Before {huge} after"}, 120)])

    compact = ink_export_markdown(DOC)
    compact_image = next(item for item in compact["images"] if item["id"] == "image")
    assert compact_image["imageDataUrl"] == "[摘录卡片 P.1 · 可用 ink_render_page_overview 查看原图]"
    assert "data:image/" not in compact["markdown"]
    compact_note = next(item for item in compact["notes"] if item["id"] == "image-note")
    assert "[摘录卡片 P.1 · 可用 ink_render_page_overview 查看原图]" in compact_note["content"]
    assert len(json.dumps(compact, ensure_ascii=False)) < 20_000

    full = ink_export_markdown(DOC, include_base64_images=True)
    full_image = next(item for item in full["images"] if item["id"] == "image")
    assert full_image["imageDataUrl"] == "data:image/png;base64,aW1hZ2U="
    assert huge in next(item for item in full["notes"] if item["id"] == "image-note")["content"]


@pytest.mark.parametrize("original", [[], [{"id": key} for key in ("base", "main", "annotation", "ai-notes")]])
def test_first_ai_layer_keeps_implicit_page_and_human_ink_below_tape(original):
    human = stroke(0, 0)
    tape = {**stroke(0, 0), "layerId": "ai-student"}
    layers = [*original, {"id": "ai-student", "isAiLayer": True}]
    stack = list(_layer_stack([human, tape], [], [], [], layers))
    assert stack[0][0] == "base"
    assert [(key, entries) for key, _, entries in stack if entries] == [
        ("tool:gel", [("stroke", human)]), ("ai-student", [("stroke", tape)]),
    ]


def test_render_recency_mutes_only_old_ink_and_legend(sync_db):
    start = parse_since_timestamp(DAY)
    old = stroke(10, 20, PAGE_2, cluster_id="mixed")
    recent = {**stroke(12, 37, PAGE_2, cluster_id="mixed"), "createdAt": start}
    old["brush"]["size"] = recent["brush"]["size"] = 8
    recent["brush"]["color"] = "#ec4910"
    unrelated = stroke(120, 80, PAGE_2)
    sync_db.append_operations("local", [operation("strokes", "old", old), operation("strokes", "recent", recent),
                                         operation("strokes", "unrelated", unrelated)])
    overview = ink_render_page_overview(DOC, PAGE_2, highlight_since=DAY)
    assert overview["highlight_since_ms"] == start
    assert [mark["isRecent"] for mark in overview["legend"]] == [True, False]
    svg = ink_render_page_overview(DOC, PAGE_2, "svg", start)["svg"]
    assert all(color in svg for color in ("#b8bec8", "#ec4910", "#94a3b8", "#d7172f"))
    assert svg.index("#b8bec8") < svg.index("#ec4910")
    for pixels in (image(overview), image(ink_render_region("mixed", highlight_since=start))):
        colors = {color for _, color in pixels.convert("RGB").getcolors(pixels.width * pixels.height)}
        assert (236, 73, 16) in colors and (37, 51, 74) not in colors
        assert any(225 <= r <= 240 and r < g < b <= 245 for r, g, b in colors)


def snapshot_state(db, snapshot_id):
    return next(snapshot["state"] for snapshot in db.list_snapshots("local", DOC) if snapshot["id"] == snapshot_id)


def test_postgres_snapshot_summaries_stream_state_rows():
    def lookup_table(sql, params):
        assert "FROM information_schema.tables" in sql and params == ("snapshots",)
        return Mock(fetchone=Mock(return_value=(1,)))

    connection = Mock(spec=["execute", "cursor"])
    connection.execute.side_effect = lookup_table
    cursor = MagicMock(spec=["__enter__", "__exit__", "stream"])
    connection.cursor.return_value = cursor
    cursor.__enter__.return_value = cursor
    rows = [
        {"id": "newer", "created_at": 20, "state": json.dumps({
            "metadata": {"reason": "manual", "tool": "legacy", "summary": "Before cleanup"},
            "documents": [{}], "strokes": [{}, {}], "notes": {"old": {}}, "clips": None, "images": "old",
        })},
        {"id": "older", "created_at": 10, "state": json.dumps({"metadata": "old", "clips": [{}]})},
    ]
    cursor.stream.return_value = (row for row in rows)

    assert list_snapshots(StoreConnection(connection, postgres=True), "local", DOC, limit=2) == [
        {"id": "newer", "createdAt": 20, "reason": "manual", "tool": "legacy", "summary": "Before cleanup",
         "counts": {"documents": 1, "strokes": 2, "notes": 0, "clips": 0, "images": 0}},
        {"id": "older", "createdAt": 10, "reason": None, "tool": None, "summary": None,
         "counts": {"documents": 0, "strokes": 0, "notes": 0, "clips": 1, "images": 0}},
    ]
    cursor.stream.assert_called_once()
    sql, params = cursor.stream.call_args.args
    assert " ".join(sql.split()) == (
        "SELECT id, created_at, state FROM snapshots WHERE owner = %s AND doc_id = %s "
        "ORDER BY created_at DESC, id DESC LIMIT %s"
    )
    assert tuple(params) == ("local", DOC, 2)
    cursor.__exit__.assert_called_once()


def test_add_annotations_capture_pre_write_state_and_seed_glyph_geometry(sync_db):
    handwriting = ink_add_annotation(DOC, TARGET, "handwriting", POSITION, "A + \u03c0 \u4e2d")
    typed = ink_add_annotation(DOC, TARGET, "typed", POSITION, "**Read me**")
    active = active_ink_strokes(sync_db)
    strokes = [active[stroke_id] for stroke_id in handwriting["strokeIds"]]
    assert all(s["aiAnnotationId"] == handwriting["annotation_id"] and not s["dirty"] and s["layerId"] == "ai-notes" for s in strokes)
    assert all(p["pressure"] != s["points"][len(s["points"]) // 2]["pressure"] for s in strokes if len(s["points"]) > 3 for p in s["points"][:1])
    def points(seed):
        return [s["points"] for s in make_strokes(TARGET, "A + \u03c0 \u4e2d", 30, 40, 24, "#1f467e", 1, 200, seed=seed)]
    assert points(1) == points(1) and points(1) != points(2)
    before_ink = snapshot_state(sync_db, handwriting["snapshot_id"])
    assert before_ink["metadata"]["tool"] == "ink_add_annotation" and before_ink["metadata"]["auto"]
    assert not {stroke["id"] for stroke in before_ink["strokes"]}.intersection(handwriting["strokeIds"])
    note = typed["note"]
    assert note["id"] == typed["annotation_id"] and note["lineHeight"] == "paper" and note["layerId"] == "ai-notes"
    assert not note["collapsed"] and (note["fontSize"], note["width"], note["height"]) == (16, 320, 120)
    before_typed = snapshot_state(sync_db, typed["snapshot_id"])
    assert note["id"] not in {n["id"] for n in before_typed["notes"]}
    assert {s["id"] for s in before_typed["strokes"]}.issuperset(handwriting["strokeIds"])
    snapshots = ink_list_snapshots(DOC, limit=1)["snapshots"]
    assert snapshots[0]["id"] == typed["snapshot_id"] and snapshots[0]["reason"] == "pre-ai-write"
    assert snapshots[0]["counts"]["notes"] == 1 and "state" not in snapshots[0]


def test_upsert_text_note_and_add_highlight(sync_db):
    initial = ink_upsert_text_note(DOC, TARGET, "draft", x=0, font_size=20)
    original = initial["note"]
    assert initial["action"] == "created" and (original["x"], original["y"], original["fontSize"]) == (0, 40, 20)
    assert original["id"] not in {note["id"] for note in snapshot_state(sync_db, initial["snapshot_id"])["notes"]}
    updated = ink_upsert_text_note(DOC, TARGET, "revised", note_id=original["id"], height=175)
    note = updated["note"]
    assert updated["action"] == "updated" and (note["content"], note["height"], note["fontSize"]) == ("revised", 175, 20)
    assert note["createdAt"] == original["createdAt"] < note["updatedAt"]
    assert original in snapshot_state(sync_db, updated["snapshot_id"])["notes"]
    result = ink_add_highlight(DOC, TARGET, HIGHLIGHT_BOX, text="in the export")
    highlight = active_ink_strokes(sync_db)[result["highlight_id"]]
    assert highlight["brush"]["kind"] == "highlighter" and highlight["brush"]["size"] == 12
    assert highlight["brush"]["opacity"] == 0.35 and not highlight["dirty"] and highlight["layerId"] == "ai-notes"
    assert all(point["y"] == 56 for point in highlight["points"])
    assert highlight not in snapshot_state(sync_db, result["snapshot_id"])["strokes"]
    assert "in the export" in ink_export_markdown(DOC)["markdown"]


def test_upsert_rejects_cross_document_id_and_can_recreate_a_deleted_note(sync_db):
    created = ink_upsert_text_note(DOC, TARGET, "draft", note_id="stable-note")
    with pytest.raises(ValueError, match="note ID belongs to another document"):
        ink_upsert_text_note("other", "board:other", "bad destination", note_id="stable-note")
    assert not ink_list_snapshots("other")["snapshots"]
    assert created["note"] in ink_export_markdown(DOC)["notes"]
    ink_manage_ai_layer(DOC, "delete", item_ids=["stable-note"])
    recreated = ink_upsert_text_note(DOC, TARGET, "back again", note_id="stable-note")
    assert recreated["action"] == "created" and recreated["note"] in ink_export_markdown(DOC)["notes"]


def test_ai_layer_manages_groups_and_never_mutates_user_items(sync_db):
    handwriting = ink_add_annotation(DOC, TARGET, "handwriting", POSITION, "AB")
    typed = ink_add_annotation(DOC, TARGET, "typed", POSITION, "AI")
    other_page = ink_upsert_text_note(DOC, PAGE_2, "Other page")["note"]
    annotation = handwriting["annotation_id"]
    listed = ink_manage_ai_layer(DOC, "list", TARGET)
    assert {s["id"] for s in listed["strokes"]} == set(handwriting["strokeIds"])
    assert listed["notes"] == [typed["note"]] and listed["annotations"][0]["annotation_id"] == annotation
    original_strokes = active_ink_strokes(sync_db)
    original_snapshots = ink_list_snapshots(DOC)
    operations = sync_db.read_operations("local", 0, 500)
    for action in ("delete", "move"):
        for protected_id in ("a", "note"):
            with pytest.raises(ValueError, match="Refused: cannot modify or delete user items outside the ai-notes layer"):
                ink_manage_ai_layer(DOC, action, item_ids=[annotation, protected_id], dx=2, dy=-3)
    assert ink_list_snapshots(DOC) == original_snapshots and sync_db.read_operations("local", 0, 500) == operations
    moved = ink_manage_ai_layer(DOC, "move", item_ids=[annotation, typed["annotation_id"]], dx=2, dy=-3)
    assert set(moved["affected_stroke_ids"]) == set(handwriting["strokeIds"])
    assert moved["affected_note_ids"] == [typed["annotation_id"]]
    before_move = snapshot_state(sync_db, moved["snapshot_id"])
    assert typed["note"] in before_move["notes"]
    moved_note = ink_manage_ai_layer(DOC, "list", TARGET)["notes"][0]
    assert (moved_note["x"], moved_note["y"]) == (32, 37)
    for stroke_id in handwriting["strokeIds"]:
        old, new = original_strokes[stroke_id], active_ink_strokes(sync_db)[stroke_id]
        assert old in before_move["strokes"]
        assert new["bbox"]["minY"] == old["bbox"]["minY"] - 3
        assert new["points"][0]["x"] == old["points"][0]["x"] + 2
    deleted = ink_manage_ai_layer(DOC, "delete", item_ids=[annotation])
    assert set(deleted["affected_stroke_ids"]) == set(handwriting["strokeIds"])
    cleared = ink_manage_ai_layer(DOC, "clear", TARGET)
    assert cleared["affected_note_ids"] == [typed["annotation_id"]]
    assert ink_manage_ai_layer(DOC, "list")["notes"] == [other_page]
    assert active_ink_strokes(sync_db) == {key: original_strokes[key] for key in ("a", "b", "c", "highlight")}
    assert any(note["id"] == "note" for note in ink_export_markdown(DOC)["notes"])


def test_failed_write_rolls_back_snapshot_and_entities(sync_db, monkeypatch):
    original = server.append_operations

    def fail_after_append(store, owner, operations):
        row = store.execute("SELECT state FROM snapshots WHERE owner = ? AND doc_id = ?", (owner, DOC)).fetchone()
        assert len(json.loads(row["state"])["notes"]) == 1
        original(store, owner, operations)
        raise RuntimeError("forced write failure")

    monkeypatch.setattr(server, "append_operations", fail_after_append)
    with pytest.raises(RuntimeError, match="forced write failure"):
        ink_add_annotation(DOC, TARGET, "typed", POSITION, "rolled back")
    assert ink_list_snapshots(DOC)["snapshots"] == []
    assert [note["id"] for note in ink_export_markdown(DOC)["notes"]] == ["note"]


def test_transcription_and_legacy_handwriting_capture_before_write(sync_db):
    payload = {"cluster_id": "ocr:a", "text": "recognized", "source": "cloud-vlm"}
    assert ink_save_transcriptions([payload]) == {"saved": ["ocr:a"], "skipped": []}
    snap, = ink_list_snapshots(DOC)["snapshots"]
    assert snap["tool"] == "ink_save_transcriptions"
    assert "transcription" not in next(s for s in snapshot_state(sync_db, snap["id"])["strokes"] if s["id"] == "a")
    assert ink_save_transcriptions([{**payload, "source": "local-ocr"}]) == {"saved": [], "skipped": ["ocr:a"]}
    assert len(ink_list_snapshots(DOC)["snapshots"]) == 1
    result = ink_write_handwritten_note(TARGET, "Legacy", 0, 0)
    assert set(result) == {"doc_id", "target_id", "layerId", "bbox", "strokeIds"}
    assert ink_list_snapshots(DOC)["snapshots"][0]["tool"] == "ink_write_handwritten_note"


def test_blob_volume_ownership_and_legacy_fallback(sync_db, tmp_path, monkeypatch):
    monkeypatch.delenv("INKOS_MCP_DB_PATH")
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{sync_db.path}")
    monkeypatch.setenv("INKOS_BLOB_DIR", str(tmp_path))
    source = b"%PDF-1.7\n"
    key = sha256(source).hexdigest()
    with database() as (db, owner):
        assert read_blob(db, owner, key) == source
        assert read_blob(db, owner, "../not-a-blob") is None
        (tmp_path / key).write_bytes(b"volume data")
        assert read_blob(db, owner, key) == b"volume data"
        assert read_blob(db, "other-owner", key) is None
    assert b64decode(ink_export_markdown(DOC, include_attachments=True, include_base64_images=True)["attachments"][0]["data_base64"]) == b"volume data"


def test_generic_operations_update_metadata_and_hide_deleted_document(sync_db):
    with database(write=True) as (store, owner):
        operations = [operation("folders", "folder", {"name": "Folder"}, 120),
                      operation("documents", DOC, None, 121)]
        assert append_operations(store, owner, operations) == [9, 10]
        assert append_operations(store, owner, operations) == [9, 10]
    assert ink_get_dirty_clusters()["groups"] == []
    with database() as (store, owner):
        assert not live_entities(store, owner, ("notes", "images"), DOC)
        folder = store.execute("SELECT payload FROM metadata WHERE owner = ? AND kind = 'folders'", (owner,)).fetchone()
        assert json.loads(folder["payload"]) == {"id": "folder", "name": "Folder", "updatedAt": 120}
    with database(write=True) as (store, owner):
        append_operations(store, owner, [operation("documents", DOC, {"title": "Restored", "kind": "pdf"}, 122)])
    assert ink_export_markdown(DOC)["title"] == "Restored"


def test_append_operations_normalizes_transcription_and_accepts_legacy_retry(sync_db):
    legacy = operation("strokes", "a", {**stroke(10, 20), "transcription": {"strokeIds": ["b", "a", "a"]}}, 120)
    with database(write=True) as (store, owner):
        [cursor] = append_operations(store, owner, [legacy])
        params = (owner, legacy["opId"])
        row = store.execute("SELECT payload FROM operations WHERE owner = ? AND op_id = ?", params).fetchone()
        stored = json.loads(row["payload"])
        assert stored["value"]["transcription"] == {"strokeCount": 2, "strokeHash": "10f3abd2d74cf0b6"}
        assert append_operations(store, owner, [legacy]) == [cursor]

        store.execute("UPDATE operations SET payload = ? WHERE owner = ? AND op_id = ?", (json.dumps(legacy), *params))
        assert append_operations(store, owner, [stored]) == [cursor]


WORKSPACE = "study"
CANVAS = "workspace-canvas:study:review"
VIRTUAL_PAGE = f"pdf-page:{DOC}:7001"
SCRATCH_PAGE = f"pdf-scratch-page:{DOC}:1"
CHILD_DOCX_PAGE = "docx-page:handout:2"
LINK_BOX = {"minX": 20, "minY": 20, "maxX": 48, "maxY": 44}


def anchors():
    return ({"docId": DOC, "targetId": TARGET, "bbox": LINK_BOX, "kind": "pdf-region", "pageNumber": 1},
            {"docId": WORKSPACE, "targetId": CANVAS, "bbox": LINK_BOX, "kind": "canvas-selection"})


@pytest.fixture
def study_db(sync_db):
    canvas = {"id": "review", "kind": "canvas", "label": "Review board", "targetId": CANVAS, "createdAt": 101,
              "paperOverride": {"pattern": "blank", "tone": "chalkboard", "spacing": 28, "opacity": .85}}
    pdf = {"id": DOC, "kind": "pdf", "sourceType": "pptx", "label": "Lecture deck", "groupId": "lectures", "createdAt": 101}
    companion = {"id": "notes", "kind": "companion", "label": "Companion notes", "createdAt": 101}
    group = {"id": "lectures", "name": "Lectures", "order": 0}
    panes = [{"paneId": "p0", "resourceId": DOC}, {"paneId": "p1", "resourceId": "notes", "companionMode": "canvas",
              "activeCanvasResourceId": "review"}]
    config = {"version": 1, "isStudyWorkspace": True, "resources": [pdf, canvas, companion], "groups": [group],
              "panes": panes, "layout": "split-2", "ratios": {"horizontal": .5}, "focusedPaneId": "p0", "focusedDocId": DOC}
    source_hash = sha256(b"%PDF-1.7\n").hexdigest()
    start, _ = parse_time_range(DAY)
    source, destination = anchors()
    sync_db.append_operations("local", [
        operation("documents", WORKSPACE, {"title": "Exam prep", "kind": "board", "workspace": config}, 200, WORKSPACE),
        operation("documents", DOC, {"title": "Calculus notes", "kind": "pdf", "sourceSha256": source_hash,
                                     "pageCount": 2, "virtualPages": [{"id": 7001, "afterPage": 1, "paper": "grid"}]}, 201),
        operation("documents", "handout", {"title": "Handout", "kind": "docx", "pageCount": 2,
                                            "parentWorkspaceId": WORKSPACE}, 202, "handout"),
        operation("documents", "standalone", {"title": "Independent", "kind": "board"}, 203, "standalone"),
        operation("spatialLinks", "first-link", {"workspaceId": WORKSPACE, "from": source, "to": destination,
                                                 "label": "Review derivation", "kind": "link", "createdAt": start}, start, WORKSPACE),
        *[operation("notes", entity_id, {"targetId": target, "content": f"Text in {entity_id}",
                                         "x": 70, "y": 100, "width": 170, "height": 48}, start, owner_doc)
          for entity_id, target, owner_doc in (("page", TARGET, DOC), ("scratch", SCRATCH_PAGE, DOC),
                                              ("canvas", CANVAS, WORKSPACE), ("virtual", VIRTUAL_PAGE, DOC),
                                              ("docx", CHILD_DOCX_PAGE, "handout"),
                                              ("independent", "board:standalone", "standalone"))],
    ])
    return sync_db


@pytest.mark.parametrize(("target", "owner", "page", "category"), [
    ("board:study", WORKSPACE, None, "virtual_note_pages_boards"),
    (CANVAS, WORKSPACE, None, "workspace_canvases"),
    (TARGET, DOC, 1, "page_annotations"),
    (CHILD_DOCX_PAGE, "handout", 2, "page_annotations"),
    (SCRATCH_PAGE, DOC, 1, "page_scratch_notes"),
    (f"pdf-scratch-doc:{DOC}", DOC, None, "workspace_canvases"),
    (VIRTUAL_PAGE, DOC, 7001, "virtual_note_pages_boards"),
])
def test_study_target_formats_and_resource_scope(study_db, target, owner, page, category):
    assert document_id_for_target(target) == owner
    assert parse_target_page(target) == page
    with database() as (db, account):
        ws = resolve_workspace(db, account, doc_id=DOC)
        assert ws.id == WORKSPACE and ws.doc_ids == {WORKSPACE, DOC, "handout"}
        assert target_category(target, ws.documents[owner]) == category
    result = ink_render_page_overview(doc_id=DOC, target_id=target)
    assert result["doc_id"] == owner and result["workspace_id"] == WORKSPACE


def test_workspace_overview_and_account_focus(study_db):
    listed = {row["workspace_id"]: row for row in ink_get_workspace_overview()["workspaces"]}
    assert set(listed) == {WORKSPACE, "standalone"}
    assert [listed[WORKSPACE][key] for key in ("resource_count", "canvas_count", "group_count", "spatial_link_count")] == [2, 1, 1, 1]
    details = ink_get_workspace_overview(doc_id=DOC)
    assert details["workspace_id"] == WORKSPACE and details["layout"] == "split-2"
    assert details["groups"][0]["name"] == "Lectures" and details["panes"][1]["resourceId"] == "notes"
    pdf = next(resource for resource in details["resources"] if resource["id"] == DOC)
    assert pdf["pageCount"] == 2 and pdf["blobAvailable"] and pdf["sourceType"] == "pptx"
    assert details["canvases"][0]["targetId"] == CANVAS
    assert [page["targetId"] for page in details["virtual_note_pages"]] == [VIRTUAL_PAGE]
    assert details["spatialLinks"][0]["endpoints"]["to"]["title"] == "Review board"
    assert details["snapshot_count"] == 0
    assert ink_get_current_focus()["focused"] is False
    session = {"id": "__session_state__", "kind": "session-state", "view": "workspace", "openWorkspaceIds": [WORKSPACE],
               "activeWorkspaceId": WORKSPACE, "activeDocId": DOC, "activePage": 2, "deviceId": "test", "updatedAt": 280}
    study_db.put_session_state("another-owner", {**session, "activeWorkspaceId": "standalone"})
    study_db.put_session_state("local", session)
    focus = ink_get_current_focus()
    assert (focus["workspace_title"], focus["pane_id"], focus["resource_id"], focus["active_doc_title"]) == (
        "Exam prep", "p0", DOC, "Calculus notes")
    assert (focus["page"], focus["target_id"], focus["sessionState"]) == (2, VIRTUAL_PAGE, session)


def test_focus_without_session_table_and_legacy_session_operation(tmp_path, monkeypatch):
    path = tmp_path / "mcp-only.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    assert ink_get_current_focus()["sessionState"] is None
    session = {"id": "__session_state__", "view": "workspace", "activeWorkspaceId": "legacy", "updatedAt": 100}
    legacy_db = Database(f"sqlite:///{path}")
    legacy_db.initialize()
    legacy_db.append_operations("local", [operation("documents", "legacy", {"kind": "board", "title": "Legacy"}, doc_id="legacy"),
                                          operation("workspaces", "__session_state__", session, doc_id="__session_state__")])
    with database(write=True) as (db, owner):
        db.execute("DROP TABLE account_session_state")
        assert not db.has_table("account_session_state")
    assert ink_get_current_focus()["target_id"] == "board:legacy"


def test_spatial_link_lifecycle_keeps_sync_schema_and_prewrite_snapshots(study_db):
    source, target = anchors()
    legacy = None
    with database(write=True) as (db, owner):
        legacy = create_pre_write_snapshot(db, owner, DOC, tool="legacy")
    initial = ink_manage_spatial_links("list", doc_id=DOC)["links"]
    assert [link["id"] for link in initial] == ["first-link"]
    with pytest.raises(ValueError, match="requested workspace"):
        ink_manage_spatial_links("create", WORKSPACE, source,
                                 {**target, "docId": "standalone", "targetId": "board:standalone"})
    created = ink_manage_spatial_links("create", WORKSPACE, source, target, label="Compare")
    removed = ink_manage_spatial_links("delete", WORKSPACE, link_id=created["link_id"])
    assert ink_manage_spatial_links("list", WORKSPACE)["links"] == initial
    with database() as (db, owner):
        workspace_snapshots = {row[2]["id"]: row[2] for row in live_entities(db, owner, ("workspaceSnapshots",))["workspaceSnapshots"]}
        before_create = workspace_snapshots[created["snapshot_id"]]["payload"]
        before_delete = workspace_snapshots[removed["snapshot_id"]]["payload"]
        assert [link["id"] for link in before_create["spatialLinks"]] == ["first-link"]
        persisted = next(link for link in before_delete["spatialLinks"] if link["id"] == created["link_id"])
        assert set(persisted) == {"id", "workspaceId", "from", "to", "label", "kind", "createdAt"}
        assert persisted["from"] == source and persisted["to"] == target
        assert {doc["id"] for doc in before_create["childDocs"]} == {DOC, "handout"}
    listed = ink_list_snapshots(workspace_id=WORKSPACE)["snapshots"]
    assert {snapshot["id"] for snapshot in listed} == {created["snapshot_id"], removed["snapshot_id"], legacy["id"]}
    assert ink_get_workspace_overview(WORKSPACE)["snapshot_count"] == 3


def test_workspace_changes_and_export(study_db):
    changes = ink_get_changes_by_date(DAY, workspace_id=WORKSPACE)
    scope, = changes["workspaces"]
    assert {key: len(value) for key, value in scope["categories"].items()} == {
        "page_annotations": 2, "page_scratch_notes": 1, "workspace_canvases": 1, "virtual_note_pages_boards": 1,
    }
    assert scope["spatialLinks"][0]["action"] == "put"
    assert {row["doc_id"] for row in changes["documents"]} == {WORKSPACE, DOC, "handout"}
    selected = ink_export_markdown(workspace_id=WORKSPACE, date_or_pages=DAY)
    assert {note["id"] for note in selected["notes"]} == {"page", "scratch", "canvas", "virtual", "docx"}
    assert "Review derivation" in selected["markdown"] and selected["attachments"] == []
    archived = ink_export_markdown(doc_id=DOC, include_attachments=True, include_base64_images=True)
    assert archived["workspace_id"] == WORKSPACE and "Text in canvas" in archived["markdown"]
    part = next(attachment for attachment in archived["attachments"] if attachment["mimeType"] == "application/pdf")
    assert part["docId"] == DOC and b64decode(part["data_base64"]) == b"%PDF-1.7\n"


def test_workspace_vector_annotations_and_compatibility_dispatch(study_db):
    neon = ink_add_annotation(workspace_id=WORKSPACE, target_id=CANVAS, style="neon", color="#ff1155",
                              points=[{"x": 40, "y": 45}, {"x": 90, "y": 55}])
    mask = ink_add_annotation(DOC, VIRTUAL_PAGE, "shape", {"x": 40, "y": 70},
                              shape={"kind": "rounded-rect", "end": {"x": 115, "y": 89}, "fillMode": "both",
                                     "fillColor": "#222233", "maskReveal": True})
    with database() as (db, owner):
        snapshots = {row[2]["id"]: row[2] for row in live_entities(db, owner, ("workspaceSnapshots",))["workspaceSnapshots"]}
    before_mask = snapshots[mask["workspace_snapshot_id"]]["payload"]["strokesByTarget"]
    assert before_mask[CANVAS][0]["id"] == neon["strokeIds"][0] and VIRTUAL_PAGE not in before_mask
    assert before_mask[CANVAS][0]["brush"]["kind"] == "neon"
    assert ink_manage_ai_layer(workspace_id=WORKSPACE, action="move", item_ids=mask["strokeIds"], dx=10)["affected_stroke_ids"] == mask["strokeIds"]
    strokes = ink_manage_ai_layer(workspace_id=WORKSPACE, target_id=VIRTUAL_PAGE)["strokes"]
    assert strokes[0]["shape"]["maskReveal"] is True and strokes[0]["shape"]["revealed"] is False
    assert strokes[0]["shape"]["x1"] == 50
    assert len(TOOLS) == 18 and "ink_write_handwritten_note" not in TOOLS
    with pytest.raises(server.RpcError, match="Unknown tool"):
        server.dispatch("tools/call", {"name": "ink_write_handwritten_note", "arguments": {
            "target_id": CANVAS, "content": "Legacy", "x": 10, "y": 10,
        }})


def test_disk_blob_path_exposed_for_mounted_pdf(study_db, tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_BLOB_DIR", str(tmp_path))
    source = b"%PDF-1.7\n"
    digest = sha256(source).hexdigest()
    assert resolve_blob_path(digest) is None
    with database() as (db, owner):
        workspace = resolve_workspace(db, owner, workspace_id=WORKSPACE)
        assert pdf_source_for_target(db, owner, workspace, TARGET) == source
        path = tmp_path / digest
        path.write_bytes(source)
        assert resolve_blob_path(digest) == path and pdf_source_for_target(db, owner, workspace, TARGET) == path
        assert pdf_source_for_target(db, owner, workspace, VIRTUAL_PAGE) is None
        for unsafe in ("../outside", digest.upper(), f"{digest}/", "0" * 63):
            assert resolve_blob_path(unsafe) is None and read_blob(db, owner, unsafe) is None


def test_scoped_cluster_ids_match_overview_and_region_on_collision(study_db):
    study_db.append_operations("local", [operation("strokes", "other-a", stroke(10, 20, "board:standalone", cluster_id="ocr:a"),
                                                   doc_id="standalone")])
    original = next(group for group in ink_get_dirty_clusters()["groups"] if group["doc_id"] == DOC)
    scoped, = ink_get_dirty_clusters(workspace_id=WORKSPACE)["groups"]
    assert scoped == original
    cluster_id = scoped["clusters"][0]["cluster_id"]
    assert cluster_id.startswith("ink:")
    assert ink_render_page_overview(workspace_id=WORKSPACE, target_id=TARGET)["legend"][0]["cluster_id"] == cluster_id
    assert ink_render_region(cluster_id, workspace_id=WORKSPACE)["target_id"] == TARGET
