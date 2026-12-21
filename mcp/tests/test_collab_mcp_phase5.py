"""Phase 5B collaboration, visibility, semantic and rendering integration matrix."""

from base64 import b64decode
from io import BytesIO
import json
from types import SimpleNamespace

from PIL import Image
import pytest
from starlette.testclient import TestClient

from mcp.ink_mcp_http import create_http_app
from mcp.ink_mcp_server import ink_get_dirty_clusters
from mcp.tools.containers import manage_share, manage_workspace
from mcp.tools.content import extract_content, manage_layers
from mcp.tools.elements import mutate_elements, query_elements
from mcp.tools.spatial import query_spatial
from server.app.db import Database
from server.app.main import create_app
from server.app.services.acl_service import PermissionDeniedError


TARGET = "board:phase5b"
COLLAB_LAYER = "ai-collaborator"
OWNER_LAYER = "owner-private"
SHARED_LAYER = "shared-review"


def _rpc(client, method, params=None, token=None):
    headers = {"Accept": "application/json, text/event-stream"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return client.post("/mcp", headers=headers, json={
        "jsonrpc": "2.0", "id": 1, "method": method, "params": params or {},
    })


def _call_result(client, name, arguments, token):
    response = _rpc(client, "tools/call", {"name": name, "arguments": arguments}, token)
    assert response.status_code == 200
    result = response.json()["result"]
    return result.get("structuredContent", result)


def _http_image(client, arguments, token):
    response = _rpc(client, "tools/call", {"name": "extract_content", "arguments": arguments}, token)
    assert response.status_code == 200
    result = response.json()["result"]
    assert not result.get("isError")
    metadata = result["structuredContent"]
    image = next(item for item in result["content"] if item.get("type") == "image")
    return metadata, Image.open(BytesIO(b64decode(image["data"])))


def _walk(value):
    yield value
    if isinstance(value, dict):
        for item in value.values():
            yield from _walk(item)
    elif isinstance(value, list):
        for item in value:
            yield from _walk(item)


def _has_raw_points(value):
    for item in _walk(value):
        if isinstance(item, dict) and any(key in item for key in ("points", "rawPoints")):
            return True
        if isinstance(item, list) and item and all(
            isinstance(pair, (list, tuple)) and len(pair) == 2
            and all(isinstance(number, (int, float)) for number in pair)
            for pair in item
        ):
            return True
    return False


def _stroke(stroke_id, layer_id, color, *, author, text=None):
    value = {
        "targetId": TARGET,
        "layerId": layer_id,
        "brush": {"kind": "gel", "color": color, "size": 8, "opacity": 1},
        "points": [{"x": 40, "y": 40}, {"x": 180, "y": 90}],
        "bbox": {"minX": 40, "minY": 40, "maxX": 180, "maxY": 90},
        "authorUserId": author,
    }
    if text:
        value["transcription"] = {"text": text, "latex": "A v = \\lambda v"}
    return {"collection": "strokes", "entityId": stroke_id, "value": value}


def _note(note_id, layer_id, content, *, author):
    return {"collection": "notes", "entityId": note_id,
            "value": {"targetId": TARGET, "layerId": layer_id, "content": content,
                       "x": 70, "y": 110, "width": 360, "height": 90,
                       "authorUserId": author}}


@pytest.fixture
def collab_env(tmp_path, monkeypatch):
    path = tmp_path / "phase5b.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("INKOS_MCP_OWNER", raising=False)
    monkeypatch.delenv("INKOS_MCP_TOKEN", raising=False)
    db = Database(f"sqlite:///{path}")
    db.initialize()
    token_api = TestClient(create_app(db, require_auth=False, resolve_bearer=lambda token: token))
    token_api.__enter__()
    api = TestClient(create_http_app())
    api.__enter__()

    def issue(user, *, scope="read", workspace_id=None):
        body = {"scope": scope}
        if workspace_id:
            body["workspaceId"] = workspace_id
        response = token_api.post("/api/mcp/tokens", json=body,
                            headers={"Authorization": f"Bearer {user}"})
        assert response.status_code == 200, response.text
        return response.json()["token"]

    owner_global = issue("owner", scope="read,write")
    monkeypatch.setenv("INKOS_MCP_TOKEN", owner_global)
    manage_workspace("create", "phase5b", title="Phase 5B")
    owner = issue("owner", scope="read,write,admin,write_any_layer", workspace_id="phase5b")
    monkeypatch.setenv("INKOS_MCP_TOKEN", owner)
    manage_share("grant", "phase5b", principalId="collaborator", role="editor")
    manage_share("grant", "phase5b", principalId="viewer", role="viewer")
    manage_share("set_link", "phase5b", enabled=True)
    collaborator = issue("collaborator", scope="read,write", workspace_id="phase5b")
    viewer = issue("viewer", scope="read", workspace_id="phase5b")
    stranger = issue("stranger", scope="read")

    def use(token):
        monkeypatch.setenv("INKOS_MCP_TOKEN", token)

    env = SimpleNamespace(path=path, db=db, api=api, token_api=token_api, issue=issue, use=use,
                          owner=owner, collaborator=collaborator, viewer=viewer,
                          stranger=stranger)
    try:
        yield env
    finally:
        api.__exit__(None, None, None)
        token_api.__exit__(None, None, None)
        db.close()


def _seed_author_layers(env):
    env.use(env.owner)
    manage_layers(TARGET, "create", layerId=SHARED_LAYER,
                  layer={"name": "Shared review", "visibility": "shared"})
    mutate_elements(TARGET, "create", [_stroke("owner-shared", SHARED_LAYER, "#2563eb", author="owner")])
    mutate_elements(TARGET, "create", [_note("owner-shared-note", SHARED_LAYER,
                                              "Shared review content", author="owner")])
    env.use(env.collaborator)
    manage_layers(TARGET, "create", layer={"name": "Collaborator private", "visibility": "private",
                                            "ownerUserId": "collaborator"})
    mutate_elements(TARGET, "create", [_stroke("collab-private-stroke", COLLAB_LAYER, "#ff00ff",
                                                 author="collaborator", text="SECRET_COLLAB_DRAFT")])
    mutate_elements(TARGET, "create", [_note("collab-private-note", COLLAB_LAYER,
                                              "SECRET_COLLAB_DRAFT", author="collaborator")])
    env.use(env.owner)
    manage_layers(TARGET, "create", layerId=OWNER_LAYER,
                  layer={"name": "Owner private", "visibility": "private", "ownerUserId": "owner"})
    mutate_elements(TARGET, "create", [_stroke("owner-private-stroke", OWNER_LAYER, "#7c3aed",
                                                 author="owner", text="SECRET_OWNER_DRAFT")])
    mutate_elements(TARGET, "create", [_note("owner-private-note", OWNER_LAYER,
                                              "SECRET_OWNER_DRAFT", author="owner")])


def _read_text(env, token):
    env.use(token)
    return extract_content(TARGET, "text")


def test_shared_acl_visibility_and_revocation_across_tools_and_http(collab_env):
    env = collab_env
    _seed_author_layers(env)
    env.use(env.collaborator)
    listed = manage_workspace("list")["workspaces"]
    row = next(item for item in listed if item["id"] == "phase5b")
    assert row["accessRole"] == "editor" and row["isShared"] is True
    overview = _call_result(env.api, "workspace_overview", {"workspaceId": "phase5b"}, env.collaborator)
    assert overview["workspace_id"] == "phase5b"
    assert "Shared review content" in _read_text(env, env.collaborator)["text"]
    assert query_elements(TARGET)["elements"]
    assert query_spatial(TARGET, "occupied_rects")["rects"]
    shared_render = _call_result(env.api, "extract_content", {
        "canvasTargetId": TARGET, "operation": "preview",
    }, env.collaborator)
    assert shared_render["mimeType"] == "image/png"
    http_elements = _call_result(env.api, "query_elements", {
        "canvasTargetId": TARGET, "author_filter": "owner",
    }, env.collaborator)
    http_spatial = _call_result(env.api, "query_spatial", {
        "canvasTargetId": TARGET, "operation": "occupied_rects",
    }, env.collaborator)
    assert http_elements["elements"] and http_spatial["rects"]

    env.use(env.stranger)
    assert manage_workspace("list")["workspaces"] == []
    with pytest.raises(PermissionDeniedError):
        extract_content(TARGET, "text")
    with pytest.raises(PermissionDeniedError):
        query_elements(TARGET)
    denied_render = _call_result(env.api, "extract_content", {
        "canvasTargetId": TARGET, "operation": "preview",
    }, env.stranger)
    assert denied_render["status"] == 403
    env.use(env.viewer)
    with pytest.raises(PermissionDeniedError):
        mutate_elements(TARGET, "create", [_note("viewer-note", SHARED_LAYER, "blocked", author="viewer")])

    env.use(env.owner)
    active_link = manage_share("get", "phase5b")["permanentLink"]
    assert active_link and active_link["role"] == "viewer"
    manage_share("set_link", "phase5b", enabled=False)
    assert manage_share("get", "phase5b")["permanentLink"] is None
    manage_share("grant", "phase5b", principalId="collaborator", role="editor")
    manage_share("revoke", "phase5b", principalId="collaborator")
    env.use(env.collaborator)
    with pytest.raises(PermissionDeniedError):
        manage_workspace("list")
    assert _rpc(env.api, "tools/list", token=env.collaborator).status_code == 401
    assert _rpc(env.api, "tools/call", {"name": "extract_content", "arguments": {
        "canvasTargetId": TARGET, "operation": "text",
    }}, env.collaborator).status_code == 401


def test_private_layers_are_strictly_invisible_and_own_content_remains_visible(collab_env):
    env = collab_env
    _seed_author_layers(env)
    owner_text = _read_text(env, env.owner)
    collaborator_text = _read_text(env, env.collaborator)
    assert "SECRET_OWNER_DRAFT" in owner_text["text"]
    assert "SECRET_COLLAB_DRAFT" not in owner_text["text"]
    assert "SECRET_COLLAB_DRAFT" in collaborator_text["text"]
    assert "SECRET_OWNER_DRAFT" not in collaborator_text["text"]
    env.use(env.owner)
    owner_ids = {item["elementId"] for item in query_elements(TARGET)["elements"]}
    assert "owner-private-stroke" in owner_ids and "collab-private-stroke" not in owner_ids
    owner_rects = query_spatial(TARGET, "occupied_rects")["rects"]
    assert all(rect["elementId"] != "collab-private-stroke" for rect in owner_rects)
    owner_search = ink_get_dirty_clusters(doc_id="phase5b")
    assert "SECRET_COLLAB_DRAFT" not in json.dumps(owner_search, ensure_ascii=False)
    assert "collab-private-stroke" not in json.dumps(owner_search, ensure_ascii=False)
    _, image = _http_image(env.api, {"canvasTargetId": TARGET, "operation": "preview",
                                    "annotate_authors": True}, env.owner)
    with image:
        magenta = sum(1 for red, green, blue, *_ in image.convert("RGBA").getdata()
                      if red > 180 and blue > 180 and green < 100)
        assert magenta == 0
    env.use(env.collaborator)
    collaborator_semantic = extract_content(TARGET, "text")
    collaborator_layer = next(item for item in collaborator_semantic["pages"][0]["layers"]
                              if item["id"] == COLLAB_LAYER)
    assert collaborator_layer["authors"][0]["role"] == "editor"
    collaborator_ids = {item["elementId"] for item in query_elements(TARGET)["elements"]}
    assert "collab-private-stroke" in collaborator_ids and "owner-private-stroke" not in collaborator_ids
    _, image = _http_image(env.api, {"canvasTargetId": TARGET, "operation": "preview",
                                    "annotate_authors": True}, env.collaborator)
    with image:
        magenta = sum(1 for red, green, blue, *_ in image.convert("RGBA").getdata()
                      if red > 180 and blue > 180 and green < 100)
        assert magenta > 0
    owner_http = _call_result(env.api, "extract_content", {
        "canvasTargetId": TARGET, "operation": "text",
    }, env.owner)
    collaborator_http = _call_result(env.api, "extract_content", {
        "canvasTargetId": TARGET, "operation": "text",
    }, env.collaborator)
    assert "SECRET_COLLAB_DRAFT" not in json.dumps(owner_http, ensure_ascii=False)
    assert "SECRET_OWNER_DRAFT" not in json.dumps(collaborator_http, ensure_ascii=False)


def test_structured_author_grouping_filters_and_point_redaction(collab_env):
    env = collab_env
    _seed_author_layers(env)
    env.use(env.owner)
    output = extract_content(TARGET, "text")
    assert output["pages"]
    layer = next(item for item in output["pages"][0]["layers"] if item["id"] == OWNER_LAYER)
    assert layer["visibility"] == "private" and layer["ownerUserId"] == "owner"
    author = layer["authors"][0]
    assert {"authorUserId", "authorName", "role", "ocrText", "mathExpressions", "annotations",
            "timestamps", "spatialRefs"}.issubset(author)
    assert not _has_raw_points(output)
    assert "SECRET_COLLAB_DRAFT" not in json.dumps(output, ensure_ascii=False)
    owner_only = extract_content(TARGET, "text", author_filter="owner")
    assert "SECRET_OWNER_DRAFT" in owner_only["text"]
    assert "Shared review content" in owner_only["text"]
    assert all(author["authorUserId"] == "owner"
               for page in owner_only["pages"] for item in page["layers"] for author in item["authors"])
    layer_only = extract_content(TARGET, "text", layer_filter=OWNER_LAYER)
    assert "SECRET_OWNER_DRAFT" in layer_only["text"]
    assert "Shared review content" not in layer_only["text"]
    assert extract_content(TARGET, "text", group_by_author=False)["pages"] == []
    elements = query_elements(TARGET, author_filter="owner", layer_filter=SHARED_LAYER)
    assert elements["elements"] and all(item["layerId"] == SHARED_LAYER for item in elements["elements"])
    assert not _has_raw_points(elements)
    http = _call_result(env.api, "extract_content", {
        "canvasTargetId": TARGET, "operation": "text", "author_filter": "owner",
    }, env.owner)
    assert "SECRET_COLLAB_DRAFT" not in json.dumps(http, ensure_ascii=False)
    assert not _has_raw_points(http)


def test_http_render_filters_authors_and_layers(collab_env):
    env = collab_env
    _seed_author_layers(env)
    rendered = _call_result(env.api, "extract_content", {
        "canvasTargetId": TARGET, "operation": "preview", "annotate_authors": True,
        "author_filter": "owner", "layer_filter": OWNER_LAYER,
    }, env.owner)
    assert rendered["mimeType"] == "image/png"
    assert "png_base64" not in json.dumps({key: value for key, value in rendered.items()
                                             if key != "png_base64"})
