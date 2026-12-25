"""D34 freezes the client type and simulates the oldest supported wire reader."""

from pathlib import Path
import re

from fastapi.testclient import TestClient
import pytest

from server.app.db import Database
from server.app.main import create_app


SRC = Path(__file__).resolve().parents[2] / "src"
LOCAL = {"syncState", "syncError", "lastOpenedAt", "coverDataUrl", "pinnedOffline", "onDemandCachedAt",
         "sourceLocalOnly", "externalOrigin"}
SYNCED = {
    "id": "doc", "kind": "board", "title": "Study", "description": "Workspace summary", "parentWorkspaceId": None,
    "workspace": {"groups": []}, "toolWheel": {"slots": []}, "folderId": None,
    "tags": ["reading"], "starred": False, "pinned": True, "trashedAt": None,
    "sourceSha256": None, "thumbnailPacks": {"pdfSha256": "a" * 64, "batches": []},
    "coverBlobSha256": "a" * 64,
    "pageCount": 1, "readingState": {"page": 1, "zoom": 1, "scrollY": 0},
    "createdAt": 1, "updatedAt": 2, "paper": {}, "paperOverride": {},
    "scratchpadPaperOverride": {}, "layers": [], "layerMode": "simple", "activeLayerId": "a",
    "artboard": {}, "virtualPages": [], "hiddenPages": [], "frames": [], "clusters": [],
}


def test_d34_client_document_contract():
    types = (SRC / "types/ink.ts").read_text(encoding="utf-8")
    declaration = re.search(r"interface InkDocument\s*\{(.*?)\n\}", types, re.S)[1]
    assert set(re.findall(r"^\s*(\w+)\??:", declaration, re.M)) == set(SYNCED) | LOCAL
    assert re.search(r"\bkind:\s*WorkspaceMode;", declaration)
    kinds = re.search(r"type WorkspaceMode\s*=\s*([^;]+)", types)[1]
    assert {item.strip(" '\"") for item in kinds.split("|")} == {"board", "pdf", "docx"}
    client = (SRC / "sync/syncClient.ts").read_text(encoding="utf-8")
    assert "documents: InkDocument[]" in client
    source = (SRC / "sync/workspaceSync.ts").read_text(encoding="utf-8")
    remote = re.search(r"function remoteDocument\(.*?\n\}", source, re.S)[0]
    assert re.search(r"\['board', 'pdf', 'docx'\]\.includes\(value.kind", remote)
    assert not re.search(r"\b(acl|aclNodeId|collaboration|metadata|permissions)\s*:", remote)


@pytest.mark.parametrize("kind", ["board", "pdf", "docx"])
def test_d34_legacy_document_round_trip(tmp_path, kind):
    db = Database(f"sqlite:///{tmp_path / 'legacy.db'}")
    with TestClient(create_app(db, require_auth=False)) as client:
        node = db.upsert_acl_node("document", "doc", owner="local")
        db.upsert_acl_entry(node["id"], "reader", "user", "viewer")
        path = "/api/acl/nodes/document/doc"
        before = client.get(path).json()
        assert before["effectiveRole"] == "owner" and len(before["entries"]) == 2
        value = {**SYNCED, "kind": kind}
        private = {"aclNodeId": node["id"], "acl": {}, "metadata": {}, "collaboration": {}}
        op = {
            "opId": "original", "collection": "documents", "documentId": "doc", "entityId": "doc",
            "action": "put", "timestamp": 2, "value": {**value, **private},
            "previous_value": {"id": "hidden"}, "author_user_id": "forged", "ops_namespace": "shared",
            "namespace_id": "hidden", "acl_node_id": node["id"], "via": "mcp",
        }
        endpoint = "/api/sync/ops"
        assert client.post(endpoint, json={"operations": [op]}).status_code == 200
        first = client.get(endpoint).json()["operations"][0]
        assert first["value"] == value
        legacy = {key: first["value"][key] for key in SYNCED}
        following = {**first, "value": legacy, "opId": "legacy"}
        assert client.post(endpoint, json={"operations": [following]}).status_code == 200
        operations = client.get(endpoint).json()["operations"]
        assert len(operations) == 2
        for row in operations:
            assert set(row) == {"opId", "documentId", "collection", "entityId", "action", "value", "timestamp", "cursor"}
            assert row["value"] == value
        assert client.get(path).json() == before
        with db.transaction() as run:
            row = run("SELECT previous_value, author_user_id FROM operations WHERE op_id = 'legacy'").fetchone()
            assert row["previous_value"] and row["author_user_id"] == "local"
