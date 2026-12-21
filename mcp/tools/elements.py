"""Typed canvas mutations translated to ordinary InkOS sync operations."""

import json
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, model_validator

from server.app.services.acl_service import PermissionDeniedError
from server.app.services.spatial_index import element_bbox, element_kind, normalize_bbox
from server.app.services.sync_service import ConflictError
from ..ink_store import append_operations, make_operation, millis
from .common import (Box, Canvas, Id, UNTRUSTED_CONTENT_NOTICE, Version, ai_layer, batch_id,
                     box_value, check_document, frame_untrusted_fields, history, ink_box, session)


Collection = Literal["notes", "strokes", "images", "clips", "docRefs", "pageFrames"]
Action = Literal["create", "update", "move", "resize", "delete", "reorder_z"]


class Entity(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    collection: Collection
    entityId: Id


class ElementValue(BaseModel):
    """Common editable element fields with support for client-specific additions."""
    model_config = ConfigDict(extra="allow", allow_inf_nan=False)
    id: str | None = None
    targetId: str | None = None
    layerId: str | None = None
    bbox: Box | None = None
    x: float | None = None
    y: float | None = None
    width: float | None = None
    height: float | None = None
    w: float | None = None
    h: float | None = None
    z: float | None = None
    content: str | None = None
    text: str | None = None
    latex: str | None = None
    color: str | None = None
    points: list[dict] | None = None
    compactPoints: dict | None = None
    brush: dict | None = None
    shape: dict | None = None
    docId: str | None = None
    page: int | None = None
    titleSnapshot: str | None = None
    imageDataUrl: str | None = None
    imageSha256: str | None = None
    imageBlobHash: str | None = None
    imageMime: str | None = None
    imageBytes: int | None = None
    collapsed: bool | None = None
    annotationType: str | None = None
    clusterId: str | None = None


class Create(Entity):
    operation: Literal["create"]
    entityId: Id = Field(default_factory=lambda: uuid4().hex)
    value: ElementValue


class Update(Entity):
    operation: Literal["update"]
    value: ElementValue

    @model_validator(mode="after")
    def nonempty_value(self):
        if not self.value.model_fields_set and not self.value.__pydantic_extra__:
            raise ValueError("Update.value must not be empty")
        return self


class Transform(Entity):
    operation: Literal["move", "resize"]
    newBbox: Box


class Delete(Entity):
    operation: Literal["delete"]


class Reorder(Entity):
    operation: Literal["reorder_z"]
    z: float


Mutation = Annotated[Create | Update | Transform | Delete | Reorder, Field(discriminator="operation")]
_mutation = TypeAdapter(Mutation)


_RAW_GEOMETRY_FIELDS = frozenset({
    "points", "rawPoints", "pt", "pts", "pressure", "pressures", "tilt", "timestamps",
})


def _semantic_value(value):
    """Remove drawable point streams from values returned to semantic readers."""
    if isinstance(value, dict):
        return {key: _semantic_value(item) for key, item in value.items()
                if key not in _RAW_GEOMETRY_FIELDS}
    if isinstance(value, list):
        # A legacy client may encode points as [x, y] pairs under an arbitrary
        # key. Do not leak that coordinate form through a semantic response.
        if value and all(isinstance(item, (list, tuple)) and len(item) == 2
                         and all(isinstance(number, (int, float)) for number in item)
                         for item in value):
            return []
        return [_semantic_value(item) for item in value]
    return value


def query_elements(canvasTargetId: Id, bbox: Box | None = None, layerId: Id | None = None,
                   kinds: list[str] | None = None, cursor: str | None = None,
                   limit: Annotated[int, Field(ge=1, le=500)] = 100,
                   author_filter: str | None = None, layer_filter: str | None = None) -> dict:
    """Read live elements and baseVersion. Supply the returned nextCursor to continue this version."""
    with session() as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId)
        start = 0
        if cursor is not None:
            version, _, offset = cursor.partition(":")
            if not offset.isdecimal() or version != str(canvas.cursor):
                raise ValueError("Invalid or stale page cursor. Restart query_elements.")
            start = int(offset)
        matches = None
        if bbox is not None:
            matches = {(r["collection"], r["elementId"]) for r in
                       canvas.index().occupied_rects(canvasTargetId, box_value(bbox), kinds, [layerId] if layerId else None)["rects"]}
        elements = []
        following = None
        filters = set(kinds or [])
        offset = 0
        for op in canvas.operations():
            value, collection, entity_id = op["value"], op["collection"], op["entityId"]
            kind = element_kind(collection, value)
            if matches is not None and (collection, entity_id) not in matches:
                continue
            if layerId and value.get("layerId") != layerId:
                continue
            author = op.get("authorUserId") or value.get("authorUserId") or value.get("authorName") or ""
            if author_filter and author_filter.casefold() not in str(author).casefold():
                continue
            if layer_filter:
                layer = canvas.layers.get(value.get("layerId"), {})
                if layer_filter.casefold() not in str(value.get("layerId", "")).casefold() and layer_filter.casefold() not in str(layer.get("name", "")).casefold():
                    continue
            if filters and filters.isdisjoint((kind, collection, element_kind(collection, {}))):
                continue
            if offset < start:
                offset += 1
                continue
            if len(elements) == limit:
                following = f"{canvas.cursor}:{start + limit}"
                break
            safe_value = frame_untrusted_fields(_semantic_value(value))
            elements.append({"elementId": entity_id, "collection": collection, "kind": kind,
                             "bbox": element_bbox(value), "layerId": value.get("layerId"),
                             "authorUserId": op["authorUserId"], "value": safe_value})
        return {"elements": elements, "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE,
                "baseVersion": canvas.cursor, "nextCursor": following,
                "cursor": following, "coordinateSystem": canvas.coordinate_system}


def layer_operation(canvas, layers):
    stamp = max(millis(), canvas.head["timestamp"] + 1)
    document = {**canvas.document, "layers": layers, "updatedAt": stamp}
    return {**make_operation(canvas.doc_id, "documents", canvas.doc_id, stamp, document),
            "baseVersion": canvas.head["latest_cursor"], "batchId": batch_id()}


def _ensure_ai_layer(canvas, operations):
    store = canvas.store
    layer_id = ai_layer(store)
    if not any((op.get("value") or {}).get("layerId") == layer_id for op in operations):
        return
    layers = canvas.document.get("layers") or []
    if any(layer["id"] == layer_id for layer in layers):
        return
    layer = {"id": layer_id, "name": "AI", "isAiLayer": True, "visible": True, "locked": False, "opacity": 1}
    # Keep the reusable layer when undoing the first group of AI elements.
    append_operations(store, canvas.owner, [layer_operation(canvas, [*layers, layer])])


def _transform(value, change):
    old = element_bbox(value)
    if not old:
        raise ValueError("Cannot transform an element without geometry")
    box = normalize_bbox(box_value(change.newBbox))
    if change.operation == "move":
        box.update(width=old["width"], height=old["height"])
    if min(box["width"], box["height"]) <= 0:
        raise ValueError("Expected positive width and height")
    if change.collection != "strokes":
        w, h = ("w", "h") if change.collection == "pageFrames" else ("width", "height")
        value.update(x=value["x"] + box["x"] - old["x"], y=value["y"] + box["y"] - old["y"])
        if change.operation == "resize":
            value.update({w: box["width"], h: box["height"]})
        return
    if not old["width"] or not old["height"]:
        raise ValueError("Degenerate stroke bounds")

    def mapped(axis, coordinate):
        length = "width" if axis == "x" else "height"
        return box[axis] + (coordinate - old[axis]) * box[length] / old[length]

    def point(p):
        return {**p, "x": mapped("x", p["x"]), "y": mapped("y", p["y"])}

    value["points"] = [point(p) for p in value["points"]]
    if shape := value.get("shape"):
        for key in ("x1", "x2", "y1", "y2"):
            shape[key] = mapped(key[0], shape[key])
    if snapped := value.get("snappedShape"):
        snapped["points"] = [point(p) for p in snapped["points"]]
        if snapped.get("center"):
            snapped["center"] = point(snapped["center"])
    if value.get("rulerSnap"):
        value["rulerSnap"] = {key: point(p) for key, p in value["rulerSnap"].items()}
    value["bbox"] = ink_box(box)
    if value.get("transcription"):
        value["transcription"]["bbox"] = value["bbox"]


def _validate_geometry(canvas, collection, value):
    if collection in ("docRefs", "pageFrames"):
        source = value.get("docId")
        if not isinstance(source, str) or not source:
            raise ValueError("A document reference requires docId")
        check_document(canvas.store, source)
        if collection == "pageFrames" and (type(value.get("page")) is not int or value["page"] < 1):
            raise ValueError("pageFrames require a one-based page number")
    if collection == "strokes":
        if not isinstance(value.get("points"), list) or not value["points"]:
            raise ValueError("A stroke requires points")
        if not all(isinstance(point, dict) for point in value["points"]):
            raise ValueError("Stroke points must have x and y coordinates")
        value.setdefault("brush", {"id": "ink-gel", "kind": "gel", "name": "Gel", "size": 2,
                                   "color": "#222222", "opacity": 1, "smoothing": 0})
        value.setdefault("dirty", False)
        value.setdefault("cluster_id", None)
    if collection == "notes":
        value.setdefault("width", 320)
        value.setdefault("height", 120)
        value.setdefault("collapsed", False)
        if not isinstance(value.get("content"), str):
            raise ValueError("A note requires content")
    bounds = element_bbox(value)
    if not bounds or min(bounds["width"], bounds["height"]) <= 0:
        raise ValueError("Expected valid element geometry")
    if collection == "strokes":
        value["bbox"] = ink_box(bounds)


def commit_mutations(canvas, changes, base):
    store = canvas.store
    if base > canvas.cursor:
        raise ValueError("baseVersion is ahead of the server cursor")
    batch = batch_id()
    pending = {}
    for change in changes:
        key = change.collection, change.entityId
        if key in pending:
            prior = pending[key]
        else:
            row = history(store, canvas.workspace, canvas.doc_id, *key)
            prior = json.loads(row["payload"]) if row else {}
            if prior and (prior["documentId"] != canvas.doc_id or
                          (prior.get("value") or {}).get("targetId", canvas.target) != canvas.target):
                raise PermissionDeniedError("Entity belongs to a different target")
            if row and row["latest_cursor"] > base:
                raise ConflictError(change.entityId, base, row["latest_cursor"], row["latest_author"])
        value = prior.get("value")
        if change.operation == "create":
            if value is not None:
                raise ValueError("Entity already exists")
            value = {}
        elif not value:
            raise ValueError("Unknown element")
        stamp = max(millis(), prior.get("timestamp", 0) + 1)
        if isinstance(change, Delete):
            value = None
        elif isinstance(change, Transform):
            _transform(value, change)
        elif isinstance(change, Reorder):
            value["z"] = change.z
        else:
            patch = change.value.model_dump(exclude_unset=True)
            if "bbox" in patch and isinstance(patch["bbox"], dict):
                patch["bbox"] = {k: v for k, v in patch["bbox"].items() if v is not None}
            if patch.get("id", change.entityId) != change.entityId or patch.get("targetId", canvas.target) != canvas.target:
                raise ValueError("Mismatched element identity")
            if change.collection != "strokes" and "bbox" in patch:
                box = normalize_bbox(box_value(patch.pop("bbox")))
                patch.update(x=box["x"], y=box["y"], width=box["width"], height=box["height"])
            if change.collection == "pageFrames":
                for field in ("width", "height"):
                    if field in patch:
                        patch[field[0]] = patch.pop(field)
            if change.collection == "strokes" and "points" in patch:
                value.pop("bbox", None)
            value.update(patch)
        if value is not None:
            for field in ("authorUserId", "via", "baseVersion", "batchId"):
                value.pop(field, None)
            value.update(id=change.entityId, targetId=canvas.target, updatedAt=stamp)
            value.setdefault("createdAt", stamp)
            value.setdefault("layerId", ai_layer(store))
            _validate_geometry(canvas, change.collection, value)
        pending[key] = {**make_operation(canvas.doc_id, *key, stamp, value), "batchId": batch, "baseVersion": base}
    operations = list(pending.values())
    _ensure_ai_layer(canvas, operations)
    cursors = append_operations(store, canvas.owner, operations)
    return {"batchId": batch, "cursor": cursors[-1], "cursors": cursors,
            "elementIds": [op["entityId"] for op in operations]}


class EntityMutationItem(BaseModel):
    """One item in a multi-entity mutation request."""
    model_config = ConfigDict(extra="allow", allow_inf_nan=False)
    collection: Collection
    entityId: Id | None = None
    value: ElementValue | None = None
    newBbox: Box | None = None
    z: float | None = None


def mutate_elements(canvasTargetId: Id, operation: Action,
                    entities: Annotated[list[EntityMutationItem], Field(min_length=1, max_length=50)],
                    baseVersion: Version | None = None) -> dict:
    """Change up to 50 {collection,entityId} items. Add value for create/update, newBbox for move/resize or z for reorder_z."""
    changes = [_mutation.validate_python({**(item.model_dump(exclude_unset=True)
                                              if isinstance(item, BaseModel) else item),
                                          "operation": operation}) for item in entities]
    with session(write=True) as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId, write=True)
        return commit_mutations(canvas, changes, canvas.cursor if baseVersion is None else baseVersion)


def batch_edit(canvasTargetId: Id, baseVersion: Version,
               ops: Annotated[list[Mutation], Field(min_length=1, max_length=500)]) -> dict:
    """Commit a mixed group atomically using query_elements.baseVersion. On 409, reread and replan."""
    with session(write=True) as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId, write=True)
        return commit_mutations(canvas, ops, baseVersion)
