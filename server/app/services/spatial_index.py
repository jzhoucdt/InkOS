"""Cursor-scoped, bulk-loaded R-trees over ACL-filtered canvas snapshots."""

from collections import OrderedDict
from heapq import heappop, heappush
from itertools import islice
import json
from math import ceil, cos, hypot, isfinite, sin, sqrt
from sys import getsizeof
from tempfile import TemporaryFile
from threading import Lock
from time import monotonic
from typing import NamedTuple
from weakref import finalize


_KINDS = {
    "strokes": "stroke", "notes": "note", "textNotes": "note", "clips": "clip",
    "images": "image", "pageFrames": "pageFrame", "docRefs": "docRef",
    "annotations": "annotation", "vectors": "vector", "shapes": "shape",
}
_FANOUT = 16
_CACHE_LIMIT = 2 * 1024 * 1024
# Reserve half the budget for STR sorting, internal nodes and search candidates.
_LEAF_LIMIT = _CACHE_LIMIT // 2


class _Box(NamedTuple):
    left: float
    top: float
    right: float
    bottom: float

    def wire(self):
        return {"x": self.left, "y": self.top, "width": self.right - self.left, "height": self.bottom - self.top,
                "x1": self.left, "y1": self.top, "x2": self.right, "y2": self.bottom}

    def intersects(self, other):
        return (self.left < other.right and other.left < self.right
                and self.top < other.bottom and other.top < self.bottom)

    def expand(self, gap):
        return _Box(self.left - gap, self.top - gap, self.right + gap, self.bottom + gap)


def _number(value):
    if type(value) not in (int, float):
        raise ValueError("Expected a finite coordinate")
    try:
        number = float(value)
    except OverflowError as exc:
        raise ValueError("Coordinate out of range") from exc
    if not isfinite(number):
        raise ValueError("Expected a finite coordinate")
    return number


def _box(value):
    if isinstance(value, (list, tuple)) and len(value) == 4:
        bounds = _Box(*map(_number, value))
    elif isinstance(value, dict) and "x" in value and "y" in value:
        x, y = _number(value["x"]), _number(value["y"])
        width, height = _number(value.get("width", value.get("w"))), _number(value.get("height", value.get("h")))
        bounds = _Box(x, y, _number(x + width), _number(y + height))
    elif isinstance(value, dict):
        names = ("minX", "minY", "maxX", "maxY") if "minX" in value else ("x1", "y1", "x2", "y2")
        bounds = _Box(*(_number(value.get(name)) for name in names))
    else:
        raise ValueError("Expected a bounding box")
    if bounds.left > bounds.right or bounds.top > bounds.bottom:
        raise ValueError("Bounding box limits are inverted")
    if not isfinite(bounds.right - bounds.left) or not isfinite(bounds.bottom - bounds.top):
        raise ValueError("Bounding box out of range")
    return bounds


def normalize_bbox(bbox):
    """Accept InkOS BBox, XYWH, page-frame XYWH, or four corner coordinates."""
    return _box(bbox).wire()


def _union(boxes):
    left, top, right, bottom = boxes[0]
    for x1, y1, x2, y2 in boxes[1:]:
        left, top = min(left, x1), min(top, y1)
        right, bottom = max(right, x2), max(bottom, y2)
    return _Box(left, top, right, bottom)


def _rotate(bounds, angle):
    if not angle:
        return bounds
    c, s = abs(cos(_number(angle))), abs(sin(angle))
    x, y = (bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2
    w, h = bounds.right - x, bounds.bottom - y
    dx, dy = w * c + h * s, w * s + h * c
    return _Box(x - dx, y - dy, x + dx, y + dy)


def _element_box(value):
    if "x" in value and ("width" in value or "w" in value) and not value.get("points"):
        return _rotate(_box(value), value.get("rotation"))
    # Stroke points can extend beyond a stale client bbox. Keep both extents.
    boxes = []
    if value.get("bbox") is not None:
        try:
            boxes.append(_box(value["bbox"]))
        except ValueError:
            pass
    shape = value.get("shape") or value
    if "x1" in shape and "x2" in shape:
        x1, y1, x2, y2 = (_number(shape[k]) for k in ("x1", "y1", "x2", "y2"))
        bounds = _Box(min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))
        boxes.append(_rotate(bounds, shape.get("rotation")))
    points = value.get("points") or value.get("vertices") or (value.get("snappedShape") or {}).get("points")
    if points:
        left = top = float("inf")
        right = bottom = float("-inf")
        for point in points:
            x, y = (point["x"], point["y"]) if isinstance(point, dict) else point[:2]
            x, y = _number(x), _number(y)
            left, top, right, bottom = min(left, x), min(top, y), max(right, x), max(bottom, y)
        boxes.append(_Box(left, top, right, bottom))
    if not boxes:
        return None
    bounds = _union(boxes)
    if bounds.left == bounds.right or bounds.top == bounds.bottom:
        # A single pen sample or a horizontal line still occupies space.
        size = shape.get("strokeWidth") or (value.get("brush") or {}).get("size") or 1
        bounds = bounds.expand(max(0.5, _number(size) / 2))
    return bounds


def element_bbox(value):
    """Ignore malformed legacy geometry without hiding other valid canvas items."""
    try:
        bounds = _element_box(value)
        return bounds.wire() if bounds else None
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
        return None


def element_kind(collection, value):
    kind = value.get("annotationType") or value.get("kind")
    if isinstance(kind, str) and kind:
        return kind
    shape = value.get("shape")
    if isinstance(shape, dict):
        return "mask_tape" if shape.get("maskReveal") else "shape"
    return _KINDS.get(collection, collection)


class _Entry(NamedTuple):
    box: _Box
    element_id: str
    collection: str
    kind: str
    layer: str | None
    author: str | None
    cluster: str | None


class _Node(NamedTuple):
    box: _Box
    children: tuple


def _tree(entries):
    """Sort-tile-recursive packing bounds sibling overlap on both axes."""
    level = entries
    while len(level) > 1:
        stripe = _FANOUT * ceil(sqrt(len(level) / _FANOUT))
        by_x = sorted(level, key=lambda item: item.box.left + item.box.right)
        level = []
        for start in range(0, len(by_x), stripe):
            by_y = sorted(by_x[start:start + stripe], key=lambda item: item.box.top + item.box.bottom)
            for offset in range(0, len(by_y), _FANOUT):
                group = tuple(by_y[offset:offset + _FANOUT])
                level.append(_Node(_union([item.box for item in group]), group))
    return level[0] if level else None


def _search(node, area=None):
    if node is None or (area is not None and not node.box.intersects(area)):
        return
    if isinstance(node, _Entry):
        yield node
    else:
        for child in node.children:
            yield from _search(child, area)


def _weight(value):
    # Overcount shared strings and floats deliberately. Never retain payloads, blobs or points.
    return getsizeof(value) + (sum(map(_weight, value)) if isinstance(value, tuple) else 0)


class SpatialIndex:
    """Shared cache. Callers supply only authorized LWW winners from their read snapshot."""

    def __init__(self):
        self._cache = OrderedDict()
        self._lock = Lock()

    def for_canvas(self, namespace, canvas_target_id, cursor, operations) -> "CanvasIndex":
        key = namespace, canvas_target_id
        with self._lock:
            cached = self._cache.get(key)
            if cached and cached.cursor == cursor and monotonic() - cached.created < 60:
                self._cache.move_to_end(key)
                return cached
            if cached:
                del self._cache[key]
                del cached
        canvas = CanvasIndex(canvas_target_id, cursor, operations)
        # A replay callback is valid only in the caller's authorized transaction.
        if canvas.overflow is None and _weight((canvas.root, key, cursor)) + 1024 < _CACHE_LIMIT:
            with self._lock:
                self._cache[key] = canvas
                self._cache.move_to_end(key)
                while len(self._cache) > 32:
                    self._cache.popitem(last=False)
        return canvas

    def invalidate(self, ops):
        documents, targets = set(), set()
        for op in ops:
            documents.add(op.get("documentId"))
            value = op.get("value")
            if isinstance(value, dict):
                target = value.get("targetId") or value.get("canvasTargetId")
                if isinstance(target, str):
                    targets.add(target)
        with self._lock:
            for key, canvas in list(self._cache.items()):
                if canvas.document in documents or canvas.target in targets:
                    del self._cache[key]


class CanvasIndex:
    """A read-only spatial snapshot for one authorized target at one cursor."""

    def __init__(self, target, cursor, operations):
        self.target = target
        self.cursor = cursor
        self.created = monotonic()
        self.page = target.startswith(("pdf-page:", "docx-page:", "pdf-scratch-page:"))
        self.coordinate_system = "page-local" if self.page else "board"
        prefix, _, suffix = target.partition(":")
        if self.page:
            self.document = suffix.rpartition(":")[0]
        elif prefix == "workspace-canvas":
            self.document = suffix.partition(":")[0]
        else:
            self.document = suffix or target
        self.overflow = None
        self._replay = None
        self._spill = None
        entries, size = [], 0
        source = operations() if callable(operations) else operations
        for entry in self._entries(source):
            if self.overflow is None:
                size += _weight(entry)
                if size <= _LEAF_LIMIT:
                    entries.append(entry)
                    continue
                self.overflow = entry.box
                self._prefix_count = len(entries)
                if callable(operations):
                    self._replay = operations
                else:
                    # A one-shot iterator cannot be replayed. Spool only compact
                    # overflow geometry, never document values, images or ink.
                    self._spill = TemporaryFile()
                    finalize(self, self._spill.close)
            self.overflow = _union((self.overflow, entry.box))
            if self._spill is not None:
                self._spill.write(json.dumps(entry).encode("ascii") + b"\n")
        self.root = _tree(entries)
        self.extent = self.root.box if self.root else self.overflow
        if self.root and self.overflow:
            self.extent = _union((self.root.box, self.overflow))

    def _entries(self, operations):
        for op in operations:
            value = op.get("value")
            if op.get("action") == "delete" or not isinstance(value, dict) or value.get("deleted"):
                continue
            current_target = value.get("targetId") or value.get("canvasTargetId") or op.get("canvasTargetId")
            if current_target != self.target or op["collection"] not in _KINDS:
                continue
            bbox = element_bbox(value)
            if bbox is None:
                continue
            cluster = value.get("clusterId") or value.get("cluster_id")
            if not cluster and isinstance(value.get("transcription"), dict):
                cluster = value["transcription"].get("clusterId")
            author = op.get("authorUserId") or value.get("authorUserId")
            layer = value.get("layerId")
            yield _Entry(
                _box(bbox), op["entityId"], op["collection"], element_kind(op["collection"], value),
                layer if isinstance(layer, str) else None, author if isinstance(author, str) else None,
                cluster if isinstance(cluster, str) else None,
            )

    def _overflow_entries(self):
        if self._replay is not None:
            # Canvas.operations orders winners by cursor in a stable read snapshot.
            yield from islice(self._entries(self._replay()), self._prefix_count, None)
            return
        offset = 0
        while True:
            # Each search has its own offset, including nested cascade planning.
            self._spill.seek(offset)
            line = self._spill.readline()
            if not line:
                return
            offset += len(line)
            bounds, *fields = json.loads(line)
            yield _Entry(_Box(*bounds), *fields)

    def _search(self, area=None):
        yield from _search(self.root, area)
        if self.overflow is not None and (area is None or self.overflow.intersects(area)):
            for entry in self._overflow_entries():
                if area is None or entry.box.intersects(area):
                    yield entry

    def _check_target(self, target):
        if self.target != target:
            raise ValueError("Index belongs to a different canvas target")

    def occupied_rects(self, canvas_target_id, bbox=None, include_kinds=None, include_layers=None):
        self._check_target(canvas_target_id)
        rects = []
        for entry in self._search(_box(bbox) if bbox is not None else None):
            if include_kinds and not any(kind in include_kinds for kind in (
                entry.kind, entry.collection, _KINDS[entry.collection],
            )):
                continue
            if include_layers and entry.layer not in include_layers:
                continue
            rects.append({"elementId": entry.element_id, "kind": entry.kind, "collection": entry.collection,
                          "bbox": entry.box.wire(), "layerId": entry.layer, "authorUserId": entry.author,
                          "coordinateSystem": self.coordinate_system})
        return {"rects": rects, "coordinateSystem": self.coordinate_system, "cursor": self.cursor}

    def _reference(self, ref):
        if isinstance(ref, (list, tuple)):
            return _box(ref)
        if isinstance(ref, dict):
            if "elementId" not in ref and "clusterId" not in ref:
                if set(ref) == {"x", "y"}:
                    return _box({**ref, "width": 0, "height": 0})
                return _box(ref)
            ref = ref.get("elementId") or ref.get("clusterId")
        if not isinstance(ref, str):
            raise ValueError("Expected elementId, clusterId or pdfRegion")
        if ref.startswith("pdfRegion:"):
            _, page, raw = ref.split(":", 2)
            if int(page) < 0:
                raise ValueError("Unknown page index")
            return _box(list(map(float, raw.split(","))))
        bounds = None
        for entry in self._search():
            if entry.element_id == ref:
                return entry.box
            if entry.cluster == ref:
                bounds = _union((bounds, entry.box)) if bounds else entry.box
        if not bounds:
            raise ValueError("Unknown element or cluster on this target")
        return bounds

    def find_free_rect(self, canvas_target_id, width, height, near=None, strategy="closest", margin=16,
                       exclude_layers=None, reserve_rects=None):
        self._check_target(canvas_target_id)
        width, height, margin = _number(width), _number(height), _number(margin)
        if width <= 0 or height <= 0 or margin < 0:
            raise ValueError("Size must be positive and margin nonnegative")
        if strategy not in ("closest", "right", "bottom", "margin"):
            raise ValueError("Unknown placement strategy")
        reserved = [_box(rect) for rect in reserve_rects or ()]
        extent = self.extent or _Box(0, 0, 0, 0)
        origin = self._reference(near) if near is not None else _Box(0, 0, 0, 0)
        x0, y0 = origin.left, origin.top
        if strategy in ("right", "margin"):
            x0 = (origin if near is not None and strategy == "right" else extent).right + margin
        elif strategy == "bottom":
            y0 = (origin if near is not None else extent).bottom + margin

        # Best-first search visits the edges of actual blockers. The four outer
        # candidates bound the search even with a dense or adversarial layout.
        queue, seen, free = [], set(), []

        def offer(x, y):
            if (x, y) not in seen:
                seen.add((x, y))
                heappush(queue, (hypot(x - x0, y - y0), len(seen), x, y))

        def around(box, x, y):
            offer(box.right + margin, y)
            offer(x, box.bottom + margin)
            offer(box.left - width - margin, y)
            offer(x, box.top - height - margin)

        offer(x0, y0)
        outer = _union([extent, *reserved])
        around(outer, x0, y0)
        for _ in range(256):
            if not queue or len(free) == 3:
                break
            _, _, x, y = heappop(queue)
            candidate = _Box(x, y, x + width, y + height)
            area = candidate.expand(margin)
            obstacle = next((entry.box for entry in self._search(area)
                             if not exclude_layers or entry.layer not in exclude_layers), None)
            if obstacle is None:
                obstacle = next((box for box in reserved if area.intersects(box)), None)
            if obstacle is None:
                free.append(candidate)
                continue
            around(obstacle, x, y)

        confidence = "high" if free else "low"
        if not free:
            x = outer.right + margin + 1
            free.append(_Box(x, y0, x + width, y0 + height))
        return {"recommendedBbox": free[0].wire(), "confidence": confidence,
                "alternatives": [box.wire() for box in free[1:]]}

    def anchor_to(self, canvas_target_id, target_ref, placement, width, height, gap=16, cascade=False, layer_id=None):
        self._check_target(canvas_target_id)
        width, height, gap = _number(width), _number(height), _number(gap)
        if width <= 0 or height <= 0 or gap < 0:
            raise ValueError("Size must be positive and gap nonnegative")
        ref = self._reference(target_ref)
        extent = self.extent or ref
        positions = {
            "right": (ref.right + gap, ref.top), "left": (ref.left - width - gap, ref.top),
            "below": (ref.left, ref.bottom + gap), "above": (ref.left, ref.top - height - gap),
            "margin-right": (max(extent.right, ref.right) + gap, ref.top),
            "margin-left": (min(extent.left, ref.left) - width - gap, ref.top),
        }
        if placement not in positions:
            raise ValueError("Unknown anchor placement")
        x, y = positions[placement]
        desired = _Box(x, y, x + width, y + height)
        displaced = []
        if cascade:
            # Finish reading blockers before starting a second query. A streamed
            # database cursor can monopolize its connection until exhausted.
            for entry in self._search(desired):
                if layer_id is not None and entry.layer != layer_id:
                    displaced.clear()
                    cascade = False
                    break
                displaced.append({"elementId": entry.element_id, "oldBbox": entry.box.wire()})
        if cascade:
            # Plan only. A caller can commit the displacements with the new element atomically.
            resolved = desired.wire()
            reserved = [resolved, ref]
            for item in displaced:
                box = _box(item["oldBbox"])
                move = self.find_free_rect(canvas_target_id, box.right - box.left, box.bottom - box.top,
                                           near=box, margin=gap, reserve_rects=reserved)["recommendedBbox"]
                reserved.append(move)
                item["newBbox"] = move
        else:
            resolved = self.find_free_rect(canvas_target_id, width, height, near=desired,
                                           margin=gap, reserve_rects=[ref])["recommendedBbox"]
        result = {"resolvedBbox": resolved, "displaced": displaced}
        if self.page and (resolved["x"] < 0 or resolved["y"] < 0 or
                          (isinstance(target_ref, str) and target_ref.startswith("pdfRegion:")
                           and target_ref.split(":")[1] != self.target.rsplit(":", 1)[-1])):
            result["warning"] = "cross_page_boundary"
        return result
