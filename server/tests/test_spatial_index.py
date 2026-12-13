from contextlib import closing
import tracemalloc

import pytest

from server.app.db import Database
from server.app.services.acl_service import NullAclService, UserIdentity
from server.app.services.spatial_index import SpatialIndex, _weight, element_bbox, normalize_bbox
from server.app.services.sync_service import SyncService


BOARD = "board:board"
PAGE = "pdf-page:book:2"


def operation(entity, collection="notes", *, target=BOARD, layer="ink", **value):
    return {"documentId": target.split(":")[1], "action": "put", "entityId": entity,
            "collection": collection, "authorUserId": "alice",
            "value": {"targetId": target, "layerId": layer, **value}}


def intersects(a, b):
    return (a["x1"] < b["x2"] and b["x1"] < a["x2"]
            and a["y1"] < b["y2"] and b["y1"] < a["y2"])


def test_geometry_and_scoped_cache():
    operations = [
        operation("ink", "strokes", points=[{"x": -10, "y": -10}, {"x": 0, "y": 2}]),
        operation("shape", "strokes", shape={"x1": 10, "y1": 10, "x2": 1, "y2": 1}),
        operation("path", "vectors", vertices=[[10, 0], [22, 8]]),
        operation("note", x=1, y=2, width=19, height=20, layer="ai-bob"),
        operation("card", "docRefs", x=4, y=6, width=8, height=7),
        operation("frame", "pageFrames", x=1, y=2, w=8, h=10),
        operation("image", "images", bbox={"minX": 1, "minY": 1, "maxX": 5, "maxY": 6}),
        operation("annotation", "annotations", target=PAGE, bbox=[1, 2, 3, 4]),
        operation("no-geometry"),
        {**operation("tombstone", bbox=[10, 20, 30, 40]), "action": "delete"},
    ]
    cache = SpatialIndex()
    board = cache.for_canvas("alice", BOARD, 1, operations)
    assert board.occupied_rects(BOARD)["coordinateSystem"] == "board"
    assert {r["kind"] for r in board.occupied_rects(BOARD)["rects"]} == {
        "stroke", "shape", "vector", "note", "docRef", "pageFrame", "image",
    }
    assert board.occupied_rects(BOARD, [-12, -12, -1, -1])["rects"] == [
        {"elementId": "ink", "collection": "strokes", "kind": "stroke", "layerId": "ink",
         "coordinateSystem": "board", "authorUserId": "alice", "bbox": normalize_bbox([-10, -10, 0, 2])},
    ]
    assert len(board.occupied_rects(BOARD, include_kinds=["stroke"])["rects"]) == 2
    assert board.occupied_rects(BOARD, include_layers=["ai-bob"])["rects"][0]["elementId"] == "note"
    page = cache.for_canvas("alice", PAGE, 1, operations)
    assert page.occupied_rects(PAGE)["coordinateSystem"] == "page-local"
    assert page.occupied_rects(PAGE)["rects"][0]["elementId"] == "annotation"
    assert cache.for_canvas("alice", BOARD, 1, []) is board
    assert cache.for_canvas("bob", BOARD, 1, []).occupied_rects(BOARD)["rects"] == []
    cache.invalidate([operations[0]])
    assert cache.for_canvas("alice", PAGE, 1, []) is page
    assert cache.for_canvas("alice", BOARD, 1, []) is not board
    assert cache.for_canvas("alice", PAGE, 2, []) is not page
    with pytest.raises(ValueError):
        board.occupied_rects(PAGE)


def test_medium_target_memory_and_search_against_linear_scan():
    ops = [operation(str(n), "strokes", points=[[n % 20 * 40, n // 20 * 40],
                                                 [n % 20 * 40 + 10, n // 20 * 40 + 20]])
           for n in range(500)]
    index = SpatialIndex().for_canvas("alice", BOARD, 1, ops)
    assert _weight(index.root) < 2 * 1024 * 1024
    all_rects = index.occupied_rects(BOARD)["rects"]
    assert len(all_rects) == 500
    for n in range(0, 1000, 31):
        box = normalize_bbox({"x": n - 100, "y": n / 2, "width": 200, "height": 72})
        assert index.occupied_rects(BOARD, box)["rects"] == [
            row for row in all_rects if intersects(row["bbox"], box)
        ]


@pytest.mark.parametrize("replay", [True, False])
def test_dense_target_bounds_peak_memory_and_checks_tail_entries(replay):
    def operations():
        for i in range(9000):
            yield operation(str(i), x=i + 100, y=100, width=8, height=8)
        yield operation("last", x=0, y=0, width=15, height=15)

    cache = SpatialIndex()
    tracing = tracemalloc.is_tracing()
    if not tracing:
        tracemalloc.start()
    try:
        index = cache.for_canvas("alice", BOARD, 1, operations if replay else operations())
        if not tracing:
            assert tracemalloc.get_traced_memory()[1] < 2 * 1024 * 1024
    finally:
        if not tracing:
            tracemalloc.stop()
    assert index.overflow is not None
    assert _weight(index.root) < 2 * 1024 * 1024
    assert [row["elementId"] for row in index.occupied_rects(BOARD, [0, 0, 16, 16])["rects"]] == ["last"]
    assert index.anchor_to(BOARD, "last", "margin-right", 10, 10)["resolvedBbox"]["x"] == 9107 + 16
    reserved = normalize_bbox([15, 0, 30, 15])
    layout = index.find_free_rect(BOARD, 15, 15, margin=0, reserve_rects=[reserved])
    for box in [layout["recommendedBbox"], *layout["alternatives"]]:
        assert not intersects(box, reserved)
        assert not intersects(box, normalize_bbox([0, 0, 15, 15]))
    assert cache.for_canvas("alice", BOARD, 1, []) is not index


def test_sync_invalidates_before_broadcast_and_on_deferred_publish(tmp_path):
    with closing(Database("sqlite:///:memory:", snapshot_dir=tmp_path)) as db:
        db.initialize()
        service = SyncService(db, NullAclService())
        cache = service.spatial_index
        op = {**operation("note", bbox=[1, 2, 3, 4]), "timestamp": 1, "opId": "create"}
        namespace = db.path, "alice"
        before = cache.for_canvas(namespace, BOARD, 0, [])
        cursors = service.apply_batch([op], UserIdentity("alice"), publish=False)
        assert cache.for_canvas(namespace, BOARD, 0, []) is not before
        pending = cache.for_canvas(namespace, BOARD, 1, [op])
        events = []

        class Hub:
            def broadcast_batch(self, owner, operations):
                events.append(cache.for_canvas(namespace, BOARD, 1, operations))

        service.share_room_hub = Hub()
        service.publish([op], cursors, owner="alice")
        assert len(events) == 1 and events[0] is not pending
        assert events[0].occupied_rects(BOARD)["rects"][0]["elementId"] == "note"


@pytest.mark.parametrize("strategy", ["closest", "right", "margin", "bottom"])
def test_planning_checks_every_reservation_and_every_alternative(strategy):
    human = operation("ink", "strokes", points=[[1, 2], [101, 63]])
    ai = operation("own", x=200, y=0, width=50, height=50, layer="ai")
    index = SpatialIndex().for_canvas("alice", BOARD, 1, [human, ai])
    assert index.find_free_rect(BOARD, 30, 30, {"elementId": "own"},
                                exclude_layers=["ai"])["recommendedBbox"]["x"] == 200
    reserved = [[-100, -100, 0, 0], {"x": 200, "y": 0, "width": 50, "height": 50}]
    for i in range(30):
        result = index.find_free_rect(BOARD, 80 + i % 4, 23 + i % 7, {"elementId": "ink"}, strategy,
                                      margin=i % 5, exclude_layers=["ai"], reserve_rects=reserved)
        for box in [result["recommendedBbox"], *result["alternatives"]]:
            assert not intersects(element_bbox(human["value"]), box)
            assert not any(intersects(normalize_bbox(other), box) for other in reserved)
        reserved.append(result["recommendedBbox"])


def test_anchor_cluster_pdf_and_non_overlapping_cascade():
    operations = [
        operation("first", target=PAGE, bbox=[0, 10, 20, 30], cluster_id="group"),
        operation("second", target=PAGE, bbox=[30, 10, 50, 30], clusterId="group"),
        operation("occupied", target=PAGE, bbox=[60, 10, 70, 30], layer="ai"),
        operation("occupied2", target=PAGE, bbox=[70, 10, 80, 30], layer="ai"),
    ]
    index = SpatialIndex().for_canvas("alice", PAGE, 1, operations)
    blocked = index.anchor_to(PAGE, "group", "right", 20, 20, gap=10)
    assert not blocked["displaced"]
    assert not any(intersects(blocked["resolvedBbox"], row["bbox"])
                   for row in index.occupied_rects(PAGE)["rects"])
    cascade = index.anchor_to(PAGE, "group", "right", 20, 20, gap=10, cascade=True, layer_id="ai")
    assert cascade["resolvedBbox"] == normalize_bbox([60, 10, 80, 30])
    assert {move["elementId"] for move in cascade["displaced"]} == {"occupied", "occupied2"}
    planned = [cascade["resolvedBbox"]]
    for move in cascade["displaced"]:
        assert not any(intersects(move["newBbox"], box) for box in planned)
        planned.append(move["newBbox"])
    protected = index.anchor_to(PAGE, "group", "right", 20, 20, gap=10, cascade=True, layer_id="ink")
    assert protected == blocked
    assert index.anchor_to(PAGE, "first", "above", 20, 20)["warning"] == "cross_page_boundary"
    pdf = index.anchor_to(PAGE, "pdfRegion:2:30,40,50,60", "below", 20, 20, gap=5)
    assert pdf["resolvedBbox"] == normalize_bbox([30, 65, 50, 85])
    with pytest.raises(ValueError):
        index.anchor_to(PAGE, "unknown", "above", 20, 20)
    with pytest.raises(ValueError):
        index.find_free_rect(PAGE, 0, 10)
    with pytest.raises(ValueError):
        index.find_free_rect(PAGE, 20, 10, reserve_rects=[[0, 0, 1, float("nan")]])
