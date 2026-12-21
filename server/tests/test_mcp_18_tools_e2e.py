"""Stage 4B through FastMCP, the sync API and an actual collaboration WebSocket."""

import asyncio
from hashlib import sha256
from io import BytesIO
from itertools import combinations
import json
import time

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from mcp.ink_mcp_http import create_http_app, create_mcp_server
from mcp.ink_mcp_server import RpcError, dispatch
from mcp.ink_store import make_operation, millis
from mcp.tools.common import frame_untrusted_text
from server.app.db import Database
from server.app.main import create_app


TOOLS = {
    "manage_folder", "manage_workspace", "manage_document", "manage_share",
    "query_elements", "mutate_elements", "batch_edit", "query_spatial", "anchor_to",
    "manage_layers", "manage_annotations", "manage_links", "extract_content", "import_content",
    "workspace_overview", "manage_snapshots", "revert_batch", "query_permissions",
}
WS = "study"
BOARD = "board:study"
PDF = "pdf-page:exam:1"
HUMAN = {"Authorization": "Bearer teacher-login"}


def test_exact_fastmcp_and_stdio_registries():
    registered = asyncio.run(create_mcp_server().list_tools())
    assert len(registered) == 18
    assert {tool.name for tool in registered} == TOOLS
    schemas = {tool["name"]: tool["inputSchema"] for tool in dispatch("tools/list", {})["tools"]}
    assert set(schemas) == TOOLS
    assert "baseVersion" in schemas["batch_edit"]["required"]
    assert "oneOf" in schemas["batch_edit"]["properties"]["ops"]["items"]
    assert schemas["mutate_elements"]["properties"]["entities"]["maxItems"] == 50


class Study:
    def __init__(self, client, mcp, db):
        self.client, self.mcp, self.db = client, mcp, db
        self.admin = self.issue("teacher", scope="read,write")
        self.call("manage_workspace", token=self.admin, operation="create", workspaceId=WS, title="Exam review")
        self.admin = self.issue("teacher", workspaceId=WS, scope="admin,read,write")
        self.share("editor")
        self.token = self.issue("student", workspaceId=WS, scope="read,write", aclCacheTtl=300)
        self.human("strokes", "hand", {"targetId": BOARD, "layerId": "paper", "brush": {"kind": "gel", "size": 2},
                                        "points": [{"x": -50, "y": -10}, {"x": 180, "y": 120}]})

    def issue(self, user, **request):
        response = self.client.post("/api/mcp/tokens", json=request, headers={"Authorization": f"Bearer {user}-login"})
        assert response.status_code == 200, response.text
        return response.json()["token"]

    def share(self, role):
        self.call("manage_share", token=self.admin, operation="grant", workspaceId=WS, principalId="student", role=role)

    def human(self, collection, entity_id, value, doc=WS):
        op = make_operation(doc, collection, entity_id, millis() + 10, {"id": entity_id, **value})
        response = self.client.post("/api/sync/ops", headers=HUMAN, json={"operations": [op]})
        assert response.status_code == 200, response.text
        return response.json()["cursors"][0]

    def call(self, name, /, *, token=None, error=None, **args):
        response = self.mcp.post("/mcp", headers={
            "Authorization": "Bearer " + (token or self.token), "Accept": "application/json, text/event-stream",
        }, json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}})
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        if error:
            assert result["isError"] and result["structuredContent"]["status"] == error, result
        else:
            assert not result.get("isError"), result
        return result["structuredContent"]

    def canvas(self, name, **args):
        return self.call(name, canvasTargetId=BOARD, **args)

    def add_pdf(self):
        pdf = BytesIO()
        with Image.new("RGB", (240, 320), "white") as page:
            page.save(pdf, "PDF")
        digest = sha256(pdf.getvalue()).hexdigest()
        self.db.put_blob("teacher", digest, pdf.getvalue())
        self.call("manage_document", token=self.admin, workspaceId=WS, operation="create", documentId="exam",
                  kind="pdf", title="Wrong problems", sourceSha256=digest)


@pytest.fixture
def study(tmp_path, monkeypatch):
    path = tmp_path / "study.db"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("INKOS_MCP_TOKEN", raising=False)
    db = Database(f"sqlite:///{path}")
    accounts = {"teacher-login": "teacher", "student-login": "student"}
    app = create_app(db, require_auth=True, resolve_bearer=accounts.get, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client, TestClient(create_http_app(share_room_hub=app.state.room_hub)) as mcp:
        yield Study(client, mcp, db)


def intersection(a, b):
    return max(0, min(a["x2"], b["x2"]) - max(a["x1"], b["x1"])) * max(
        0, min(a["y2"], b["y2"]) - max(a["y1"], b["y1"]))


def note(key, box, content):
    return {"operation": "create", "collection": "notes", "entityId": key,
            "value": {"bbox": box, "content": content}}


def endpoint(key, box):
    return {"targetId": BOARD, "kind": "note", "elementIds": [key], "bbox": box}


def test_wrong_problem_import_grading_latex_link_and_ws(study):
    study.add_pdf()
    human = study.canvas("query_elements", layerId="paper")["elements"]
    share = study.client.post("/api/shares", json={"workspaceId": WS}, headers=HUMAN).json()
    url = "/api/share/" + share["token"]
    since = study.client.get(url + "/bootstrap").json()["cursor"]
    with study.client.websocket_connect(f"{url}/ws?cursor={since}") as socket:
        assert socket.receive_json()["type"] == "welcome"
        assert socket.receive_json()["type"] == "presence"
        frame_id = study.canvas("import_content", operation="pdf", sourceDocId="exam", pages=[1])["elementIds"][0]
        ref = study.canvas("import_content", operation="docRef", sourceDocId="exam")["elementIds"][0]
        occupied = study.canvas("query_spatial", operation="occupied_rects")
        boxes = {entry["elementId"]: entry["bbox"] for entry in occupied["rects"]}
        assert set(boxes) == {"hand", frame_id, ref}
        card = study.canvas("anchor_to", targetRef=frame_id, placement="right",
                            size={"width": 210, "height": 95})["resolvedBbox"]
        x, y = boxes[frame_id]["x"] + 10, boxes[frame_id]["y"] + 12
        red = {"operation": "create", "collection": "strokes", "entityId": "grade", "value": {
            "shape": {"kind": "rect", "strokeColor": "#ff0000", "fillMode": "stroke", "strokeWidth": 2,
                      "x1": x, "y1": y, "x2": x + 120, "y2": y + 40},
            "brush": {"kind": "gel", "color": "#ff0000", "size": 2, "opacity": 1},
            "points": [{"x": x + dx, "y": y + dy} for dx, dy in [(0, 0), (120, 0), (120, 40), (0, 40), (0, 0)]],
        }}
        group = study.canvas("batch_edit", baseVersion=occupied["cursor"],
                             ops=[red, note("explain", card, r"Sign error: $(-x)^2=x^2$")])
        link = study.call("manage_links", workspaceId=WS, operation="create",
                          source={"targetId": PDF, "kind": "pdf-region", "bbox": [10, 12, 130, 52]},
                          target=endpoint("explain", card))
        socket.send_json({"type": "ping"})
        seen = []
        while (message := socket.receive_json())["type"] != "pong":
            if message["type"] == "op":
                seen.append(message["op"])
        assert {op["entityId"] for op in seen if op.get("batchId") == group["batchId"]} == {"grade", "explain"}
        assert any(op["entityId"] == link["linkId"] for op in seen)
    for target in (BOARD, PDF):
        links = study.call("manage_links", workspaceId=WS, operation="list", canvasTargetId=target)["links"]
        assert links == [link["link"]]
    bootstrap = study.client.get(url + "/bootstrap").json()
    assert {item["id"] for item in bootstrap["notes"]} == {"explain"}
    assert bootstrap["pageFrames"][0]["id"] == frame_id
    assert study.canvas("query_elements", layerId="paper")["elements"] == human
    ai = study.canvas("query_elements", layerId="ai-student")["elements"]
    assert len(ai) == 4 and all(intersection(row["bbox"], human[0]["bbox"]) == 0 for row in ai)
    assert all(row["authorUserId"] == "student" for row in ai)
    assert next(row for row in ai if row["elementId"] == "grade")["value"]["shape"]["strokeColor"] == "#ff0000"
    assert "$(-x)^2" in study.canvas("extract_content", operation="text")["text"]


def test_mask_tape_review_survives_reload(study):
    study.add_pdf()
    study.human("notes", "formula", {"targetId": PDF, "layerId": "human", "x": 10, "y": 30, "width": 120,
                                     "height": 100, "content": "$x^2$ and $y^3$"}, doc="exam")
    assert "$y^3$" in study.call("extract_content", canvasTargetId=PDF, operation="text")["text"]
    boxes = [[10, 30, 55, 55], [72, 30, 117, 55], [10, 101, 80, 121]]
    created = study.call("manage_annotations", canvasTargetId=PDF, operation="mask_tape",
                         items=[{"bbox": b} for b in boxes])
    assert len(created["elementIds"]) == 3
    with TestClient(create_http_app()) as reloaded:
        study.mcp = reloaded
        marks = study.call("query_elements", canvasTargetId=PDF, kinds=["mask_tape"])
        assert marks["coordinateSystem"] == "page-local"
        saved = {item["elementId"]: item["value"] for item in marks["elements"]}
        for key, expected in zip(created["elementIds"], boxes, strict=True):
            shape = saved[key]["shape"]
            assert [shape[k] for k in ("x1", "y1", "x2", "y2")] == expected
            assert shape["maskReveal"] and not shape["revealed"] and saved[key]["layerId"] == "ai-student"


def test_planned_mind_map_has_zero_overlap_and_persistent_edges(study):
    reserved = []
    for _ in range(12):
        plan = study.canvas("query_spatial", operation="find_free_rect", near={"elementId": "hand"},
                            size={"width": 120, "height": 80}, reserveRects=reserved)
        reserved.append(plan["recommendedBbox"])
    ops = [note(f"card-{i}", box, f"Topic {i}") for i, box in enumerate(reserved)]
    group = study.canvas("batch_edit", baseVersion=plan["cursor"], ops=ops)
    rows = study.db.batch_operations("student", group["batchId"])
    assert len(rows) == len(ops)
    for row in rows:
        op = json.loads(row["payload"])
        assert (op["authorUserId"], op["via"], op["baseVersion"]) == ("student", "mcp", plan["cursor"])
    for i, box in enumerate(reserved[1:], 1):
        study.call("manage_links", operation="create", workspaceId=WS,
                   source=endpoint("card-0", reserved[0]), target=endpoint(f"card-{i}", box))
    cards = study.canvas("query_spatial", operation="occupied_rects", includeKinds=["note"])["rects"]
    assert len(cards) == len(ops)
    assert all(intersection(a["bbox"], b["bbox"]) == 0 for a, b in combinations(cards, 2))
    assert len(study.call("manage_links", operation="list", workspaceId=WS)["links"]) == len(cards) - 1
    page = study.canvas("query_elements", kinds=["notes"], limit=5)
    following = study.canvas("query_elements", kinds=["notes"], cursor=page["nextCursor"])
    assert len(page["elements"]) == 5 and len(following["elements"]) == 7


def test_crud_live_acl_atomic_conflict_and_selective_undo(study):
    study.call("manage_workspace", operation="update", workspaceId=WS, title="Revision")
    assert study.call("workspace_overview", workspaceId=WS)["title"] == "Revision"
    folder = study.call("manage_folder", operation="create", name="Exercises")["folderId"]
    study.call("manage_folder", operation="update", folderId=folder, name="Review")
    study.call("manage_document", operation="create", workspaceId=WS, documentId="extra", title="Extra", folderId=folder)
    study.call("manage_document", operation="delete", workspaceId=WS, documentId="extra")
    study.call("manage_folder", operation="delete", folderId=folder)
    assert study.call("query_permissions", workspaceId=WS)["role"] == "editor"
    study.canvas("manage_layers", operation="create", layer={"name": "Assistant"})
    study.canvas("manage_layers", operation="update", layer={"visible": False, "locked": True})
    study.canvas("import_content", operation="text", text="denied", error=403)
    study.canvas("manage_layers", operation="update", layer={"visible": True, "locked": False})
    snapshot = study.call("manage_snapshots", operation="create", workspaceId=WS, label="Baseline")
    assert study.call("manage_snapshots", operation="list", workspaceId=WS)["snapshots"][0]["id"] == snapshot["snapshotId"]
    study.canvas("mutate_elements", operation="delete", entities=[{"collection": "strokes", "entityId": "hand"}], error=403)
    study.canvas("import_content", operation="text", text="before")
    original = study.canvas("query_elements", kinds=["note"])["elements"][0]["elementId"]
    group = study.canvas("batch_edit", baseVersion=study.canvas("query_elements")["baseVersion"], ops=[
        {"operation": "update", "collection": "notes", "entityId": original, "value": {"content": "after"}},
        note("changed", [700, 10, 800, 70], "AI"), note("undo", [900, 10, 1000, 70], "remove"),
    ])
    latest = study.human("notes", "changed", {"targetId": BOARD, "layerId": "ai-student", "content": "human",
                                               "x": 700, "y": 10, "width": 100, "height": 60})
    conflict = study.canvas("batch_edit", baseVersion=group["cursor"], error=409, ops=[
        note("rollback", [0, 0, 100, 100], "partial"),
        {"operation": "update", "collection": "notes", "entityId": "changed", "value": {"content": "stale"}},
    ])
    assert conflict["error"] == "ConflictError" and conflict["conflictingAuthor"] == "teacher"
    assert conflict["currentCursor"] == latest and conflict["entityId"] == "changed"
    undo = study.call("revert_batch", batchId=group["batchId"], skipModified=True)
    assert set(undo["reverted"]) == {original, "undo"}
    assert undo["skipped"] == [{"entityId": "changed", "reason": "modified_after_batch"}]
    notes = study.canvas("query_elements", kinds=["note"])["elements"]
    assert {n["elementId"]: n["value"]["content"] for n in notes} == {
        original: frame_untrusted_text("before"),
        "changed": frame_untrusted_text("human"),
    }
    study.share("viewer")
    assert study.call("query_permissions", workspaceId=WS)["scopes"] == ["read"]
    denied = study.canvas("import_content", operation="text", text="refused", error=403)
    assert denied["error"] == "PermissionDeniedError"
    study.call("revert_batch", batchId=group["batchId"], error=403)
    assert "refused" not in study.canvas("extract_content", operation="text")["text"]


def test_mutation_contract_and_transaction_rollback(study):
    with pytest.raises(RpcError, match="Invalid tool arguments"):
        dispatch("tools/call", {"name": "batch_edit", "arguments": {
            "canvasTargetId": BOARD, "ops": [note("n", [0, 0, 1, 1], "x")]}})
    initial = study.canvas("query_elements")["baseVersion"]
    study.canvas("batch_edit", baseVersion=initial, error=403, ops=[
        note("would-commit", [200, 10, 230, 80], "partial"),
        {"operation": "delete", "collection": "strokes", "entityId": "hand"},
    ])
    assert study.canvas("query_elements")["baseVersion"] == initial
    assert study.canvas("manage_layers", operation="list")["layers"] == []
    entity = {"collection": "notes", "entityId": "new"}
    study.canvas("mutate_elements", operation="create", entities=[
        {**entity, "value": {"content": "start", "bbox": [300, 100, 380, 160]}}])
    for action, fields in [
        ("update", {"value": {"content": "revised"}}),
        ("move", {"newBbox": [400, 200, 480, 260]}),
        ("resize", {"newBbox": {"x": 400, "y": 200, "width": 150, "height": 50}}),
        ("reorder_z", {"z": 37}),
    ]:
        study.canvas("mutate_elements", operation=action, entities=[{**entity, **fields}])
    item, = study.canvas("query_elements", bbox=[500, 190, 550, 225], layerId="ai-student")["elements"]
    assert item["value"]["content"] == frame_untrusted_text("revised")
    assert item["value"]["z"] == 37
    assert item["bbox"]["width"] == 150 and item["bbox"]["y"] == 200
    study.canvas("mutate_elements", operation="delete", entities=[entity])
    assert not study.canvas("query_spatial", operation="occupied_rects", includeKinds=["note"])["rects"]


def test_transcription_annotations_and_video_links(study):
    result = study.canvas("anchor_to", targetRef={"clusterId": "ocr:hand"}, placement="right",
                          size={"width": 60, "height": 20})
    assert result["resolvedBbox"]["x"] == 196
    marks = study.canvas("manage_annotations", operation="transcription",
                         items=[{"clusterId": "ocr:hand", "text": "recognized"}])
    key, = marks["elementIds"]
    study.canvas("manage_annotations", operation="update", items=[{"entityId": key, "text": "corrected"}])
    assert study.canvas("extract_content", operation="text")["text"] == frame_untrusted_text("corrected")
    original, = study.canvas("query_elements", layerId="paper")["elements"]
    assert "transcription" not in original["value"]
    video = {"kind": "video-timestamp", "targetId": "doc:study", "resourceId": "lecture", "timestampSec": 12.5}
    link = study.call("manage_links", workspaceId=WS, operation="create", source=video,
                      target=endpoint(key, original["bbox"]))
    overview = study.call("workspace_overview", workspaceId=WS)
    assert overview["spatialLinks"][0]["from"]["timestampSec"] == 12.5
    study.call("manage_links", workspaceId=WS, operation="delete", linkId=link["linkId"])
    assert not study.call("manage_links", workspaceId=WS, operation="list")["links"]
    study.canvas("manage_annotations", operation="delete", items=[{"entityId": key}])
    assert not study.canvas("manage_annotations", operation="list")["annotations"]


def test_standalone_worker_catches_up_an_open_room(study):
    share = study.client.post("/api/shares", json={"workspaceId": WS}, headers=HUMAN).json()
    with study.client.websocket_connect("/api/share/" + share["token"] + "/ws") as socket:
        assert socket.receive_json()["type"] == "welcome"
        assert socket.receive_json()["type"] == "presence"
        with TestClient(create_http_app()) as standalone:
            study.mcp = standalone
            group = study.canvas("import_content", operation="text", text="other process")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            socket.send_json({"type": "ping"})
            message = socket.receive_json()
            if message["type"] == "op" and message["op"]["entityId"] == group["elementIds"][0]:
                assert message["op"]["batchId"] == group["batchId"]
                return
            time.sleep(.05)
        pytest.fail("Standalone MCP commit did not reach the room")
