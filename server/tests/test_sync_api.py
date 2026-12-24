import gzip
import hashlib
import json
import tracemalloc

from fastapi.testclient import TestClient
import pytest

from server.app.db import Database
from server.app.main import create_app
from server.app.transcription import stroke_fingerprint


@pytest.fixture
def database(tmp_path):
    return Database(f"sqlite:///{tmp_path / 'test.sqlite3'}")


@pytest.fixture
def client(database):
    with TestClient(create_app(database)) as test_client:
        yield test_client


@pytest.fixture
def wave3_workspace():
    return {
        "workspaceId": "workspace-1",
        "boards": [{"id": "board-1", "sources": ["source-1"], "name": None}],
        "sources": [{"id": "source-1", "filename": "课件.pptx", "pageRange": [1, None]}],
        "panes": [{"id": "pane-1", "sourceId": "source-1", "viewport": {"offset": [0, None]}}],
        "layoutPreset": None,
        "spatialLinks": [{"id": "link-1", "ends": [{"paneId": "pane-1", "pageIndex": 0}, None]}],
        "toolWheel": {"slots": [None, {"presetId": "preset-1"}]},
        "toolPresets": [{"id": "preset-1", "settings": {"size": 2, "opacity": None}}],
        "workspaceSnapshots": [{"id": "snapshot-1", "label": None, "selection": []}],
    }


def stroke_op(op_id, *, action="put", timestamp=100):
    entry = {
        "opId": op_id,
        "documentId": "board-1",
        "collection": "strokes",
        "entityId": "stroke-1",
        "action": action,
        "timestamp": timestamp,
    }
    if action == "put":
        entry["value"] = {"id": "stroke-1", "targetId": "board:board-1", "points": [{"x": 1, "y": 2}]}
    return entry


@pytest.mark.parametrize("path", ["/health", "/api/health"])
def test_health(client, path):
    response = client.get(path)
    assert response.status_code == 200
    assert response.json()["status"] == "ok"
    assert response.json()["server_version"] == "0.9.0"
    assert response.json()["api_version"] == "1"


def test_sha256_checked_and_deduplicated(client):
    contents = b"InkOS sample blob"
    key = hashlib.sha256(contents).hexdigest()
    url = f"/api/blobs/{key}"

    def check():
        return client.post("/api/blobs/check", json={"hashes": [key, key]}).json()

    assert check() == {"present": [], "missing": [key]}
    assert client.put(url, content=b"other bytes").status_code == 422
    assert client.get(url).status_code == 404
    assert client.put(url, content=contents).json() == {"sha256": key, "stored": True}
    assert check() == {"present": [key], "missing": []}
    assert client.put(url, content=contents).json() == {"sha256": key, "stored": False}
    assert client.get(url).content == contents


def test_oplog_delta_pagination_and_idempotency(client):
    first, second = stroke_op("one"), stroke_op("two", action="delete", timestamp=101)
    pushed = client.post("/api/sync/ops", json={"operations": [first, second]})
    a, b = pushed.json()["cursors"]
    assert 0 < a < b
    assert client.post("/api/sync/ops", json={"operations": [first]}).json() == {"cursors": [a]}
    assert client.post("/api/sync/ops", json={"operations": [{**first, "timestamp": 102}]}).status_code == 409
    assert client.get("/api/sync/ops", params={"limit": 1}).json() == {
        "operations": [{**first, "cursor": a}], "cursor": a, "hasMore": True,
    }
    assert client.get("/api/sync/ops", params={"since": a}).json() == {
        "operations": [{**second, "cursor": b}], "cursor": b, "hasMore": False,
    }
    assert client.get("/api/sync/ops", params={"since": b}).json() == {
        "operations": [], "cursor": b, "hasMore": False,
    }


def test_cursor_window_empty(client):
    assert client.get("/api/sync/cursor-window").json() == {
        "oldestRetainedCursor": 0, "headCursor": 0,
    }


def test_cursor_window_reports_oldest_and_head(client):
    ops = [stroke_op(f"w-{index}", timestamp=index) for index in range(3)]
    client.post("/api/sync/ops", json={"operations": ops})
    assert client.get("/api/sync/cursor-window").json() == {
        "oldestRetainedCursor": 1, "headCursor": 3,
    }


def test_cursor_expired_returns_409_with_window(client, database):
    ops = [stroke_op(f"e-{index}", timestamp=index) for index in range(3)]
    client.post("/api/sync/ops", json={"operations": ops})
    # 模拟最旧一段已被回收：本地非零游标落到已保留区间之前。
    with database.transaction(write=True) as run:
        run("DELETE FROM operations WHERE cursor = 1")

    fresh = client.get("/api/sync/ops", params={"since": 0})
    assert fresh.status_code == 200  # 全新游标 0 走全量，不判过期

    expired = client.get("/api/sync/ops", params={"since": 1})
    assert expired.status_code == 409
    assert expired.json()["detail"] == {
        "code": "cursor_expired", "oldestRetainedCursor": 2, "headCursor": 3,
    }

    ahead = client.get("/api/sync/ops", params={"since": 99})
    assert ahead.status_code == 409
    assert ahead.json()["detail"]["code"] == "cursor_ahead"


def test_ops_until_window_filter(client):
    ops = [stroke_op(f"u-{index}", timestamp=index) for index in range(4)]
    client.post("/api/sync/ops", json={"operations": ops})
    body = client.get("/api/sync/ops", params={"since": 0, "until": 2}).json()
    assert [op["cursor"] for op in body["operations"]] == [1, 2]
    # until 区间内已取尽；窗口外是否还有 ops 由客户端按 until 边界分段判断。
    beyond = client.get("/api/sync/ops", params={"since": 2, "until": 4}).json()
    assert [op["cursor"] for op in beyond["operations"]] == [3, 4]


def test_repeated_replay_keeps_single_row_per_opid(client, database):
    ops = [stroke_op(f"rep-{index}", timestamp=index) for index in range(5)]
    for _ in range(3):
        response = client.post("/api/sync/ops", json={"operations": ops})
        assert response.status_code == 200
    with database.transaction() as run:
        rows = run("SELECT op_id, COUNT(*) AS c FROM operations GROUP BY op_id").fetchall()
        total = run("SELECT COUNT(*) AS c FROM operations").fetchone()["c"]
    assert len(rows) == 5
    assert all(row["c"] == 1 for row in rows)
    assert total == 5


def test_opid_payload_conflict_returns_details_and_logs_only_hashed_identifiers(client, caplog):
    original = stroke_op("private-op-id")
    assert client.post("/api/sync/ops", json={"operations": [original]}).status_code == 200
    changed = {**original, "value": {"id": "stroke-1", "privateText": "never log this"}}

    response = client.post(
        "/api/sync/ops",
        headers={"X-Client-Request-Id": "request-123"},
        json={"operations": [changed]},
    )

    assert response.status_code == 409
    assert response.json()["detail"] == {
        "code": "conflict",
        "conflictType": "opid_payload_mismatch",
        "opId": "private-op-id",
        "collection": "strokes",
        "action": "put",
    }
    record = next(record for record in caplog.records if record.message == "sync operation conflict")
    assert record.ownerHash == hashlib.sha256(b"local").hexdigest()[:12]
    assert record.opIdHash == hashlib.sha256(b"private-op-id").hexdigest()[:12]
    assert record.collection == "strokes"
    assert record.action == "put"
    assert record.batchSize == 1
    assert record.clientRequestId == "request-123"
    assert record.conflictType == "opid_payload_mismatch"
    assert "private-op-id" not in record.message
    assert "never log this" not in record.message


def test_oplog_default_limit_is_1000_and_returns_1000_ops(client):
    operations = [stroke_op(f"op-{index}", timestamp=index) for index in range(1000)]
    for start in range(0, 1000, 500):
        pushed = client.post("/api/sync/ops", json={"operations": operations[start:start + 500]})
        assert pushed.status_code == 200
    pulled = client.get("/api/sync/ops")
    assert pulled.status_code == 200
    assert len(pulled.json()["operations"]) == 1000
    assert pulled.json()["hasMore"] is False


@pytest.mark.parametrize(
    ("content_sizes", "page_sizes"),
    [
        pytest.param((750_000, 750_000, 750_000), (2, 1), id="splits-at-byte-budget"),
        pytest.param((2_000_001, 100), (1, 1), id="oversized-first-operation-advances-cursor"),
    ],
)
def test_oplog_byte_budget_pagination(client, content_sizes, page_sizes):
    operations = []
    for index, size in enumerate(content_sizes):
        note_id = f"note-{index}"
        operations.append({
            "opId": f"op-{index}",
            "documentId": "board-1",
            "collection": "notes",
            "entityId": note_id,
            "action": "put",
            "timestamp": index,
            "value": {"id": note_id, "targetId": "board:board-1", "content": "x" * size},
        })

    pushed = client.post("/api/sync/ops", json={"operations": operations})
    assert pushed.status_code == 200
    cursors = pushed.json()["cursors"]
    expected = [{**op, "cursor": cursor} for op, cursor in zip(operations, cursors, strict=True)]

    since = offset = 0
    for page_size in page_sizes:
        response = client.get("/api/sync/ops", params={"since": since})
        assert response.status_code == 200
        end = offset + page_size
        page = response.json()
        assert page == {
            "operations": expected[offset:end],
            "cursor": cursors[end - 1],
            "hasMore": end < len(expected),
        }
        assert page["cursor"] > since
        since, offset = page["cursor"], end

    assert offset == len(expected)
    assert client.get("/api/sync/ops", params={"since": since}).json() == {
        "operations": [], "cursor": since, "hasMore": False,
    }


def test_oplog_strips_legacy_transcription_stroke_ids_before_storage(client, database):
    legacy_ids = [f"stroke-{index:04d}" for index in range(900)]
    transcription = {
        "clusterId": "cluster-1",
        "text": "legacy text",
        "latex": "x^2",
        "bbox": {"x": 1, "y": 2, "width": 3, "height": 4},
        "source": "local-ocr",
        "updatedAt": 42,
        "strokeCount": 900,
        "strokeHash": "0123456789abcdef",
        "strokeIds": legacy_ids,
    }
    operation = stroke_op("legacy-transcription")
    operation["value"]["transcription"] = transcription

    assert client.post("/api/sync/ops", json={"operations": [operation]}).status_code == 200
    with database.transaction() as run:
        row = run("SELECT payload FROM operations WHERE op_id = ?", (operation["opId"],)).fetchone()
    expected = {key: value for key, value in transcription.items() if key != "strokeIds"}
    assert json.loads(row["payload"])["value"]["transcription"] == expected
    assert client.get("/api/sync/ops").json()["operations"][0]["value"]["transcription"] == expected


def test_oplog_retries_replace_legacy_ids_for_payload_comparison(client, database):
    # Computed by hashStrokeIds in src/engine/transcriptionFingerprint.ts.
    ids = ["\ue000", "\U00010000", "\u6c49", "\U0001f600", "\u00e9", "a", "e\u0301", "\U00010000"]
    operation = stroke_op("legacy-row")
    operation["value"]["transcription"] = {"strokeIds": ids, "strokeCount": 7}
    compact = {
        **operation,
        "value": {**operation["value"], "transcription": {"strokeCount": 7, "strokeHash": "ae60763789eef41b"}},
    }
    assert stroke_fingerprint([*ids, "\ud800", "\udfff", "\ufffd"]) == (10, "3a9e8bdaea961b86")

    with database.transaction(write=True) as run:
        run("UPDATE sync_sequence SET cursor = ? WHERE id = 1", (1,))
        run("INSERT INTO operations VALUES (?, ?, ?, ?)", (1, "local", operation["opId"], json.dumps(operation)))

    for retry in (operation, compact):
        response = client.post("/api/sync/ops", json={"operations": [retry]})
        assert response.json() == {"cursors": [1]}

    fresh = {**operation, "opId": "new-row"}
    response = client.post("/api/sync/ops", json={"operations": [fresh]})
    assert response.status_code == 200
    fresh_cursor = response.json()["cursors"][0]
    assert client.post("/api/sync/ops", json={"operations": [{**compact, "opId": "new-row"}]}).json() == {
        "cursors": [fresh_cursor],
    }
    changed = {**fresh, "value": {**fresh["value"], "transcription": {"strokeIds": [*ids, "different"]}}}
    assert client.post("/api/sync/ops", json={"operations": [changed]}).status_code == 409
    with database.transaction() as run:
        row = run("SELECT payload FROM operations WHERE cursor = ?", (fresh_cursor,)).fetchone()
    assert json.loads(row["payload"]) == {**compact, "opId": "new-row"}


def test_oplog_legacy_transcription_storage_grows_linearly_with_cluster_size(client, database):
    stored_bytes = []
    last_cursor = 0
    for count in (32, 64):
        ids = [f"stroke-{count}-{index:04d}" for index in range(count)]
        transcription = {"clusterId": f"cluster-{count}", "text": "legacy", "strokeIds": ids}
        operations = []
        for stroke_id in ids:
            op = stroke_op(f"put-{stroke_id}")
            op["entityId"] = stroke_id
            op["value"].update(id=stroke_id, transcription=transcription)
            operations.append(op)

        pushed = client.post("/api/sync/ops", json={"operations": operations})
        assert pushed.status_code == 200
        with database.transaction() as run:
            rows = run("SELECT payload FROM operations WHERE cursor > ?", (last_cursor,)).fetchall()
        assert len(rows) == count
        expected = {
            "clusterId": f"cluster-{count}", "text": "legacy", "strokeCount": count,
            "strokeHash": stroke_fingerprint(ids)[1],
        }
        assert all(json.loads(row["payload"])["value"]["transcription"] == expected for row in rows)
        stored_bytes.append(sum(len(row["payload"].encode("utf-8")) for row in rows))
        last_cursor = pushed.json()["cursors"][-1]

    assert stored_bytes[1] == 2 * stored_bytes[0]


def test_oplog_byte_budget_uses_stripped_legacy_payload_size(client, database):
    operations = []
    legacy_ids = [f"{index:08d}-legacy-stroke-id-xxxxxxxxxxxxxxxx" for index in range(900)]
    for index in range(200):
        operation = stroke_op(f"legacy-page-{index}", timestamp=index)
        operation["entityId"] = f"stroke-{index}"
        operation["value"]["id"] = f"stroke-{index}"
        operation["value"]["transcription"] = {
            "clusterId": "cluster-1", "text": "recognized", "latex": "x^2",
            "bbox": {"minX": 1, "minY": 2, "maxX": 3, "maxY": 4}, "source": "local-ocr", "updatedAt": 42,
            "strokeCount": 900, "strokeHash": "0123456789abcdef", "strokeIds": legacy_ids,
        }
        operations.append(operation)

    with database.transaction(write=True) as run:
        run("UPDATE sync_sequence SET cursor = ? WHERE id = 1", (len(operations),))
        for cursor, op in enumerate(operations, start=1):
            run("INSERT INTO operations VALUES (?, ?, ?, ?)", (cursor, "local", op["opId"], json.dumps(op)))
    page = client.get("/api/sync/ops").json()
    assert len(page["operations"]) == len(operations)
    assert page["hasMore"] is False
    assert all("strokeIds" not in operation["value"]["transcription"] for operation in page["operations"])


def test_document_and_folder_metadata_share_the_delta_log(client):
    folder = {"name": "Folder", "parentId": None, "updatedAt": 99}
    document = {"title": "Latest", "kind": "board", "folderId": "f", "updatedAt": 101}
    assert client.put("/api/folders/f", json=folder).status_code == 200
    assert client.put("/api/documents/board-1", json=document).status_code == 200
    assert client.put("/api/documents/board-1", json={**document, "title": "Old", "updatedAt": 100}).status_code == 200
    assert client.get("/api/documents").json() == {
        "documents": [{**document, "id": "board-1"}], "folders": [{**folder, "id": "f"}],
    }
    assert [op["collection"] for op in client.get("/api/sync/ops").json()["operations"]] == [
        "folders", "documents", "documents",
    ]
    assert client.put("/api/documents/board-1", json={"deleted": True, "updatedAt": 102}).status_code == 200
    assert client.get("/api/documents").json()["documents"] == [
        {"id": "board-1", "deleted": True, "updatedAt": 102}
    ]


def test_wave3_document_metadata_round_trip(client, wave3_workspace):
    document = {"id": "board-1", "title": "Workspace board", "kind": "board", "updatedAt": 42, **wave3_workspace}

    saved = client.put("/api/documents/board-1", json=document)

    assert saved.status_code == 200
    assert client.get("/api/documents").json() == {"documents": [document], "folders": []}
    logged = client.get("/api/sync/ops").json()["operations"]
    assert len(logged) == 1
    assert logged[0]["cursor"] == saved.json()["cursor"]
    assert logged[0]["value"] == document


def test_wave3_operations_round_trip(client, wave3_workspace):
    entities = {
        "workspaces": {"id": "workspace-1", **wave3_workspace},
        "spatialLinks": wave3_workspace["spatialLinks"][0],
        "toolPresets": wave3_workspace["toolPresets"][0],
        "workspaceSnapshots": wave3_workspace["workspaceSnapshots"][0],
    }
    operations = [
        {
            "opId": f"put-{entity['id']}",
            "documentId": "board-1",
            "entityId": entity["id"],
            "collection": collection,
            "action": "put",
            "timestamp": 42,
            "value": entity,
            "workspaceId": wave3_workspace["workspaceId"],
            "workspaceContext": {"panes": wave3_workspace["panes"], "toolWheel": wave3_workspace["toolWheel"]},
            "layoutPreset": None,
        }
        for collection, entity in entities.items()
    ]
    batch = {"operations": operations, "workspaceContext": wave3_workspace}

    pushed = client.post("/api/sync/ops", json=batch)

    assert pushed.status_code == 200
    cursors = pushed.json()["cursors"]
    assert len(cursors) == len(operations)
    assert cursors[-1] == cursors[-2]
    feed = client.get("/api/sync/ops").json()
    assert feed == {
        "operations": [
            {**op, "cursor": cursor} for op, cursor in zip(operations[:-1], cursors[:-1], strict=True)
        ],
        "cursor": cursors[-1],
        "hasMore": False,
    }
    assert client.post("/api/sync/ops", json={"operations": feed["operations"]}).json() == {"cursors": cursors[:-1]}
    changed = {**operations[0], "layoutPreset": "grid"}
    assert client.post("/api/sync/ops", json={"operations": [changed]}).status_code == 409


def test_session_state_and_preferences_sync(wave3_workspace):
    ops_url = "/api/sync/ops"
    session_url = "/api/sync/session"
    state = {
        "view": "workspace",
        "activeWorkspaceId": "ws-1",
        "openWorkspaceIds": ["ws-1", "ws-2"],
        "activeDocId": "doc-1",
        "activePage": 3,
        "updatedAt": 1700000000123,
        "deviceId": "ipad-pro-1",
    }
    entities = {
        "workspaces": {"id": "ws-1", **wave3_workspace},
        "settings": {"id": "settings-1", "toolbar": {"visible": False, "items": []}},
        "preferences": {"id": "preferences-1", "tool": {"color": None, "width": 1.25}},
        "sessionState": {"id": "session-1", **state},
    }
    operations = [
        {
            "opId": f"put-{collection}",
            "documentId": "doc-1",
            "collection": collection,
            "entityId": value["id"],
            "action": "put",
            "value": value,
            "timestamp": state["updatedAt"],
        }
        for collection, value in entities.items()
    ]
    accounts = {"first-token": "first", "second-token": "second"}
    app = create_app(Database("sqlite:///:memory:"), require_auth=True, resolve_bearer=accounts.get)
    first = {"Authorization": "Bearer first-token"}
    second = {"Authorization": "Bearer second-token"}

    with TestClient(app) as client:
        assert client.get(session_url).status_code == 401
        assert client.put(session_url, json=state).status_code == 401
        assert client.get(session_url, headers=first).json() == {"sessionState": None}

        saved = client.post(ops_url, json={"operations": operations, "sessionState": state}, headers=first)
        assert saved.status_code == 200
        cursors = saved.json()["cursors"]
        assert saved.json() == {"cursors": cursors, "sessionState": state}
        assert client.get(ops_url, headers=first).json() == {
            "operations": [{**op, "cursor": cursor} for op, cursor in zip(operations, cursors, strict=True)],
            "cursor": cursors[-1],
            "hasMore": False,
            "sessionState": state,
        }
        assert client.get(session_url, headers=first).json() == {"sessionState": state}
        assert client.post(ops_url, json={"operations": [], "sessionState": None}, headers=first).json() == {
            "cursors": [],
        }
        assert client.get(ops_url, headers=second).json() == {"operations": [], "cursor": 0, "hasMore": False}
        assert client.get(session_url, headers=second).json() == {"sessionState": None}

        stale = {**state, "updatedAt": state["updatedAt"] - 1, "activePage": 1}
        latest = {**state, "updatedAt": state["updatedAt"] + 1, "activePage": 4, "deviceId": "desktop-1"}
        assert client.put(session_url, json=stale, headers=second).json() == {"sessionState": stale}
        assert client.put(session_url, json=latest, headers=first).json() == {"sessionState": latest}
        assert client.post(ops_url, json={"operations": [], "sessionState": stale}, headers=first).json() == {
            "cursors": [], "sessionState": latest,
        }
        assert client.get(ops_url, params={"since": cursors[-1]}, headers=first).json() == {
            "operations": [], "cursor": cursors[-1], "hasMore": False, "sessionState": latest,
        }
        assert client.get(session_url, headers=second).json() == {"sessionState": stale}

        untimestamped = {"view": "documents"}
        assert client.put(session_url, json=untimestamped, headers=first).json() == {"sessionState": untimestamped}
        assert client.put(session_url, json=state, headers=first).json() == {"sessionState": state}


def test_sync_delete_preserves_null_value_and_accepts_older_retries(client):
    older = stroke_op("older-delete", action="delete")
    newer = {**stroke_op("newer-delete", action="delete"), "value": None}

    saved = client.post("/api/sync/ops", json={"operations": [older, newer]})

    assert saved.status_code == 200
    older_cursor, newer_cursor = saved.json()["cursors"]
    assert client.get("/api/sync/ops").json()["operations"] == [
        {**older, "cursor": older_cursor},
        {**newer, "cursor": newer_cursor},
    ]
    retried = client.post("/api/sync/ops", json={"operations": [{**older, "value": None}]})
    assert retried.json() == {"cursors": [older_cursor]}


def test_snapshot_history_and_retries(client):
    url = "/api/documents/board-1/snapshots"
    first = {"id": "a", "createdAt": 100, "state": {"strokes": [1]}}
    second = {"id": "b", "createdAt": 101, "state": {"strokes": [2]}}
    assert client.post(url, json=first).status_code == 201
    assert client.post(url, json=second).json() == second
    assert client.post(url, json={**first, "state": {}}).json() == first
    assert client.get(url).json() == {"snapshots": [second, first]}
    assert client.get("/api/documents/other/snapshots").json() == {"snapshots": []}


def test_gzip_snapshot_upload_is_accepted(client):
    url = "/api/documents/board-1/snapshots"
    payload = {"id": "gzip-a", "createdAt": 200, "state": {"strokes": [{"id": "s1", "points": [1, 2, 3]}]}}
    compressed = gzip.compress(json.dumps(payload).encode("utf-8"))

    saved = client.post(
        url, content=compressed, headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )

    assert saved.status_code == 201
    assert saved.json() == payload
    assert client.get(url).json() == {"snapshots": [payload]}


def test_gzip_snapshot_upload_round_trips_large_body(client):
    """大快照（数十 MB 原始 JSON）gzip 后上传，服务端解压后按原 Snapshot 解析。"""
    url = "/api/documents/big-doc/snapshots"
    strokes = [{"id": f"stroke-{i}", "targetId": "board:big", "points": [{"x": i, "y": i}]} for i in range(60_000)]
    payload = {"id": "big-gzip", "createdAt": 201, "state": {"strokes": strokes}}
    raw = json.dumps(payload).encode("utf-8")
    compressed = gzip.compress(raw)

    assert len(raw) > 4 * 1024 * 1024
    saved = client.post(
        url, content=compressed, headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )

    assert saved.status_code == 201
    assert saved.json()["id"] == "big-gzip"
    stored = client.get(url).json()["snapshots"][0]
    assert len(stored["state"]["strokes"]) == 60_000


def test_gzip_snapshot_upload_uses_bounded_python_memory(client):
    url = "/api/documents/memory-doc/snapshots"
    payload = {
        "id": "memory-gzip", "createdAt": 203,
        "state": {"strokes": [
            {"id": f"s-{index}", "points": [{"x": index, "y": index, "pressure": 0.7}],
             "style": {"color": "#172334", "width": 2.4}}
            for index in range(43_000)
        ]},
    }
    raw = json.dumps(payload, separators=(",", ":")).encode()
    compressed = gzip.compress(raw)
    assert len(raw) >= 4 * 1024 * 1024

    tracemalloc.start()
    try:
        response = client.post(url, content=compressed, headers={"Content-Encoding": "gzip"})
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert response.status_code == 201
    assert response.json() == payload
    print(f"Snapshot POST peak {peak / 2**20:.2f} MiB for {len(raw) / 2**20:.2f} MiB raw JSON")
    assert peak < len(raw) * 3
    stored = client.get(url).json()["snapshots"][0]
    assert stored == payload


@pytest.mark.parametrize("payload", [
    {"id": {}, "state": {}}, {"createdAt": [], "state": {}}, {"state": []}, {"id": "", "state": {}},
])
def test_snapshot_streaming_validation_matches_snapshot_model(client, payload):
    assert client.post("/api/documents/invalid/snapshots", json=payload).status_code == 422


def test_snapshot_streaming_enforces_decompressed_limit(client, monkeypatch):
    from server.app import main

    monkeypatch.setattr(main, "MAX_SNAPSHOT_BODY_BYTES", 32)
    response = client.post(
        "/api/documents/large/snapshots", content=gzip.compress(b'{"state":{"value":"' + b"x" * 64 + b'"}}'),
        headers={"Content-Encoding": "gzip"},
    )
    assert response.status_code == 413


def test_tauri_cors_preflight_allows_sync_and_json_headers(database, monkeypatch):
    monkeypatch.setenv("INKOS_ALLOWED_ORIGINS", "http://tauri.localhost")
    with TestClient(create_app(database)) as tauri:
        cases = [
            ("/api/sync/ops", "authorization,x-client-request-id"),
            ("/api/documents/preflight/snapshots", "authorization,content-type,content-encoding"),
            ("/api/ocr", "authorization,content-type"),
            ("/api/math/eval", "authorization,content-type"),
        ]
        for path, requested_headers in cases:
            response = tauri.options(path, headers={
                "Origin": "http://tauri.localhost", "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": requested_headers,
            })
            assert response.status_code == 200, response.text
            assert response.headers["access-control-allow-origin"] == "http://tauri.localhost"


def test_gzip_snapshot_upload_rejects_corrupt_body(client):
    url = "/api/documents/board-1/snapshots"

    broken = client.post(url, content=b"not-gzip", headers={"Content-Encoding": "gzip"})
    unsupported = client.post(url, content=b"{}", headers={"Content-Encoding": "br"})
    invalid_json = client.post(
        url, content=gzip.compress(b"{not json"), headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )

    assert broken.status_code == 400
    assert unsupported.status_code == 415
    assert invalid_json.status_code == 422


def test_plain_snapshot_upload_stays_compatible(client):
    url = "/api/documents/board-1/snapshots"
    payload = {"id": "plain-a", "createdAt": 202, "state": {"strokes": []}}

    assert client.post(url, json=payload).json() == payload


def test_wave3_snapshot_round_trip(client, wave3_workspace):
    url = "/api/documents/board-1/snapshots"
    snapshot = {
        "id": "wave3-snapshot",
        "createdAt": 42,
        "state": {"document": {"id": "board-1", **wave3_workspace}, "selection": [None, {"page": 0}]},
        **wave3_workspace,
    }

    saved = client.post(url, json=snapshot)

    assert saved.status_code == 201
    assert saved.json() == snapshot
    assert client.post(url, json={**snapshot, "layoutPreset": "grid", "state": {}}).json() == snapshot
    assert client.get(url).json() == {"snapshots": [snapshot]}


def test_authenticated_namespaces_are_isolated():
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=True)) as client:
        assert client.get("/api/documents").status_code == 401

        def register(name):
            response = client.post("/api/auth/register", json={"username": name, "password": f"{name} sample"})
            assert response.status_code == 201
            return {"Authorization": f"Bearer {response.json()['access_token']}"}

        one = register("one")
        two = register("two")
        assert client.post("/api/auth/login", json={"username": "ONE", "password": "one sample"}).status_code == 200
        assert client.post("/api/sync/ops", json={"operations": [stroke_op("same-id")]}, headers=one).status_code == 200
        assert client.get("/api/sync/ops", headers=two).json()["operations"] == []
        assert client.post("/api/sync/ops", json={"operations": [stroke_op("same-id")]}, headers=two).status_code == 200
        contents = b"example blob"
        blob = f"/api/blobs/{hashlib.sha256(contents).hexdigest()}"
        assert client.put(blob, content=contents, headers=one).status_code == 200
        assert client.get(blob, headers=two).status_code == 404


def test_me_and_logout_revoke_only_the_current_session():
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=True)) as client:
        credentials = {"username": " Sample User ", "password": "sample password"}
        assert client.get("/api/auth/me").status_code == 401
        assert client.post("/api/auth/logout").status_code == 401

        registered = client.post("/api/auth/register", json=credentials)
        assert registered.status_code == 201
        one = {"Authorization": f"Bearer {registered.json()['access_token']}"}
        logged_in = client.post("/api/auth/login", json=credentials)
        assert logged_in.status_code == 200
        two = {"Authorization": f"Bearer {logged_in.json()['access_token']}"}

        response = client.get("/api/auth/me", headers=one)
        assert response.status_code == 200
        profile = response.json()
        assert profile == {"accountId": profile["accountId"], "username": "sample user"}
        assert profile["accountId"]
        assert client.get("/api/auth/me", headers=two).json() == profile

        response = client.post("/api/auth/logout", headers=one)
        assert response.status_code == 200
        assert response.json() == {"ok": True}
        assert client.get("/api/auth/me", headers=one).status_code == 401
        assert client.get("/api/documents", headers=one).status_code == 401
        assert client.get("/api/auth/me", headers=two).json() == profile


@pytest.mark.parametrize("account", [
    "dailyos:member",
    "12345678-1234-4321-8765-123456789abc",
    "12345678123443218765123456789abc",
])
def test_auth_me_hides_internal_account_ids(database, account):
    app = create_app(database, require_auth=True, resolve_bearer={"session": account}.get)
    with TestClient(app) as client:
        response = client.get("/api/auth/me", headers={"Authorization": "Bearer session"})
        assert response.status_code == 200
        assert response.json() == {"accountId": account, "username": None}


def test_resolve_bearer_supports_long_tokens_and_isolated_accounts():
    first_token = "a" * 4096
    second_token = "b" * 256
    resolutions = []

    def resolve(token):
        resolutions.append(token)
        return {first_token: "federated-one", second_token: "federated-two"}.get(token)

    app = create_app(Database("sqlite:///:memory:"), require_auth=True, resolve_bearer=resolve)
    with TestClient(app) as client:
        assert client.get("/api/health").json()["status"] == "ok"
        assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {first_token}a"}).status_code == 401
        assert resolutions == []

        registered = client.post("/api/auth/register", json={"username": "local-user", "password": "test password"})
        assert registered.status_code == 201
        local_auth = {"Authorization": f"Bearer {registered.json()['access_token']}"}
        assert client.get("/api/auth/me", headers=local_auth).json()["username"] == "local-user"
        assert resolutions == []

        one = {"Authorization": f"Bearer {first_token}"}
        two = {"Authorization": f"Bearer {second_token}"}
        assert app.state.resolve_owner(one["Authorization"]) == "federated-one"
        assert client.get("/api/auth/me", headers=one).json() == {
            "accountId": "federated-one", "username": "federated-one",
        }
        assert client.get("/api/auth/me", headers=two).json() == {
            "accountId": "federated-two", "username": "federated-two",
        }
        assert client.get("/api/auth/me", headers={"Authorization": "Bearer unrecognized"}).status_code == 401

        batch = {"operations": [stroke_op("shared-op-id")]}
        assert client.post("/api/sync/ops", json=batch, headers=one).status_code == 200
        assert client.get("/api/sync/ops", headers=two).json()["operations"] == []
        assert client.get("/api/sync/ops", headers=local_auth).json()["operations"] == []
        assert client.post("/api/sync/ops", json=batch, headers=two).status_code == 200

        contents = b"federated account test blob"
        blob = f"/api/blobs/{hashlib.sha256(contents).hexdigest()}"
        assert client.put(blob, content=contents, headers=one).status_code == 200
        assert client.get(blob, headers=two).status_code == 404


def test_pull_operations_returns_json_response_and_bypasses_jsonable_encoder(database, monkeypatch):
    import fastapi.encoders
    import fastapi.routing
    from fastapi.responses import JSONResponse

    app = create_app(database)
    with TestClient(app) as client:
        op = stroke_op("direct-json-op")
        session_state = {"activeWorkspaceId": "workspace-1"}
        pushed = client.post("/api/sync/ops", json={"operations": [op], "sessionState": session_state})
        assert pushed.status_code == 200
        cursor = pushed.json()["cursors"][0]

        route = next(
            r for r in app.routes
            if getattr(r, "path", None) == "/api/sync/ops" and "GET" in getattr(r, "methods", set())
        )
        direct = route.endpoint("local", since=0, limit=1000, until=None, workspaceId=None)
        assert isinstance(direct, JSONResponse)
        assert direct.status_code == 200
        assert direct.media_type == "application/json"
        expected = {
            "operations": [{**op, "cursor": cursor}],
            "cursor": cursor,
            "hasMore": False,
            "sessionState": session_state,
        }
        assert json.loads(direct.body) == expected

        def fail_jsonable_encoder(*args, **kwargs):
            raise AssertionError("jsonable_encoder must not be called on GET /api/sync/ops")

        monkeypatch.setattr(fastapi.routing, "jsonable_encoder", fail_jsonable_encoder)
        monkeypatch.setattr(fastapi.encoders, "jsonable_encoder", fail_jsonable_encoder)

        response = client.get("/api/sync/ops")
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("application/json")
        assert response.json() == expected

