import asyncio
import gzip
import json
import random
import sqlite3
import time
import zlib
from threading import Event, enumerate as threads
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app
from server.app.snapshot_store import SnapshotChanges


OWNER = {"Authorization": "Bearer owner-token"}
OTHER = {"Authorization": "Bearer other-token"}
BOOTSTRAP = "/api/sync/bootstrap-metadata"
WORKSPACES = "/api/sync/workspace"
OPS = "/api/sync/ops"
METADATA = ("folders", "documents", "toolPresets")
ANNOTATIONS = ("strokes", "notes", "clips", "images", "docRefs", "pageFrames", "spatialLinks")


@pytest.fixture
def lazy_client(tmp_path):
    db = Database(f"sqlite:///{tmp_path / 'lazy.sqlite3'}")
    accounts = {"owner-token": "owner", "other-token": "other"}
    app = create_app(db, require_auth=True, resolve_bearer=accounts.get, blob_dir=tmp_path / "blobs")
    with TestClient(app, headers={"Accept-Encoding": "identity"}) as client:
        yield client, db


def operation(collection, entity_id, *, document_id=None, timestamp=100, op_id=None, value=None, action="put"):
    op = {
        "opId": op_id or f"{collection}-{entity_id}-{timestamp}",
        "documentId": document_id or entity_id,
        "collection": collection,
        "entityId": entity_id,
        "timestamp": timestamp,
        "action": action,
    }
    if action == "put":
        op["value"] = {"id": entity_id, **(value or {})}
    return op


def push(client, *operations, headers=OWNER):
    response = client.post(OPS, json={"operations": operations}, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()["cursors"]


def get_json(client, path, *, headers=OWNER):
    response = client.get(path, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def version(op, *, include_document=False):
    entry = {"timestamp": op["timestamp"], "opId": op["opId"]}
    if include_document:
        entry["documentId"] = op["documentId"]
    return entry


def test_bootstrap_metadata_is_empty_on_a_new_database(lazy_client):
    client, _ = lazy_client
    assert get_json(client, BOOTSTRAP) == {
        "cursor": 0,
        "folders": [],
        "documents": [],
        "toolPresets": [],
        "sessionState": None,
        "versions": {collection: {} for collection in METADATA},
    }


def test_bootstrap_returns_only_the_accounts_winning_selection_colors(lazy_client):
    client, _ = lazy_client
    cleared = operation("preferences", "selectionColors", timestamp=200, value={"selectionColors": []})
    push(client, cleared, operation("preferences", "selectionColors", value={"selectionColors": ["#202124"]}))
    palette = get_json(client, BOOTSTRAP)["selectionColorsOp"]
    assert palette["opId"] == cleared["opId"]
    assert palette["value"]["id"] == cleared["value"]["id"]
    assert palette["value"]["selectionColors"] == cleared["value"]["selectionColors"]
    assert "selectionColorsOp" not in get_json(client, BOOTSTRAP, headers=OTHER)


def test_bootstrap_returns_active_metadata_and_tombstone_versions(lazy_client):
    client, _ = lazy_client
    active = {
        "folders": operation("folders", "folder-a", value={"name": "Field notes"}),
        "documents": operation("documents", "doc-a", value={"folderId": "folder-a", "title": "Map"}),
        "toolPresets": operation("toolPresets", "preset-a", value={"settings": {"size": 2}}),
    }
    prior = [operation(kind, f"{op['entityId']}-removed") for kind, op in active.items()]
    deleted = {
        op["collection"]: operation(op["collection"], op["entityId"], action="delete", timestamp=102)
        for op in prior
    }
    cursor = push(client, *active.values(), *prior, *deleted.values())[-1]
    state = {"view": "workspace", "activeDocId": "doc-a", "updatedAt": 103}
    response = client.put("/api/sync/session", json=state, headers=OWNER)
    assert response.status_code == 200, response.text

    live_values = {kind: {**op["value"], "updatedAt": op["timestamp"]} for kind, op in active.items()}
    assert get_json(client, BOOTSTRAP) == {
        **{kind: [payload] for kind, payload in live_values.items()},
        "cursor": cursor,
        "sessionState": state,
        "versions": {
            kind: {op["entityId"]: version(op) for op in (active[kind], deleted[kind])}
            for kind in METADATA
        },
    }
    assert get_json(client, "/api/documents") == {
        kind: [
            live_values[kind],
            {"id": deleted[kind]["entityId"], "updatedAt": 102, "deleted": True},
        ]
        for kind in ("documents", "folders")
    }


def test_initialize_backfills_legacy_tool_presets_once(lazy_client, monkeypatch):
    client, db = lazy_client
    migration = "backfill_tool_presets_metadata_v1"
    winner = operation("toolPresets", "legacy-preset", op_id="preset-z", value={"settings": {"size": 4}})
    tied = operation("toolPresets", "legacy-preset", op_id="preset-a", value={"settings": {"size": 2}})
    removed = operation("toolPresets", "removed-preset", action="delete", timestamp=101)
    older = operation("toolPresets", "removed-preset", timestamp=99)
    legacy = (winner, tied, removed, older)
    with db.transaction(write=True) as run:
        run("DELETE FROM schema_migrations WHERE name = ?", (migration,))
        for cursor, op in enumerate(legacy, start=1):
            run("INSERT INTO operations VALUES (?, ?, ?, ?)", (cursor, "owner", op["opId"], json.dumps(op)))
        run("UPDATE sync_sequence SET cursor = ? WHERE id = 1", (len(legacy),))
    assert get_json(client, BOOTSTRAP)["toolPresets"] == []

    db.initialize()
    expected = get_json(client, BOOTSTRAP)
    assert expected["cursor"] == len(legacy)
    assert expected["toolPresets"] == [{**winner["value"], "updatedAt": 100}]
    assert expected["versions"]["toolPresets"] == {
        "legacy-preset": version(winner),
        "removed-preset": version(removed),
    }
    with db.transaction() as run:
        assert run("SELECT 1 FROM schema_migrations WHERE name = ?", (migration,)).fetchone() is not None

    def reject_backfill(*args):
        pytest.fail("Legacy preset migration ran twice")

    monkeypatch.setattr(db, "_record_metadata", reject_backfill)
    db.initialize()
    assert get_json(client, BOOTSTRAP) == expected


def test_each_workspace_returns_only_its_root_and_active_children(lazy_client):
    client, _ = lazy_client
    memberships = {
        "workspace-a": ["workspace-a", "workspace-a-pdf-1", "workspace-a-pdf-2"],
        "workspace-b": ["workspace-b", "workspace-b-pdf-1"],
        "standalone": ["standalone"],
    }
    expected_annotations = {}
    operations = []
    for workspace, document_ids in memberships.items():
        expected_annotations[workspace] = {collection: [] for collection in ANNOTATIONS}
        for doc_id in document_ids:
            if doc_id == workspace:
                fields = {"kind": "pdf" if workspace == "standalone" else "workspace"}
            else:
                fields = {"kind": "pdf", "parentWorkspaceId": workspace}
            operations.append(operation("documents", doc_id, value=fields))
            for collection in ANNOTATIONS:
                op = operation(collection, f"{doc_id}-{collection}", document_id=doc_id, value={"documentId": doc_id})
                operations.append(op)
                expected_annotations[workspace][collection].append(op)
    removed = "workspace-a-removed"
    cursor = push(
        client,
        *operations,
        operation("documents", removed, value={"kind": "pdf", "parentWorkspaceId": "workspace-a"}),
        operation("documents", removed, action="delete", timestamp=101),
        operation("strokes", "removed-stroke", document_id=removed),
    )[-1]

    for workspace, document_ids in memberships.items():
        annotations = {
            collection: sorted(ops, key=lambda op: op["entityId"])
            for collection, ops in expected_annotations[workspace].items()
        }
        assert get_json(client, f"{WORKSPACES}/{workspace}") == {
            "cursor": cursor,
            "workspaceId": workspace,
            "documentIds": document_ids,
            **{collection: [op["value"] for op in ops] for collection, ops in annotations.items()},
            "versions": {
                collection: {op["entityId"]: version(op, include_document=True) for op in ops}
                for collection, ops in annotations.items()
            },
        }


def test_workspace_bundle_strips_legacy_transcription_stroke_ids(lazy_client):
    client, _ = lazy_client
    transcription = {
        "clusterId": "cluster-1",
        "text": "legacy text",
        "latex": "x^2",
        "bbox": {"x": 1, "y": 2, "width": 3, "height": 4},
        "source": "local-ocr",
        "updatedAt": 42,
        "strokeCount": 900,
        "strokeHash": "0123456789abcdef",
        "strokeIds": [f"stroke-{index:04d}" for index in range(900)],
    }
    stroke = operation("strokes", "stroke-1", document_id="workspace", value={"transcription": transcription})
    push(client, operation("documents", "workspace", value={"kind": "workspace"}), stroke)

    returned = get_json(client, f"{WORKSPACES}/workspace")["strokes"][0]["transcription"]
    assert "strokeIds" not in returned
    assert returned == {key: value for key, value in transcription.items() if key != "strokeIds"}


@pytest.mark.parametrize("collection", ANNOTATIONS)
def test_workspace_annotation_tombstones_follow_last_writer_wins(lazy_client, collection):
    client, _ = lazy_client
    workspace = "workspace"
    url = f"{WORKSPACES}/{workspace}"
    entity = "annotation"
    original = operation(collection, entity, document_id=workspace, timestamp=1)
    deleted = operation(collection, entity, document_id=workspace, action="delete", timestamp=3, op_id="z-delete")
    stale = operation(collection, entity, document_id=workspace, timestamp=2)
    tied = operation(collection, entity, document_id=workspace, timestamp=3, op_id="a-put")
    push(client, operation("documents", workspace, value={"kind": "workspace"}), original, deleted, stale, tied)

    bundle = get_json(client, url)
    assert bundle[collection] == []
    assert bundle["versions"][collection] == {entity: version(deleted, include_document=True)}

    restored = operation(collection, entity, document_id=workspace, timestamp=4, value={"restored": True})
    push(client, restored)
    bundle = get_json(client, url)
    assert bundle[collection] == [restored["value"]]
    assert bundle["versions"][collection] == {entity: version(restored, include_document=True)}

    marked_deleted = operation(collection, entity, document_id=workspace, timestamp=5, value={"deleted": True})
    push(client, marked_deleted)
    bundle = get_json(client, url)
    assert bundle[collection] == []
    assert bundle["versions"][collection] == {entity: version(marked_deleted, include_document=True)}


def test_lazy_sync_requires_auth_and_isolates_accounts(lazy_client):
    client, _ = lazy_client
    push(
        client,
        operation("documents", "private-workspace", value={"kind": "workspace"}),
        operation("documents", "removed-workspace", value={"kind": "workspace"}),
        operation("documents", "removed-workspace", action="delete", timestamp=101),
    )
    for url in (BOOTSTRAP, f"{WORKSPACES}/private-workspace"):
        assert client.get(url).status_code == 401
    for workspace, headers in (("private-workspace", OTHER), ("removed-workspace", OWNER), ("missing", OWNER)):
        response = client.get(f"{WORKSPACES}/{workspace}", headers=headers)
        assert response.status_code == 404
        assert response.json() == {"detail": "Workspace not found"}
    assert get_json(client, BOOTSTRAP, headers=OTHER)["documents"] == []


def test_bootstrap_cursor_hands_off_to_incremental_sync(lazy_client):
    client, _ = lazy_client
    old_cursor = push(
        client,
        operation("documents", "workspace", value={"kind": "workspace"}),
        operation("strokes", "old-stroke", document_id="workspace"),
    )[-1]
    global_cursor = push(client, operation("documents", "other-workspace"), headers=OTHER)[0]
    cursor = get_json(client, BOOTSTRAP)["cursor"]
    assert old_cursor < cursor == global_cursor

    stroke = operation("strokes", "new-stroke", document_id="workspace")
    new_cursor = push(client, stroke)[0]
    assert new_cursor > cursor
    response = client.get(OPS, params={"since": cursor}, headers=OWNER)
    assert response.status_code == 200, response.text
    assert response.json() == {
        "operations": [{**stroke, "cursor": new_cursor}],
        "cursor": new_cursor,
        "hasMore": False,
    }


def test_bootstrap_queries_do_not_read_operations(lazy_client, monkeypatch):
    client, db = lazy_client
    cursor = push(
        client,
        operation("documents", "workspace"),
        operation("strokes", "stroke", document_id="workspace"),
    )[-1]
    reads = set()
    connect = db._connect

    def track_reads(action, table, *_):
        if action == sqlite3.SQLITE_READ:
            reads.add(table)
        return sqlite3.SQLITE_OK

    def connect_with_authorizer():
        connection = connect()
        connection.set_authorizer(track_reads)
        return connection

    monkeypatch.setattr(db, "_connect", connect_with_authorizer)
    assert get_json(client, BOOTSTRAP)["cursor"] == cursor
    assert {"metadata", "sync_sequence", "account_session_state"} <= reads
    assert "operations" not in reads


def test_workspace_annotation_query_searches_the_document_index(lazy_client):
    client, db = lazy_client
    stroke = operation("strokes", "stroke", document_id="workspace")
    push(client, operation("documents", "workspace"), stroke)

    with db.transaction(consistent_read=True) as run:
        query_plan = []

        def explain_and_run(sql, params, *, stream):
            query_plan.extend(row["detail"] for row in run(f"EXPLAIN QUERY PLAN {sql}", params))
            return run(sql, params, stream=stream)

        assert db.read_share_annotation_winners(explain_and_run, "owner", []) == {}
        assert query_plan == []
        winners = db.read_share_annotation_winners(explain_and_run, "owner", ["workspace", "child"])
        assert winners == {("strokes", "stroke"): stroke}

    searches = [detail for detail in query_plan if detail.startswith("SEARCH operations ")]
    assert any("USING INDEX operations_workspace_document" in detail for detail in searches), query_plan
    assert any("owner=? AND <expr>=?" in detail for detail in searches), query_plan
    assert all("SCAN operations" not in detail for detail in query_plan), query_plan


def test_workspace_bootstrap_snapshot_first_returns_pointer_and_cursor(lazy_client):
    client, _ = lazy_client
    old = operation("strokes", "old-stroke", document_id="workspace")
    old_cursor = push(
        client,
        operation("documents", "workspace", value={"kind": "workspace"}),
        old,
    )[-1]

    saved = client.post(
        "/api/snapshots",
        json={
            "workspaceId": "workspace", "id": "auto-snap", "kind": "bundle",
            "createdAt": old_cursor,
            "payload": {"strokes": [old["value"]], "versions": {"strokes": {"old-stroke": version(old, include_document=True)}}},
        },
        headers=OWNER,
    )
    assert saved.status_code == 201, saved.text

    new = operation("strokes", "new-stroke", document_id="workspace", timestamp=101)
    new_cursor = push(client, new)[0]
    assert new_cursor > old_cursor

    envelope = get_json(client, f"{WORKSPACES}/workspace?mode=snapshot")
    assert envelope == {
        "mode": "snapshot",
        "workspaceId": "workspace",
        "documentIds": ["workspace"],
        "cursor": new_cursor,
        "snapshot": {
            "id": "auto-snap", "createdAt": old_cursor, "cursor": old_cursor,
            "payload": {"strokes": [old["value"]], "versions": {"strokes": {"old-stroke": version(old, include_document=True)}}},
        },
    }

    # Incremental replay starts strictly after the snapshot cursor.
    replay = client.get(OPS, params={"since": old_cursor}, headers=OWNER)
    assert replay.status_code == 200, replay.text
    replay = replay.json()
    assert replay["operations"] == [{**new, "cursor": new_cursor}]
    assert replay["hasMore"] is False


def test_workspace_bootstrap_without_snapshot_degrades_to_bundle(lazy_client):
    client, _ = lazy_client
    stroke = operation("strokes", "stroke", document_id="workspace")
    push(client, operation("documents", "workspace", value={"kind": "workspace"}), stroke)

    envelope = get_json(client, f"{WORKSPACES}/workspace")
    assert "mode" not in envelope
    assert envelope["workspaceId"] == "workspace"
    assert envelope["workspaceId"] == "workspace"
    assert envelope["documentIds"] == ["workspace"]
    assert envelope["strokes"] == [stroke["value"]]
    assert envelope["versions"]["strokes"] == {"stroke": version(stroke, include_document=True)}


def test_workspace_bootstrap_persists_folded_snapshot_for_next_cold_pull(lazy_client):
    client, db = lazy_client
    stroke = operation("strokes", "stroke", document_id="workspace")
    push(client, operation("documents", "workspace", value={"kind": "workspace"}), stroke)

    first = get_json(client, f"{WORKSPACES}/workspace?mode=snapshot")
    assert first["mode"] == "bundle"

    await_bundle(db, "workspace", first["cursor"])
    second = get_json(client, f"{WORKSPACES}/workspace?mode=snapshot")
    assert second["mode"] == "snapshot"
    assert second["snapshot"]["cursor"] == first["cursor"]
    assert second["snapshot"]["payload"]["strokes"] == [stroke["value"]]
    assert second["documentIds"] == ["workspace"]


def test_workspace_ops_filter_paginates_with_deleted_docs_and_unrelated_tail(lazy_client):
    client, _ = lazy_client
    ops = [
        operation("documents", "workspace"),
        operation("documents", "other"),
        operation("documents", "child", value={"parentWorkspaceId": "workspace"}),
        operation("strokes", "unrelated", document_id="other"),
        operation("documents", "child", action="delete", timestamp=101),
        operation("strokes", "deleted-child-stroke", document_id="child"),
        operation("workspaces", "workspace", document_id="other"),
        operation("strokes", "other-tail", document_id="other"),
        operation("strokes", "other-tail-2", document_id="other"),
    ]
    cursors = push(client, *ops)

    def pull(**params):
        response = client.get(OPS, params={"workspaceId": "workspace", "limit": 2, **params}, headers=OWNER)
        assert response.status_code == 200
        return response.json()

    first = pull()
    assert first == {
        "operations": [{**ops[i], "cursor": cursors[i]} for i in (0, 2)],
        "cursor": cursors[2], "hasMore": True,
    }
    second = pull(since=first["cursor"])
    assert second == {
        "operations": [{**ops[i], "cursor": cursors[i]} for i in (4, 5)],
        "cursor": cursors[5], "hasMore": True,
    }
    bounded = pull(since=second["cursor"], until=cursors[7])
    assert bounded == {
        "operations": [{**ops[6], "cursor": cursors[6]}], "cursor": cursors[7], "hasMore": False,
    }
    assert pull(since=bounded["cursor"]) == {"operations": [], "cursor": cursors[-1], "hasMore": False}
    assert pull(since=cursors[-1]) == {"operations": [], "cursor": cursors[-1], "hasMore": False}


def test_workspace_ops_filter_honors_response_byte_budget(lazy_client):
    client, _ = lazy_client
    text = "x" * 1_100_000
    cursors = push(
        client, operation("notes", "large-a", document_id="workspace", value={"text": text}),
        operation("notes", "other", document_id="other", value={"text": text}),
        operation("notes", "large-b", document_id="workspace", value={"text": text}),
        operation("notes", "tail", document_id="other"),
    )
    first = get_json(client, f"{OPS}?workspaceId=workspace")
    assert [op["cursor"] for op in first["operations"]] == cursors[:1]
    assert first["cursor"] == cursors[0] and first["hasMore"] is True
    second = get_json(client, f"{OPS}?workspaceId=workspace&since={first['cursor']}")
    assert [op["cursor"] for op in second["operations"]] == cursors[2:3]
    assert second["cursor"] == cursors[-1] and second["hasMore"] is False


def test_workspace_bootstrap_returns_stale_checkpoint_and_refreshes_asynchronously(lazy_client, monkeypatch):
    client, db = lazy_client
    original_strokes = [operation("strokes", f"s-{i:03}", document_id="workspace") for i in range(200)]
    checkpoint = db.append_operations("owner", [operation("documents", "workspace"), *original_strokes])[-1]
    seed_bundle(db, "workspace")

    changes = [operation("strokes", "s-000", document_id="workspace", timestamp=101, action="delete")]
    changes += [operation("strokes", f"new-{i:03}", document_id="workspace") for i in range(250)]
    head = db.append_operations("owner", changes)[-1]
    started, release = Event(), Event()
    original = db.read_share_annotation_winners
    folds = []

    def hold_fold(*args, **kwargs):
        folds.append(kwargs["since"])
        started.set()
        assert release.wait(5)
        return original(*args, **kwargs)

    monkeypatch.setattr(db, "read_share_annotation_winners", hold_fold)
    url = f"{WORKSPACES}/workspace?mode=snapshot"
    try:
        response_headers, chunks = capture_stream(client.app, url)
        assert response_headers[b"content-encoding"] == b"gzip"
        assert chunks[0][0] < 0.2
        stale = json.loads(gzip.decompress(b"".join(chunk for _, chunk in chunks)))
        assert stale["mode"] == "snapshot"
        assert stale["cursor"] == head
        assert stale["snapshot"]["cursor"] == checkpoint
        assert started.wait(5)
        assert get_json(client, url)["snapshot"]["cursor"] == checkpoint
        assert folds == [checkpoint]
    finally:
        release.set()

    await_bundle(db, "workspace", head)
    refreshed = get_json(client, url)
    assert refreshed["snapshot"]["cursor"] == head
    payload = refreshed["snapshot"]["payload"]
    assert payload["strokes"] == [op["value"] for op in (*changes[1:], *original_strokes[1:])]
    assert payload["versions"]["strokes"]["s-000"] == version(changes[0], include_document=True)


def test_bootstrap_metadata_gzip_negotiation(lazy_client):
    client, _ = lazy_client
    headers = {**OWNER, "Accept-Encoding": "gzip;q=0, *;q=1"}
    plain = client.get(BOOTSTRAP, headers=headers)
    assert "Content-Encoding" not in plain.headers
    for path, request_headers in [(BOOTSTRAP, {**OWNER, "Accept-Encoding": "gzip"}),
                                  (f"{BOOTSTRAP}?encoding=gzip", headers)]:
        compressed = client.get(path, headers=request_headers)
        assert compressed.headers["Content-Encoding"] == "gzip"
        assert "Accept-Encoding" in compressed.headers["Vary"].split(", ")
        assert compressed.json() == plain.json()


def test_workspace_bootstrap_unknown_workspace_is_404(lazy_client):
    client, _ = lazy_client
    response = client.get(f"{WORKSPACES}/missing?mode=snapshot", headers=OWNER)
    assert response.status_code == 404
    assert response.json() == {"detail": "Workspace not found"}


def seed_bundle(db, workspace_id, snapshot_id="test-bundle"):
    bundle = db.read_workspace_bundle("owner", workspace_id, schedule_refresh=False)
    db.put_workspace_snapshot("owner", workspace_id, snapshot_id, 1, bundle,
                              kind="bundle", label="", summary=None)
    return bundle


def await_bundle(db, workspace_id, head):
    deadline = time.monotonic() + 5
    with db.transaction() as run:
        latest = db._latest_workspace_bundle(run, "owner", workspace_id)
    while (latest is None or latest["head_cursor"] != head) and time.monotonic() < deadline:
        time.sleep(0.01)
        with db.transaction() as run:
            latest = db._latest_workspace_bundle(run, "owner", workspace_id)
    assert latest is not None and latest["head_cursor"] == head


def capture_stream(app, url, *, encoding="gzip", after_chunk=None):
    """Capture actual ASGI body messages before any client buffering or decompression."""
    request = urlsplit(url)
    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
        "method": "GET", "scheme": "http", "path": request.path, "root_path": "",
        "query_string": request.query.encode(),
        "headers": [(b"authorization", b"Bearer owner-token"), (b"accept-encoding", encoding.encode())],
    }
    headers, chunks = {}, []
    started = time.perf_counter()
    request_sent = False
    response_complete = asyncio.Event()

    async def receive():
        nonlocal request_sent
        if not request_sent:
            request_sent = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await response_complete.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        if message["type"] == "http.response.start":
            assert message["status"] == 200
            headers.update(message["headers"])
        elif message["type"] == "http.response.body":
            if message.get("body"):
                chunks.append((time.perf_counter() - started, message["body"]))
                if after_chunk is not None:
                    after_chunk(len(chunks))
            if not message.get("more_body", False):
                response_complete.set()

    asyncio.run(app(scope, receive, send))
    return headers, chunks


def test_workspace_snapshot_passes_through_stored_gzip_member(lazy_client, monkeypatch):
    client, db = lazy_client
    db.append_operations("owner", [
        operation("documents", "workspace"),
        operation("notes", "note", document_id="workspace", value={"text": "日本語"}),
    ])
    seed_bundle(db, "workspace")
    path = db.snapshot_store.resolve("owner", db.snapshot_store.storage_path("owner", "test-bundle"))
    stored_bytes = path.read_bytes()
    url = f"{WORKSPACES}/workspace?mode=snapshot"
    plain = client.get(url, headers={**OWNER, "Accept-Encoding": "gzip;q=0, *;q=1"})
    assert plain.status_code == 200
    assert "content-encoding" not in plain.headers

    def unexpected_decode(*args, **kwargs):
        pytest.fail("Gzip passthrough tried to decode the stored snapshot")

    monkeypatch.setattr(gzip, "open", unexpected_decode)
    monkeypatch.setattr(json, "load", unexpected_decode)
    for request_url, encoding in ((url, "gzip"), (f"{url}&encoding=gzip", "identity")):
        headers, chunks = capture_stream(client.app, request_url, encoding=encoding)
        assert headers[b"content-type"] == b"application/json"
        assert headers[b"content-encoding"] == b"gzip"
        assert b"Accept-Encoding" in headers[b"vary"].split(b", ")
        assert b"".join(chunk for _, chunk in chunks[1:-1]) == stored_bytes
        assert all(len(chunk) <= 64 * 1024 for _, chunk in chunks[1:-1])
        assert gzip.decompress(chunks[0][1]).endswith(b'"payload":')
        assert gzip.decompress(chunks[-1][1]) == b"}}"
        assert gzip.decompress(b"".join(chunk for _, chunk in chunks)) == plain.content


@pytest.mark.parametrize("wrapped", [True, False], ids=["extras-envelope", "inline"])
def test_workspace_snapshot_gzip_fallback(lazy_client, wrapped):
    client, db = lazy_client
    head = db.append_operations("owner", [operation("documents", "workspace")])[-1]
    payload = {"cursor": head, "notes": [{"id": "n", "text": "example"}]}
    if wrapped:
        db._save_snapshot("owner", "workspace", "legacy", 1, payload, kind="bundle", extras={"legacy": True})
    else:
        with db.transaction(write=True) as run:
            run(
                """INSERT INTO snapshots (owner, doc_id, id, created_at, state, head_cursor, kind)
                   VALUES (?, ?, ?, ?, ?, ?, 'bundle')""",
                ("owner", "workspace", "legacy", 1, json.dumps(payload), head),
            )
    url = f"{WORKSPACES}/workspace?mode=snapshot"
    headers, chunks = capture_stream(client.app, url)
    assert headers[b"content-encoding"] == b"gzip"
    assert len(chunks) == 1
    body = json.loads(gzip.decompress(chunks[0][1]))
    assert body == get_json(client, url)
    assert body["snapshot"]["payload"] == payload


def test_workspace_push_warms_child_operations_and_joins_workers(tmp_path, monkeypatch):
    db = Database("sqlite:///:memory:", snapshot_dir=tmp_path / "snapshots")
    app = create_app(db, require_auth=True, resolve_bearer={"owner-token": "owner"}.get,
                     blob_dir=tmp_path / "blobs")
    stage = SnapshotChanges.stage
    started, release = Event(), Event()
    pending = []

    def hold_stage(self, owner, snapshot_id, payload):
        pending.append(payload["cursor"])
        started.set()
        assert release.wait(5)
        return stage(self, owner, snapshot_id, payload)

    monkeypatch.setattr(SnapshotChanges, "stage", hold_stage)
    with TestClient(app) as client:
        push(client, operation("documents", "workspace"),
             operation("documents", "pdf", value={"parentWorkspaceId": "workspace"}))
        initial = [operation("notes", f"pdf-{i}", document_id="pdf") for i in range(50)]
        push(client, *initial[:-1])
        push(client, *initial[:-1])  # Retries do not count toward the threshold.
        assert pending == []
        try:
            first_head = push(client, initial[-1])[0]
            assert started.wait(5)
            assert pending == [first_head]
            assert db.list_workspace_snapshots("owner") == []
            assert push(client, operation("folders", "separate-write"))[0] > first_head
        finally:
            release.set()
        await_bundle(db, "workspace", first_head)

        next_ops = [operation("notes", f"board-{i}", document_id="workspace") for i in range(150)]
        push(client, *next_ops[:-1])
        assert pending == [first_head]
        second_head = push(client, next_ops[-1])[0]
        await_bundle(db, "workspace", second_head)
        assert pending == [first_head, second_head]
        workers = [thread for thread in threads() if thread.name.startswith("workspace-bundle")]
        assert workers and all(worker.daemon for worker in workers)
    assert all(not worker.is_alive() for worker in workers)
    assert db._memory_keeper is None
    assert db._bundle_inflight == set()


def test_workspace_push_succeeds_when_background_save_fails(lazy_client, monkeypatch):
    client, db = lazy_client
    attempted = Event()
    stage = SnapshotChanges.stage

    def fail_stage(*args, **kwargs):
        attempted.set()
        raise OSError("simulated bundle write failure")

    monkeypatch.setattr(SnapshotChanges, "stage", fail_stage)
    push(client, operation("documents", "workspace"))
    push(client, *(operation("notes", f"first-{i:03}", document_id="workspace") for i in range(50)))
    assert attempted.wait(5)
    deadline = time.monotonic() + 5
    while db._bundle_inflight and time.monotonic() < deadline:
        time.sleep(0.01)
    assert not db._bundle_inflight
    assert db.list_workspace_snapshots("owner", "workspace") == []

    monkeypatch.setattr(SnapshotChanges, "stage", stage)
    head = push(client, *(operation("notes", f"next-{i:03}", document_id="workspace") for i in range(50)))[-1]
    await_bundle(db, "workspace", head)


def test_workspace_stream_orders_focus_and_reconciles_tombstones(lazy_client):
    client, db = lazy_client
    focus = "board:workspace"
    other = "workspace-canvas:workspace:sub"
    old = operation("strokes", "old", document_id="workspace", value={"targetId": focus, "createdAt": 10})
    new = operation("strokes", "new", document_id="workspace", value={"targetId": focus, "updatedAt": 30})
    sub = operation("strokes", "sub", document_id="workspace", value={"targetId": other})
    note = operation("notes", "note", document_id="workspace", value={"targetId": focus})
    pdf = operation("strokes", "pdf", document_id="pdf", value={"targetId": "pdf:pdf:1"})
    link = operation("spatialLinks", "link", document_id="workspace", value={"targetId": focus})
    dead = [operation("strokes", f"dead-{i:03}", document_id="workspace", action="delete") for i in range(112)]
    checkpoint = db.append_operations("owner", [
        operation("documents", "workspace"), operation("documents", "pdf", value={"parentWorkspaceId": "workspace"}),
        old, new, sub, note, pdf, link, *dead,
    ])[-1]
    seed_bundle(db, "workspace")
    delta_delete = operation("strokes", "old", document_id="workspace", action="delete", timestamp=101)
    delta_put = operation("notes", "later", document_id="pdf", timestamp=102)
    delete_cursor, _, head = db.append_operations("owner", [
        delta_delete, operation("strokes", "unrelated", document_id="other"), delta_put,
    ])
    url = f"{WORKSPACES}/workspace/stream?batchSize=50"

    def read(suffix):
        response = client.get(url + suffix, headers=OWNER)
        assert response.status_code == 200
        return [json.loads(line) for line in response.content.splitlines()], len(response.content)

    cold, cold_bytes = read("&cold=true")
    warm, warm_bytes = read("&cold=false")
    assert cold[0] == {"type": "meta", "workspaceId": "workspace", "documentIds": ["pdf", "workspace"],
                       "cursor": head, "snapshotCursor": checkpoint, "mode": "snapshot",
                       "focusTarget": focus, "totalItems": 6}
    assert cold[1] == {"type": "batch", "priority": "focus", "collection": "strokes",
                       "items": [new["value"], old["value"]],
                       "versions": {op["entityId"]: version(op, include_document=True) for op in (new, old)},
                       "deletes": []}
    assert cold[2]["priority"] == "focus" and cold[2]["items"] == [note["value"]]
    assert cold[3]["priority"] == "background" and cold[3]["items"] == [pdf["value"], sub["value"]]
    assert cold[4]["priority"] == "background" and cold[4]["items"] == [link["value"]]
    assert cold[5] == {"type": "ops", "operations": [
        {**delta_delete, "cursor": delete_cursor}, {**delta_put, "cursor": head},
    ]}
    assert cold[6] == {"type": "done", "cursor": head, "snapshotCursor": checkpoint, "deltaIncluded": True}
    assert warm[:5] == cold[:5] and warm[-2:] == cold[-2:]
    assert [len(frame["deletes"]) for frame in warm[5:-2]] == [50, 50, 12]
    assert all(frame["priority"] == "background" and frame["items"] == [] and frame["versions"] == {}
               for frame in warm[5:-2])
    assert [entry for frame in warm[5:-2] for entry in frame["deletes"]] == [
        {"entityId": op["entityId"], **version(op, include_document=True)} for op in dead
    ]
    assert cold_bytes < warm_bytes / 3
    custom, _ = read(f"&focusTarget={other}")
    assert custom[0]["focusTarget"] == other
    assert custom[1]["priority"] == "focus" and custom[1]["items"] == [sub["value"]]


def test_workspace_stream_pages_deltas_to_captured_head(lazy_client, monkeypatch):
    client, db = lazy_client
    db.append_operations("owner", [operation("documents", "workspace")])
    checkpoint = seed_bundle(db, "workspace")["cursor"]
    initial_ops = [operation("notes", f"note-{i}", document_id="workspace") for i in range(3)]
    cursors = db.append_operations("owner", initial_ops)
    read = db.read_operations
    pages = []

    def read_one(owner, since, limit, *, until, workspace_id):
        pages.append((since, until, workspace_id))
        return read(owner, since, 1, until=until, workspace_id=workspace_id)

    def insert_after_meta(count):
        if count == 1:
            db.append_operations("owner", [operation("notes", "outside-head", document_id="workspace")])

    monkeypatch.setattr(db, "read_operations", read_one)
    _, chunks = capture_stream(client.app, f"{WORKSPACES}/workspace/stream", encoding="identity",
                               after_chunk=insert_after_meta)
    frames = [json.loads(chunk) for _, chunk in chunks]
    assert frames[1:-1] == [
        {"type": "ops", "operations": [{**op, "cursor": cursor}]} for op, cursor in zip(initial_ops, cursors)
    ]
    assert pages == [(since, cursors[-1], "workspace") for since in (checkpoint, *cursors[:-1])]
    assert frames[-1]["cursor"] == cursors[-1]


def test_workspace_stream_gzip_flushes_every_line_on_initial_fold(lazy_client):
    client, db = lazy_client
    stroke = operation("strokes", "s", document_id="workspace", value={"targetId": "board:workspace"})
    head = db.append_operations("owner", [operation("documents", "workspace"), stroke])[-1]
    headers, chunks = capture_stream(client.app, f"{WORKSPACES}/workspace/stream")
    assert headers[b"content-type"] == b"application/x-ndjson; charset=utf-8"
    assert headers[b"content-encoding"] == b"gzip"
    assert headers[b"x-accel-buffering"] == b"no"
    assert headers[b"cache-control"] == b"no-store"
    assert b"Accept-Encoding" in headers[b"vary"].split(b", ")
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    frames = []
    for _, chunk in chunks[:-1]:
        decoded = decoder.decompress(chunk)
        assert decoded.endswith(b"\n") and decoded.count(b"\n") == 1
        frames.append(json.loads(decoded))
        assert not decoder.eof
    assert decoder.decompress(chunks[-1][1]) == b"" and decoder.eof
    assert [frame["type"] for frame in frames] == ["meta", "batch", "done"]
    assert frames[0]["mode"] == "bundle"
    assert frames[0]["cursor"] == frames[0]["snapshotCursor"] == head
    assert frames[1]["items"] == [stroke["value"]]
    assert frames[-1]["deltaIncluded"] is True
    await_bundle(db, "workspace", head)
    assert client.get(f"{WORKSPACES}/missing/stream", headers=OWNER).status_code == 404
    assert client.get(f"{WORKSPACES}/workspace/stream?batchSize=49", headers=OWNER).status_code == 422


def test_workspace_cold_open_benchmark(lazy_client, monkeypatch):
    client, db = lazy_client
    workspace = "ws"
    head = db.append_operations("owner", [operation("documents", workspace)])[0]
    rng = random.Random(4)
    strokes, versions = [], {}
    for i in range(8_000):
        entity_id = f"{rng.getrandbits(128):032x}"
        strokes.append({
            "id": entity_id, "targetId": "board:ws" if i < 6_000 else "workspace-canvas:ws:sub",
            "updatedAt": i + 1, "color": "#192433", "width": 2.5,
            "points": [{"x": rng.randrange(0, 1_920_000) / 1000, "y": rng.randrange(0, 1_080_000) / 1000,
                        "pressure": rng.randrange(10, 999) / 1000} for _ in range(96)],
        })
        versions[entity_id] = {"timestamp": i + 1, "opId": f"{rng.getrandbits(128):032x}", "documentId": workspace}
    for i in range(6_900):
        versions[f"{rng.getrandbits(128):032x}"] = {
            "timestamp": i + 1, "opId": f"{rng.getrandbits(128):032x}", "documentId": workspace,
        }
    bundle = {"cursor": head, "workspaceId": workspace, "documentIds": [workspace],
              "strokes": strokes, "versions": {"strokes": versions}}
    db.put_workspace_snapshot("owner", workspace, "benchmark", 1, bundle, kind="bundle", label="", summary=None)
    del bundle, strokes, versions

    url = f"{WORKSPACES}/{workspace}"
    _, snapshot = capture_stream(client.app, f"{url}?mode=snapshot")
    snapshot_ttfb = snapshot[0][0]
    full_size = sum(len(chunk) for _, chunk in snapshot)
    assert snapshot_ttfb < 0.5

    _, first_open = capture_stream(client.app, f"{url}/stream?cold=true")
    assert first_open[1][0] < 1.0

    def unexpected_snapshot_read(*args, **kwargs):
        pytest.fail("The second stream should reuse the parsed bundle")

    monkeypatch.setattr(db.snapshot_store, "read_bundle", unexpected_snapshot_read)
    _, cold = capture_stream(client.app, f"{url}/stream?cold=true")
    _, warm = capture_stream(client.app, f"{url}/stream?cold=false")
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    assert json.loads(decoder.decompress(cold[0][1]))["totalItems"] == 8_000
    first_batch = json.loads(decoder.decompress(cold[1][1]))
    assert cold[0][0] < 0.3
    assert cold[1][0] < 0.3
    assert first_batch["priority"] == "focus" and len(first_batch["items"]) == 400
    assert first_batch["items"][0]["updatedAt"] == 6_000
    first_batch_size = len(cold[1][1])
    cold_size = sum(len(chunk) for _, chunk in cold)
    warm_size = sum(len(chunk) for _, chunk in warm)
    assert first_batch_size < full_size / 10
    assert cold_size < warm_size
    print(
        f"\n8,000 live strokes + 6,900 tombstones\n"
        f"Snapshot cache-hit TTFB {snapshot_ttfb * 1000:.2f} ms, full bundle {full_size:,} gzip bytes\n"
        f"Parsed-cache hit stream TTFB {cold[0][0] * 1000:.2f} ms\n"
        f"First focus batch {first_open[1][0] * 1000:.2f} ms with an empty parsed cache, "
        f"{cold[1][0] * 1000:.2f} ms on a parsed-cache hit, "
        f"{first_batch_size:,} gzip bytes ({first_batch_size / full_size:.1%} of full bundle)\n"
        f"Cold {cold_size:,} gzip bytes, warm {warm_size:,} gzip bytes, "
        f"saved {warm_size - cold_size:,} bytes ({(warm_size - cold_size) / warm_size:.1%})"
    )

