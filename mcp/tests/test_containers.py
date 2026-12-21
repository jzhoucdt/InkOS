"""Use real opaque tokens and a file-backed SQLite store across tool calls."""

from hashlib import sha256

from fastapi.testclient import TestClient
import pytest

from mcp.ink_store import make_operation, millis
from mcp.tools.common import frame_untrusted_text
from mcp.tools.containers import manage_document, manage_folder, manage_share, manage_workspace
from mcp.tools.elements import query_elements
from mcp.tools.history import manage_snapshots, query_permissions, workspace_overview
from server.app.db import Database
from server.app.main import create_app
from server.app.services.acl_service import PermissionDeniedError, TreeAclService, UserIdentity
from server.app.services.sync_service import SyncService


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    path = tmp_path / "workspace.db"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    db = Database(f"sqlite:///{path}")
    with TestClient(create_app(db, require_auth=False, resolve_bearer=lambda token: token)) as client:
        def issue(user="local", **options):
            response = client.post("/api/mcp/tokens", json=options, headers={"Authorization": f"Bearer {user}"})
            assert response.status_code == 200
            monkeypatch.setenv("INKOS_MCP_TOKEN", response.json()["token"])

        issue(scope="read,write")
        manage_workspace("create", "lab", title="Lab")
        issue(scope="read,write,admin", workspaceId="lab")
        yield db, issue


def test_container_crud_and_acl_hierarchy(workspace):
    db, _ = workspace
    assert manage_workspace("list")["workspaces"][0]["id"] == "lab"
    manage_folder("create", "one", "Unit 1")
    manage_folder("create", "two", "Unit 2", parentId="one")
    with pytest.raises(ValueError, match="Cyclic"):
        manage_folder("move", "one", parentId="two")
    assert manage_folder("get", "one")["folder"]["parentId"] is None
    manage_folder("move", "two")
    manage_folder("update", "two", "Revision")
    assert {row["name"] for row in manage_folder("list")["folders"]} == {"Unit 1", "Revision"}
    manage_folder("delete", "one")
    source = b"%PDF-1.7\n"
    digest = sha256(source).hexdigest()
    db.put_blob("local", digest, source)
    with pytest.raises(ValueError, match="sourceSha256"):
        manage_document("create", "lab", "invalid", "No source", "pdf")
    assert not db.get_acl_node("document", "invalid")
    manage_document("create", "lab", "exam", "Exam", "pdf", digest, folderId="two")
    assert manage_document("list", "lab")["documents"][0]["sourceSha256"] == digest
    assert query_permissions("lab", "document", "exam")["role"] == "owner"
    manage_document("update", "lab", "exam", "Solutions")
    assert manage_document("get", "lab", "exam")["document"]["title"] == "Solutions"
    assert any(resource["label"] == "Solutions" for resource in workspace_overview("lab")["resources"])
    with pytest.raises(ValueError, match="not empty"):
        manage_folder("delete", "two")
    manage_document("delete", "lab", "exam")
    assert manage_document("list", "lab")["documents"] == []
    manage_folder("delete", "two")
    assert manage_folder("list")["folders"] == []
    manage_document("create", "lab", "remaining", title="Remaining")
    manage_workspace("archive", "lab")
    assert not manage_workspace("list")["workspaces"]
    manage_workspace("delete", "lab")
    with pytest.raises(ValueError, match="Unknown workspace"):
        manage_workspace("get", "lab")
    assert not manage_workspace("list")["workspaces"]


def test_collaborator_inherits_acl_and_sees_shared_documents(workspace):
    db, issue = workspace
    manage_share("grant", "lab", principalId="guest", role="editor")
    issue(user="guest", scope="read,write", workspaceId="lab")
    manage_document("create", "lab", "shared", title="With editor")
    assert query_permissions("lab", "document", "shared")["role"] == "editor"
    issue(scope="read,write")
    assert manage_document("get", "lab", "shared")["document"]["title"] == "With editor"
    manage_document("update", "lab", "shared", title="With owner")
    issue(user="guest", scope="read,write", workspaceId="lab")
    assert manage_document("get", "lab", "shared")["document"]["title"] == "With owner"
    manage_document("delete", "lab", "shared")
    assert manage_document("list", "lab")["documents"] == []
    issue(scope="read,write")
    assert manage_document("list", "lab")["documents"] == []
    issue(user="guest", scope="read,write", workspaceId="lab")
    db.upsert_acl_entry(db.get_acl_node("workspace", "lab")["id"], "guest", "user", "viewer")
    assert query_permissions("lab", "document", "shared")["role"] == "viewer"
    with pytest.raises(PermissionDeniedError):
        manage_document("delete", "lab", "shared")


def test_share_and_scope_boundaries(workspace):
    db, issue = workspace
    manage_share("grant", "lab", principalId="guest", role="editor")
    assert ("guest", "editor") in {(row["principalId"], row["role"]) for row in manage_share("get", "lab")["entries"]}
    link = manage_share("set_link", "lab")["permanentLink"]
    assert db.resolve_permanent_link(link["token"])["role"] == "viewer"
    manage_share("set_link", "lab", enabled=False)
    assert not db.resolve_permanent_link(link["token"])
    manage_share("revoke", "lab", principalId="guest")
    with pytest.raises(PermissionDeniedError):
        manage_share("revoke", "lab", principalId="local")
    with pytest.raises(PermissionDeniedError):
        manage_workspace("create", "other", "Other")
    issue(scope="read,write", workspaceId="lab")
    with pytest.raises(PermissionDeniedError):
        manage_share("grant", "lab", principalId="guest", role="editor")
    assert not manage_share("get", "lab")["entries"]


def test_snapshot_restores_data_and_removes_new_entities(workspace):
    db, _ = workspace
    snapshot = manage_snapshots("create", "lab", label="First")
    assert manage_snapshots("list", "lab")["snapshots"][0]["label"] == frame_untrusted_text("First")
    manage_workspace("update", "lab", title="After")
    manage_document("create", "lab", "new", title="New")
    result = manage_snapshots("restore", "lab", snapshot["snapshotId"])
    assert result["restored"] == 2
    assert manage_workspace("get", "lab")["workspace"]["title"] == "Lab"
    assert not manage_document("list", "lab")["documents"]
    assert len(db.batch_operations("local", result["batchId"])) == 2
    manage_snapshots("delete", "lab", snapshot["snapshotId"])
    assert not manage_snapshots("list", "lab")["snapshots"]


def test_snapshot_cannot_overwrite_a_human_layer_and_rolls_back(workspace):
    db, issue = workspace
    snapshot = manage_snapshots("create", "lab")
    manage_workspace("update", "lab", title="Later title")
    service = SyncService(db, TreeAclService(db))
    note = {"id": "human", "targetId": "board:lab", "content": "Human edit",
            "layerId": "human", "x": 1, "y": 2, "width": 40, "height": 50}
    service.apply_operation(make_operation("lab", "notes", "human", millis(), note), UserIdentity("local"))
    with pytest.raises(PermissionDeniedError):
        manage_snapshots("restore", "lab", snapshot["snapshotId"])
    assert manage_workspace("get", "lab")["workspace"]["title"] == "Later title"
    returned = query_elements("board:lab")["elements"][0]["value"]
    assert returned["id"] == note["id"]
    assert "Human edit" in returned["content"]
    issue(scope="read,write,write_any_layer", workspaceId="lab")
    manage_snapshots("restore", "lab", snapshot["snapshotId"])
    assert not query_elements("board:lab")["elements"]


def test_global_token_reads_owned_workspace_without_guest_edits_shadowing_it(workspace):
    db, issue = workspace
    other = db.upsert_acl_node("workspace", "other", owner="other-user")
    db.upsert_acl_entry(other["id"], "local", "user", "editor")
    service = SyncService(db, TreeAclService(db))
    for timestamp, key in enumerate(("lab", "other"), start=1):
        note = {"id": "same-id", "targetId": f"board:{key}", "content": key}
        service.apply_operation(make_operation(key, "notes", "same-id", timestamp, note), UserIdentity("local"))
    issue(scope="read,write")
    assert manage_snapshots("create", "lab")["summary"]["totalNotes"] == 1
