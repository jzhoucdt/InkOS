from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from threading import Event
from time import perf_counter

from fastapi.testclient import TestClient
import zstandard

from server.app import main, share_bundle, share_rooms
from server.app.db import Database, owner_digest
from server.tests.test_share_rooms import (
    OWNER, SHARE_SESSION, WORKSPACE, assert_private, create_share, operation, push, room_client, seed_workspace, welcome,
)


def _read_identity(client, base, hashes, *, headers=None):
    chunks = []
    for digest in hashes:
        response = client.get(f"{base}/chunk/{digest}?encoding=identity", headers=headers)
        assert response.status_code == 200, response.text
        assert sha256(response.content).hexdigest() == digest
        chunks.append(response.content)
    return b"".join(chunks)


def test_snapshot_checkpoint_can_be_reused_with_a_scoped_tail(room_client):
    client, _ = room_client
    seed_workspace(client, workspace_id="private-workspace")
    initial = operation("strokes", "existing")
    push(client, initial)
    token = create_share(client)["token"]
    public = f"/api/share/{token}"
    base = f"{public}/bundle"
    assert client.get(base).status_code == 200
    visible = operation("strokes", "subsequent", timestamp=200)
    hidden = operation("strokes", "private", document_id="private-workspace")
    visible_cursor, through = push(client, visible, hidden)

    response = client.get(base, params={"encoding": "identity"})
    assert response.status_code == 200
    assert_private(response)
    assert response.headers["cache-control"] == "private, no-store"
    manifest = response.json()
    assert list(manifest).index("snapshotChunks") < list(manifest).index("opChunks")
    assert manifest["cursor"] == through
    snapshot = _read_identity(client, base, manifest["snapshotChunks"])
    tail = _read_identity(client, base, manifest["opChunks"])
    assert len(snapshot) == manifest["snapshotBytes"]
    assert len(tail) == manifest["opBytes"]
    assert json.loads(snapshot)["strokes"] == [initial["value"]]
    assert json.loads(snapshot)["cursor"] < visible_cursor
    assert [json.loads(line) for line in tail.splitlines()] == [{**visible, "cursor": visible_cursor}]
    with client.websocket_connect(f"{public}/ws?cursor={through}") as socket:
        assert welcome(socket)["cursor"] == through

    refreshed = client.get(base, params={"since": through, "encoding": "identity"}).json()
    assert refreshed["opChunks"] == [] and refreshed["opBytes"] == 0
    complete = _read_identity(client, base, refreshed["snapshotChunks"])
    assert json.loads(complete) == client.get(f"{public}/bootstrap").json()
    # A more recent checkpoint cannot strand a client that already received an older manifest.
    assert _read_identity(client, base, manifest["snapshotChunks"]) == snapshot


def test_multichunk_snapshot_zstd_identity_range_and_headers(room_client):
    client, _ = room_client
    points = [{"x": i % 300, "y": i % 400, "p": 0.5} for i in range(48000)]
    token = create_share(client)["token"]
    public = f"/api/share/{token}"
    base = f"{public}/bundle"
    push(client, operation("strokes", "large", value={"points": points, "text": "墨迹"}))

    start = perf_counter()
    response = client.get(base, headers={"Accept-Encoding": "zstd"})
    assert response.status_code == 200
    manifest = response.json()
    hashes = manifest["snapshotChunks"]
    assert manifest["encoding"] == "zstd"
    assert len(hashes) > 1
    plaintext = _read_identity(client, base, hashes)
    snapshot = json.loads(plaintext)
    snapshot_ready_ms = (perf_counter() - start) * 1000
    assert manifest["opChunks"] == [] and manifest["opBytes"] == 0
    assert snapshot == client.get(f"{public}/bootstrap").json()
    assert manifest["snapshotBytes"] == len(plaintext)

    compressed_bytes = 0
    for index, digest in enumerate(hashes):
        chunk_url = f"{base}/chunk/{digest}"
        with client.stream("GET", chunk_url, headers={"Accept-Encoding": "gzip, zstd;q=0.5"}) as compressed:
            assert compressed.status_code == 200
            assert_private(compressed)
            assert compressed.headers["content-encoding"] == "zstd"
            assert compressed.headers["cache-control"] == "public, max-age=31536000, immutable"
            assert compressed.headers["etag"] == f'"{digest}-zstd"'
            assert "Accept-Encoding" in compressed.headers["vary"]
            assert compressed.headers["accept-ranges"] == "bytes"
            wire = b"".join(compressed.iter_raw())
        chunk = zstandard.ZstdDecompressor().decompress(wire)
        start_byte = index * share_bundle.SHARE_BUNDLE_CHUNK_BYTES
        assert chunk == plaintext[start_byte:start_byte + share_bundle.SHARE_BUNDLE_CHUNK_BYTES]
        assert sha256(chunk).hexdigest() == digest
        compressed_bytes += len(wire)
    assert compressed_bytes < len(plaintext)

    digest = hashes[0]
    chunk_url = f"{base}/chunk/{digest}"
    head = client.head(chunk_url, headers={"Accept-Encoding": "zstd;q=0, gzip;q=0, *;q=1"})
    assert head.status_code == 200 and head.content == b""
    assert "content-encoding" not in head.headers
    assert int(head.headers["content-length"]) == share_bundle.SHARE_BUNDLE_CHUNK_BYTES
    ranged = client.get(chunk_url, headers={"Range": "bytes=2-7", "Accept-Encoding": "identity"})
    assert ranged.status_code == 206 and ranged.content == plaintext[2:8]
    assert ranged.headers["content-range"] == f"bytes 2-7/{share_bundle.SHARE_BUNDLE_CHUNK_BYTES}"
    missing_range = client.get(chunk_url, headers={"Range": f"bytes={share_bundle.SHARE_BUNDLE_CHUNK_BYTES + 1}-", "Accept-Encoding": "identity"})
    assert missing_range.status_code == 416
    assert missing_range.headers["cache-control"] == "private, no-store"

    stroke = operation("strokes", "late-ink", timestamp=200, value={"points": points[:2]})
    push(client, stroke)
    joined_at = perf_counter()
    tail = client.get(base, params={"encoding": "identity"}).json()
    assert tail["snapshotChunks"] == hashes
    cached_snapshot_ready_ms = (perf_counter() - joined_at) * 1000
    ops = _read_identity(client, base, tail["opChunks"])
    assert json.loads(ops)["opId"] == stroke["opId"]
    first_ink_ms = (perf_counter() - joined_at) * 1000
    assert cached_snapshot_ready_ms <= first_ink_ms
    print(
        f"snapshot {len(hashes)} chunks of at most {share_bundle.SHARE_BUNDLE_CHUNK_BYTES} bytes, "
        f"{len(plaintext)} identity bytes, {compressed_bytes} zstd bytes, "
        f"manifest {len(response.content)} bytes, tail {tail['opBytes']} bytes, "
        f"cold snapshot {snapshot_ready_ms:.2f} ms, cached snapshot {cached_snapshot_ready_ms:.2f} ms, "
        f"first incremental ink {first_ink_ms:.2f} ms"
    )


def test_bundle_origin_authorizes_each_chunk_and_rechecks_document_scope(room_client, monkeypatch):
    client, _ = room_client
    child = operation("documents", "document", document_id="document", value={"parentWorkspaceId": WORKSPACE})
    push(client, child)
    token = create_share(client, password="unlock")["token"]
    public = f"/api/share/{token}"
    base = f"{public}/bundle"
    assert client.get(base).status_code == 401
    session = client.post(f"{public}/unlock", json={"password": "unlock"}).json()["sessionToken"]
    headers = {SHARE_SESSION: session, "Accept-Encoding": "zstd"}
    monkeypatch.setattr(share_bundle, "_zstandard", lambda: None)
    response = client.get(base, headers=headers)
    assert response.json()["encoding"] == "identity"
    digest = response.json()["snapshotChunks"][0]
    chunk_url = f"{base}/chunk/{digest}"
    forbidden = client.head(chunk_url)
    assert forbidden.status_code == 401
    assert forbidden.headers["cache-control"] == "private, no-store"
    permitted = client.get(chunk_url, headers=headers)
    assert permitted.status_code == 200
    assert "content-encoding" not in permitted.headers
    assert SHARE_SESSION in permitted.headers["vary"]
    assert client.get(f"{base}/chunk/invalid", headers=headers).status_code == 404
    assert client.get(f"{base}/chunk/{'0' * 64}", headers=headers).status_code == 404

    replacement = create_share(client)
    replacement_base = f"/api/share/{replacement['token']}/bundle"
    assert client.get(chunk_url, headers=headers).status_code == 404
    assert client.get(f"{replacement_base}/chunk/{digest}").status_code == 404
    new_digest = client.get(replacement_base).json()["snapshotChunks"][0]
    push(client, operation("documents", "document", document_id="document", action="delete", timestamp=200))
    assert client.get(f"{replacement_base}/chunk/{new_digest}", headers=OWNER).status_code == 404


def _window_operation(op_id, timestamp, points, *, document_id="board-1", collection="strokes"):
    return {
        "opId": op_id, "documentId": document_id, "collection": collection, "entityId": op_id,
        "action": "put", "timestamp": timestamp, "value": {"id": op_id, "points": points},
    }


def test_operations_window_filters_geometry_and_pages_by_cursor(tmp_path):
    database = Database(f"sqlite:///{tmp_path / 'window.sqlite3'}")
    database.initialize()
    inside = [{"x": 2, "y": 2}]
    database.append_operations("other-owner", [_window_operation("other-owner", 20, inside)])
    cursors = database.append_operations("local", [
        _window_operation("lower-excluded", 10, inside),
        _window_operation("upper-included", 30, inside),
        _window_operation("other-board", 20, inside, document_id="board-2"),
        _window_operation("note", 20, inside, collection="notes"),
        _window_operation("outside", 20, [{"x": 10, "y": 10}]),
        _window_operation("crossing", 20, [{"x": -1, "y": 3}, {"x": 8, "y": 3}]),
        _window_operation("no-geometry", 20, ["legacy", {"x": 2}, {"y": 2}, {"x": "2", "y": 2}]),
        _window_operation("non-array", 20, {"x": 2, "y": 2}),
        _window_operation("after-until", 31, inside),
        {"opId": "delete", "documentId": "board-1", "collection": "strokes", "entityId": "upper-included",
         "action": "delete", "timestamp": 24},
    ])

    bounds = {"x0": 0, "y0": 0, "x1": 3, "y1": 3}
    window = {"since": 10, "until": 30, "collection": "strokes", "document_id": "board-1", "bbox": bounds}
    first, has_more = database.read_operations_window("local", **window, limit=1)
    assert [(op["opId"], op["cursor"]) for op in first] == [("upper-included", cursors[1])]
    assert has_more is True
    second, has_more = database.read_operations_window("local", **window, limit=1, after_cursor=cursors[1])
    assert [(op["opId"], op["cursor"]) for op in second] == [("crossing", cursors[5])]
    assert has_more is False
    assert database.read_operations_window("local", collection="notes", bbox=bounds) == ([], False)
    rows, has_more = database.read_operations_window("local", until=20, collection="notes")
    assert [op["opId"] for op in rows] == ["note"]
    assert has_more is False


def test_sync_push_backpressure_releases_queue_and_keeps_batch_limit(tmp_path, monkeypatch):
    database = Database(f"sqlite:///{tmp_path / 'queued.sqlite3'}")
    monkeypatch.setattr(main, "MAX_PENDING_OPERATIONS_PER_OWNER", 2)
    original_append = database.append_operations
    started = Event()
    release = Event()

    def hold_first_batch(owner, operations, **kwargs):
        if operations[0]["opId"] == "first":
            started.set()
            assert release.wait(timeout=15)
        return original_append(owner, operations, **kwargs)

    monkeypatch.setattr(database, "append_operations", hold_first_batch)
    path = "/api/sync/ops"
    points = [{"x": 1, "y": 1}]
    first = {"operations": [_window_operation(op_id, 100, points) for op_id in ("first", "second")]}
    following = {"operations": [_window_operation("next", 100, points)]}
    oversized = {"operations": following["operations"] * (main.MAX_OPERATIONS_PER_BATCH + 1)}
    with TestClient(main.create_app(database)) as client, ThreadPoolExecutor(max_workers=1) as requests:
        held = requests.submit(client.post, path, json=first)
        try:
            assert started.wait(timeout=15)
            rejected = client.post(path, json=following)
            assert rejected.status_code == 429
            assert rejected.json()["detail"]["code"] == "backpressure"
            assert rejected.headers["Retry-After"] == "1"
            assert client.post(path, json=oversized).status_code == 422
        finally:
            release.set()
        assert held.result(timeout=15).status_code == 200
        assert client.post(path, json=following).status_code == 200
        assert [op["opId"] for op in client.get(path).json()["operations"]] == ["first", "second", "next"]


def test_gzip_bundle_and_document_version_scope_fast_path(room_client, monkeypatch):
    import gzip

    client, db = room_client
    push(client, operation("documents", "child", value={"parentWorkspaceId": WORKSPACE}),
         operation("notes", "compressible", value={"text": "ink " * 10000}))
    created = create_share(client)
    base = f"/api/share/{created['token']}/bundle"
    manifest = client.get(f"{base}?encoding=gzip").json()
    assert manifest["encoding"] == "gzip"
    assert manifest["chunkBytes"] == 1024 * 1024
    service = client.app.state.share_service
    original_scope = service.scope
    calls = []

    def scope(*args, **kwargs):
        calls.append(kwargs)
        return original_scope(*args, **kwargs)

    monkeypatch.setattr(service, "scope", scope)
    digest = manifest["snapshotChunks"][0]
    url = f"{base}/chunk/{digest}"
    identity = client.get(f"{url}?encoding=identity")
    with client.stream("GET", f"{url}?encoding=gzip") as response:
        assert response.headers["content-encoding"] == "gzip"
        assert "Accept-Encoding" in response.headers["vary"]
        assert response.headers["cache-control"] == share_bundle.SHARE_BUNDLE_IMMUTABLE
        assert response.headers["etag"] != identity.headers["etag"]
        wire = b"".join(response.iter_raw())
    plaintext = gzip.decompress(wire)
    assert plaintext == identity.content
    assert sha256(plaintext).hexdigest() == digest
    assert calls == []
    push(client, operation("notes", "unrelated"))
    assert client.get(url).status_code == 200
    assert calls == []
    version = db.documents_version("owner")
    push(client, operation("documents", "child", timestamp=200,
                           value={"parentWorkspaceId": WORKSPACE, "trashedAt": 200}))
    assert db.documents_version("owner") > version
    assert client.get(url).status_code == 404
    assert calls == [{"blobs": False}]


def test_compressed_checkpoint_budget_is_separate_from_raw_limit(room_client, monkeypatch):
    client, _ = room_client
    push(client, operation("notes", "compressible-budget", value={"text": "same text " * 12000}))
    created = create_share(client)
    base = f"/api/share/{created['token']}/bundle"

    monkeypatch.setattr(share_bundle, "SHARE_BUNDLE_CACHE_BYTES", 64 * 1024)
    monkeypatch.setattr(share_bundle, "SHARE_BUNDLE_MAX_RAW_BYTES", 4 * 1024 * 1024)
    response = client.get(base)
    assert response.status_code == 200
    manifest = response.json()
    assert manifest["snapshotBytes"] > share_bundle.SHARE_BUNDLE_CACHE_BYTES
    digest = manifest["snapshotChunks"][0]
    assert client.get(f"{base}/chunk/{digest}?encoding=identity").status_code == 200

    monkeypatch.setattr(share_bundle, "SHARE_BUNDLE_MAX_RAW_BYTES", 128)
    assert client.get(base).status_code == 503

    monkeypatch.setattr(share_bundle, "SHARE_BUNDLE_MAX_RAW_BYTES", 4 * 1024 * 1024)
    monkeypatch.setattr(share_bundle, "SHARE_BUNDLE_CACHE_BYTES", 1)
    assert client.get(base).status_code == 503


def test_cached_gzip_chunk_get_does_not_recompress(room_client, monkeypatch):
    import gzip

    client, _ = room_client
    push(client, operation("notes", "gzip-cache", value={"text": "cached " * 1000}))
    created = create_share(client)
    base = f"/api/share/{created['token']}/bundle"
    manifest = client.get(f"{base}?encoding=gzip").json()
    digest = manifest["snapshotChunks"][0]

    def reject_compression(*args, **kwargs):
        raise AssertionError("chunk GET recompressed cached gzip data")

    monkeypatch.setattr(share_bundle.gzip, "compress", reject_compression)
    with client.stream("GET", f"{base}/chunk/{digest}?encoding=gzip") as response:
        assert response.status_code == 200
        compressed = b"".join(response.iter_raw())
    raw = client.get(f"{base}/chunk/{digest}?encoding=identity").content
    assert gzip.decompress(compressed) == raw
    assert sha256(raw).hexdigest() == digest


def test_postgres_add_columns_only_alters_missing_columns(tmp_path):
    database = Database(f"sqlite:///{tmp_path / 'ddl.sqlite3'}")
    database.postgres = True
    statements = []

    class Result:
        def fetchall(self):
            return [{"column_name": "present"}]

    def run(statement, params=()):
        statements.append((statement, params))
        return Result()

    database._add_columns(run, "example", {"present": "TEXT", "missing": "BIGINT"})
    assert [statement for statement, _ in statements if statement.startswith("ALTER TABLE")] == [
        "ALTER TABLE example ADD COLUMN IF NOT EXISTS missing BIGINT",
    ]
    assert "information_schema.columns" in statements[0][0]


def test_share_encoding_negotiation(monkeypatch):
    negotiate = share_bundle.negotiate_share_encoding
    assert negotiate("identity", "gzip") == "gzip"
    assert negotiate("identity", "zstd") == "zstd"
    assert negotiate("gzip;q=1, zstd;q=0.1") == "zstd"
    assert negotiate("zstd;q=0, gzip;q=0.5") == "gzip"
    assert negotiate("zstd;q=0, gzip;q=0") == "identity"
    monkeypatch.setattr(share_bundle, "_zstandard", lambda: None)
    assert negotiate("gzip", "zstd") == "gzip"
    assert negotiate("zstd", "zstd") == "identity"


def test_share_persisted_snapshot_delta_matches_full_fold(room_client, monkeypatch):
    client, db = room_client
    push(client, operation("documents", "child", value={"parentWorkspaceId": WORKSPACE}))
    batch = [operation("strokes", f"fold-{i}", value={"targetId": f"workspace-canvas:{WORKSPACE}:one"})
             for i in range(500)]
    push(client, *batch)
    push(client, operation("notes", "tombstone", action="delete"),
         operation("images", "asset", value={"sha256": "a" * 64}))
    created = create_share(client)
    share = db.get_share_by_id(created["share"]["id"])
    url = f"/api/share/{created['token']}/bootstrap"
    assert client.get(url).status_code == 200
    snapshots = db.list_workspace_snapshots("owner", WORKSPACE)
    assert snapshots[0]["kind"] == "bundle"
    with db.transaction() as run:
        persisted_cursor = db._latest_workspace_bundle(run, "owner", WORKSPACE)["head_cursor"]
    assert snapshots[0]["id"] == f"bundle-{owner_digest(WORKSPACE)}-{persisted_cursor}"
    # Exercise the persisted fast path through a new Database instance.
    restarted = Database(db.url)
    changes = [
        operation("strokes", "fold-0", timestamp=200, action="delete"),
        operation("strokes", "fold-1", timestamp=201, document_id="child", value={"targetId": "docx-page:child:2"}),
        operation("notes", "new", timestamp=202, value={"text": "new"}),
        operation("notes", "tombstone", timestamp=50, value={"text": "older than delete"}),
        operation("images", "asset", timestamp=203, action="delete"),
    ]
    push(client, *changes)
    with restarted.transaction() as run:
        checkpoint = restarted._latest_workspace_bundle(run, "owner", WORKSPACE)["head_cursor"]
    full_reader = restarted.read_share_annotation_winners
    queries = []

    def delta_only(run, owner, doc_ids, **kwargs):
        queries.append(kwargs.get("since", 0))
        assert kwargs["since"] == checkpoint
        return full_reader(run, owner, doc_ids, **kwargs)

    monkeypatch.setattr(restarted, "read_share_annotation_winners", delta_only)
    actual = share_rooms.ShareService(restarted).scope(share, bootstrap=True)
    assert queries == [checkpoint]
    with db.transaction(consistent_read=True) as run:
        expected = share_rooms.resolve_workspace_scope(db.read_workspace_documents(run, "owner"), WORKSPACE)
        winners = db.read_share_annotation_winners(run, "owner", list(expected.documents))
        monkeypatch.setattr(db, "read_share_annotation_winners_from_snapshot", lambda *args, **kwargs: winners)
        share_rooms.load_workspace_annotations(db, run, "owner", expected, blobs_only=False)
    assert actual.annotations == expected.annotations
    assert actual.versions == expected.versions
    assert actual.blob_hashes == expected.blob_hashes
    assert actual.cursor == expected.cursor
    assert "tombstone" in actual.versions["notes"]
    assert actual.annotations["images"] == []


def test_snapshot_payload_cursor_and_document_set_fallback(room_client, monkeypatch):
    client, db = room_client
    initial = operation("notes", "before")
    push(client, initial)
    created = create_share(client)
    bundle = db.read_workspace_bundle("owner", WORKSPACE)
    later = operation("notes", "after", timestamp=200)
    push(client, later)
    db.put_workspace_snapshot("owner", WORKSPACE, "bundle-test", 100, bundle,
                              kind="bundle", label="", summary=None)
    with db.transaction() as run:
        row = run("SELECT head_cursor FROM snapshots WHERE id = ?", ("bundle-test",)).fetchone()
        assert row["head_cursor"] == bundle["cursor"]
    public = f"/api/share/{created['token']}/bootstrap"
    assert client.get(public).json()["notes"] == [later["value"], initial["value"]]
    push(client, operation("documents", "new-child", value={"parentWorkspaceId": WORKSPACE}),
         operation("notes", "child-note", document_id="new-child"))
    original = db.read_share_annotation_winners
    calls = []

    def read(*args, **kwargs):
        calls.append(kwargs.get("since", 0))
        return original(*args, **kwargs)

    monkeypatch.setattr(db, "read_share_annotation_winners", read)
    assert len(client.get(public).json()["notes"]) == 3
    assert calls == [0]


def test_share_snapshot_persistence_failure_preserves_bootstrap(room_client, monkeypatch):
    client, db = room_client
    push(client, *[operation("notes", f"note-{i}") for i in range(500)])
    created = create_share(client)

    def fail(*args, **kwargs):
        raise OSError("checkpoint unavailable")

    monkeypatch.setattr(db, "put_workspace_snapshot", fail)
    response = client.get(f"/api/share/{created['token']}/bootstrap")
    assert response.status_code == 200
    assert len(response.json()["notes"]) == 500
