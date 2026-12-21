import json
from hashlib import sha256

from server.app.blob_transfer import BlobTransfer
from server.app import share_rooms
from server.app.share_bundle import SHARE_BUNDLE_CHUNK_BYTES
from server.app.stroke_codec import decode_compact_points, encode_compact_points
from server.tests.test_share_rooms import (
    OWNER,
    SHARE_SESSION,
    WORKSPACE,
    assert_private,
    create_share,
    operation,
    push,
    room_client,
    upload,
    welcome,
)


def _read_chunks(client, base, hashes, headers=None):
    result = []
    for digest in hashes:
        response = client.get(f"{base}/bundle/chunk/{digest}?encoding=identity", headers=headers)
        assert response.status_code == 200, response.text
        assert sha256(response.content).hexdigest() == digest
        result.append(response.content)
    return b"".join(result)


def test_skeleton_prioritizes_target_chunks_and_keeps_full_bootstrap(room_client):
    client, _ = room_client
    first = operation("strokes", "first", value={"targetId": f"board:{WORKSPACE}", "points": [{"x": 1, "y": 2}]})
    second = operation("notes", "second", value={"targetId": "pdf-page:document:2", "text": "note"})
    push(client, first, second)
    token = create_share(client)["token"]
    base = f"/api/share/{token}"

    response = client.get(f"{base}/skeleton")
    assert response.status_code == 200, response.text
    assert_private(response)
    skeleton = response.json()
    assert skeleton["initialTargetId"] == f"board:{WORKSPACE}"
    assert skeleton["allowedResourceIds"] is None
    assert skeleton["participants"] == []
    assert skeleton["totalEntities"] == 2
    bundle = skeleton["bundle"]
    assert bundle["encoding"] == "gzip"
    assert bundle["chunkBytes"] == SHARE_BUNDLE_CHUNK_BYTES
    assert bundle["opChunks"] == [] and bundle["opBytes"] == 0
    assert bundle["targets"][0]["targetId"] == skeleton["initialTargetId"]

    target_payloads = []
    for target in bundle["targets"]:
        assert target["entityCount"] == 1
        payload = _read_chunks(client, base, target["chunks"])
        assert len(payload) == target["bytes"]
        target_payloads.append(json.loads(payload))
    assert [value["targetId"] for value in target_payloads] == [f"board:{WORKSPACE}", "pdf-page:document:2"]
    assert target_payloads[0]["strokes"][0]["id"] == "first"
    assert "compactPoints" in target_payloads[0]["strokes"][0]
    assert "points" not in target_payloads[0]["strokes"][0]
    assert target_payloads[1]["notes"][0]["id"] == "second"
    assert json.loads(_read_chunks(client, base, bundle["metaChunks"]))["blobHashes"] == []
    assert len(response.content) < 50 * 1024

    assert client.get(f"{base}/bootstrap").json()["strokes"]
    assert client.get(f"{base}/bundle").status_code == 200


def test_skeleton_prewarm_reuses_chunks_with_fresh_scoped_participants(room_client, monkeypatch):
    client, _ = room_client
    shared_hash, removed_hash = "1" * 64, "2" * 64
    push(client, operation("images", "shared", value={"sha256": shared_hash}),
         operation("images", "removed", value={"sha256": removed_hash}))
    created = create_share(client)
    base = f"/api/share/{created['token']}"
    owner_url = f"/api/shares/{created['share']['id']}/ws?clientId=host&nickname=Host&color=%23123456"

    with client.websocket_connect(owner_url, headers=OWNER) as owner:
        welcome(owner)
        owner.send_json({"type": "p2p_have", "blobHashes": [shared_hash, removed_hash]})
        owner.send_json({"type": "ping"})
        assert owner.receive_json() == {"type": "pong"}
        push(client, operation("images", "removed", action="delete", timestamp=200))
        assert owner.receive_json()["op"]["entityId"] == "removed"

        service = client.app.state.share_service
        original_scope = service.scope
        bootstrap_calls = []

        def scope(*args, **kwargs):
            if kwargs.get("bootstrap"):
                bootstrap_calls.append(kwargs)
            return original_scope(*args, **kwargs)

        monkeypatch.setattr(service, "scope", scope)
        info = client.get(f"{base}/info?prepareBundle=true")
        assert info.status_code == 200, info.text
        assert len(bootstrap_calls) == 1

        first = client.get(f"{base}/skeleton")
        assert first.status_code == 200, first.text
        manifest = first.json()
        assert manifest["participants"] == info.json()["participants"] == [{
            "clientId": "host", "nickname": "Host", "color": "#123456", "role": "owner",
            "activeTargetId": None, "page": None, "availableBlobs": [shared_hash],
        }]
        assert manifest["share"]["activeCount"] == 1

        with client.websocket_connect(f"{base}/ws?clientId=guest") as guest:
            participants = welcome(guest)["participants"]
            assert owner.receive_json() == {"type": "presence", "participants": participants}
            warm = client.get(f"{base}/skeleton")
            assert warm.status_code == 200, warm.text
            assert warm.json()["participants"] == participants
            assert warm.json()["share"]["activeCount"] == 2
            assert warm.json()["bundle"] == manifest["bundle"]
            assert len(bootstrap_calls) == 1


def test_skeleton_requires_password_and_blob_route_scopes_image_hashes(room_client, monkeypatch):
    client, _ = room_client
    image_data = b"share-room-image"
    image_hash = upload(client, image_data)
    clip_data = b"share-room-clip"
    clip_hash = upload(client, clip_data)
    push(client,
         operation("images", "image", value={"imageSha256": image_hash, "imageMime": "image/png", "imageBytes": len(image_data)}),
         operation("clips", "clip", value={"attachments": [{"sha256": clip_hash}]}))
    token = create_share(client, password="secret")["token"]
    base = f"/api/share/{token}"

    assert client.get(f"{base}/skeleton").status_code == 401
    session = client.post(f"{base}/unlock", json={"password": "secret"}).json()["sessionToken"]
    headers = {SHARE_SESSION: session}
    assert client.get(f"{base}/skeleton", headers=headers).status_code == 200
    blob_url = f"{base}/blobs/{image_hash}"
    assert client.get(blob_url, headers=headers).content == image_data
    assert client.head(blob_url, headers=headers).headers["etag"] == f'"{image_hash}"'
    clip_url = f"{base}/blobs/{clip_hash}"
    assert client.get(clip_url, headers=headers).content == clip_data
    assert client.get(f"{base}/blobs/{'0' * 64}", headers=headers).status_code == 404

    downloads = []

    def signed_download(self, owner, digest, ttl, purpose):
        downloads.append((owner, digest, ttl, purpose))
        return {
            "url": "https://cdn.example.test/image?signature=oss-signed",
            "direct": True,
            "storage_backend": "s3",
        }

    monkeypatch.setattr(
        BlobTransfer,
        "download",
        signed_download,
    )
    redirect = client.get(f"{blob_url}?redirect=1", headers=headers, follow_redirects=False)
    assert redirect.status_code == 302
    assert redirect.headers["location"] == "https://cdn.example.test/image?signature=oss-signed"
    assert redirect.headers["etag"] == f'"{image_hash}"'
    assert downloads == [("owner", image_hash, 120, "share")]


def test_share_signed_url_ttl_is_configurable_and_bounded(monkeypatch):
    monkeypatch.delenv("INKOS_SHARE_SIGNED_URL_TTL_SECONDS", raising=False)
    monkeypatch.delenv("SHARE_SIGNED_URL_TTL_SECONDS", raising=False)
    assert share_rooms.share_signed_url_ttl_seconds() == 120
    monkeypatch.setenv("SHARE_SIGNED_URL_TTL_SECONDS", "45")
    assert share_rooms.share_signed_url_ttl_seconds() == 45
    monkeypatch.setenv("SHARE_SIGNED_URL_TTL_SECONDS", "900")
    assert share_rooms.share_signed_url_ttl_seconds() == 120


def test_public_anon_share_toggle_blocks_creation_and_existing_access(room_client, monkeypatch):
    client, _ = room_client
    policy_url = f"/api/workspaces/{WORKSPACE}/share-policy"
    monkeypatch.setenv("ALLOW_PUBLIC_ANON_SHARE", "false")
    denied = client.put(policy_url, headers=OWNER, json={"link_access": "public_view"})
    assert denied.status_code == 403
    assert denied.json()["detail"]["code"] == "PUBLIC_ANON_SHARE_DISABLED"
    legacy = client.post("/api/shares", headers=OWNER, json={"workspaceId": WORKSPACE})
    assert legacy.status_code == 403
    assert legacy.json()["detail"]["code"] == "PUBLIC_ANON_SHARE_DISABLED"

    monkeypatch.delenv("ALLOW_PUBLIC_ANON_SHARE")
    created = client.put(policy_url, headers=OWNER, json={"link_access": "public_view"})
    assert created.status_code == 200, created.text
    token = created.json()["share_token"]
    monkeypatch.setenv("ALLOW_PUBLIC_ANON_SHARE", "0")
    info = client.get(f"/api/share/{token}/info")
    assert info.status_code == 403
    assert info.json()["detail"]["code"] == "PUBLIC_ANON_SHARE_DISABLED"
    blocked = client.get(f"/api/share/{token}/skeleton")
    assert blocked.status_code == 403
    assert blocked.json()["detail"]["code"] == "PUBLIC_ANON_SHARE_DISABLED"
    blob = client.get(f"/api/share/{token}/blobs/{'0' * 64}")
    assert blob.status_code == 403
    assert blob.json()["detail"]["code"] == "PUBLIC_ANON_SHARE_DISABLED"


def test_revoked_share_token_immediately_denies_blob_and_skeleton(room_client):
    client, _ = room_client
    token = create_share(client)["token"]
    policy_url = f"/api/workspaces/{WORKSPACE}/share-policy"
    share = client.put(policy_url, headers=OWNER, json={"link_access": "off"})
    assert share.status_code == 200, share.text
    for path in (f"/api/share/{token}/skeleton", f"/api/share/{token}/blobs/{'0' * 64}"):
        assert client.get(path).status_code in (403, 404)


def test_sync_preserves_compact_payload_and_compares_retry_geometry_canonically(room_client):
    client, db = room_client
    points = [
        {"x": 1.25, "y": 2.5, "pressure": 0.5, "timestamp": 10},
        {"x": 3.75, "y": 4.0, "pressure": 0.75, "timestamp": 20},
    ]
    compact_points = encode_compact_points(points)
    compact_op = operation(
        "strokes", "compact-retry", value={"targetId": f"board:{WORKSPACE}", "compactPoints": compact_points},
    )
    cursors = push(client, compact_op)

    with db.transaction() as run:
        row = run("SELECT payload FROM operations WHERE op_id = ?", (compact_op["opId"],)).fetchone()
    stored = json.loads(row["payload"])
    assert stored["value"]["compactPoints"] == compact_points
    assert "points" not in stored["value"]
    replay = client.get("/api/sync/ops", headers=OWNER).json()["operations"][-1]
    assert replay == {**compact_op, "cursor": cursors[0]}

    legacy_retry = {**compact_op, "value": {**compact_op["value"], "points": points}}
    legacy_retry["value"].pop("compactPoints")
    retried = client.post("/api/sync/ops", json={"operations": [legacy_retry]}, headers=OWNER)
    assert retried.status_code == 200, retried.text
    assert retried.json() == {"cursors": cursors}


def test_stroke_metadata_patch_merges_without_losing_geometry_and_obeys_lww(room_client):
    client, db = room_client
    points = [{"x": 5.25, "y": 6.5, "pressure": 0.4, "timestamp": 10}]
    compact_points = encode_compact_points(points)
    stroke = operation(
        "strokes", "patched-stroke", timestamp=100,
        value={"targetId": f"board:{WORKSPACE}", "compactPoints": compact_points},
    )
    newer_patch = {
        **operation("strokes", "patched-stroke", timestamp=120, action="patch"),
        "value": {"id": "patched-stroke", "transcription": {"text": "new OCR", "updatedAt": 120}},
    }
    stale_patch = {
        **operation("strokes", "patched-stroke", timestamp=110, action="patch"),
        "value": {"id": "patched-stroke", "transcription": {"text": "stale OCR", "updatedAt": 110}},
    }
    push(client, stroke, newer_patch, stale_patch)

    with db.transaction() as run:
        head = run(
            "SELECT meta_timestamp, meta_payload FROM entity_heads WHERE namespace = 'personal' "
            "AND namespace_id = ? AND collection = 'strokes' AND entity_id = ?",
            ("owner", "patched-stroke"),
        ).fetchone()
    assert head["meta_timestamp"] == 120
    assert json.loads(head["meta_payload"]) == {"id": "patched-stroke", "transcription": {"text": "new OCR", "updatedAt": 120}}

    token = create_share(client)["token"]
    base = f"/api/share/{token}"
    skeleton = client.get(f"{base}/skeleton").json()
    entry = next(item for item in skeleton["bundle"]["targets"] if item["targetId"] == f"board:{WORKSPACE}")
    payload = json.loads(_read_chunks(client, base, entry["chunks"]))
    shared_stroke = next(item for item in payload["strokes"] if item["id"] == "patched-stroke")
    assert shared_stroke["compactPoints"] == compact_points
    assert decode_compact_points(shared_stroke["compactPoints"]) == decode_compact_points(compact_points)
    assert shared_stroke["transcription"] == {"text": "new OCR", "updatedAt": 120}

    deletion = operation("strokes", "patched-stroke", timestamp=130, action="delete")
    late_patch = {
        **operation("strokes", "patched-stroke", timestamp=125, action="patch"),
        "value": {"id": "patched-stroke", "transcription": {"text": "too late", "updatedAt": 125}},
    }
    push(client, deletion, late_patch)
    deleted = client.get(f"{base}/skeleton").json()
    deleted_entry = next(item for item in deleted["bundle"]["targets"] if item["targetId"] == f"board:{WORKSPACE}")
    deleted_payload = json.loads(_read_chunks(client, base, deleted_entry["chunks"]))
    assert not any(item["id"] == "patched-stroke" for item in deleted_payload["strokes"])
    assert json.loads(_read_chunks(client, base, entry["chunks"])) == payload
