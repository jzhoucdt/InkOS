"""Layer metadata, editable annotations, document references and spatial links."""

import json
import re
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

from server.app.services.acl_service import PermissionDeniedError
from server.app.services.spatial_index import normalize_bbox
from ..ink_render import open_pdf_page, pdf_text
from ..ink_store import (
    append_operations, as_bbox, cached_clusters, find_cluster, live_entities, make_operation, millis, parse_target,
    pdf_source_for_target, read_blob, resolve_workspace,
)
from .common import (Box, Canvas, Id, UNTRUSTED_CONTENT_NOTICE, ai_layer, batch_id,
                     box_value, check_document, frame_untrusted_fields, frame_untrusted_strings,
                     history, ink_box, session)
from .elements import Create, Delete, Update, commit_mutations, layer_operation


class LayerFields(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Id | None = None
    visible: bool | None = None
    locked: bool | None = None
    opacity: Annotated[float, Field(ge=0, le=1)] | None = None
    isAiLayer: bool | None = None
    visibility: Literal["shared", "private"] | None = None
    ownerUserId: Id | None = None


def manage_layers(canvasTargetId: Id, operation: Literal["list", "get", "create", "update", "delete"],
                  layerId: Id | None = None, layer: LayerFields | None = None) -> dict:
    """Manage document LayerMeta. The default is the caller's independent AI layer."""
    write = operation not in {"list", "get"}
    with session(write=write) as (store, owner):
        if isinstance(layer, dict):
            layer = LayerFields.model_validate(layer)
        canvas = Canvas(store, owner, canvasTargetId, write=write)
        all_layers = list(canvas.document.get("layers") or [])
        visible_layers = [item for item in all_layers if not (
            item.get("visibility") == "private" and
            item.get("ownerUserId", item.get("owner_user_id")) != store.actor.user_id)]
        if operation == "list":
            return {"layers": visible_layers}
        key = layerId or ai_layer(store)
        previous = next((item for item in all_layers if item["id"] == key), None)
        if previous is None and operation != "create":
            raise ValueError("Unknown layer")
        if operation == "get":
            return {"layer": previous if previous in visible_layers else None}
        owns_private_layer = previous is not None and previous.get("visibility") == "private" and \
            previous.get("ownerUserId", previous.get("owner_user_id")) == store.actor.user_id
        if operation != "create" and key != ai_layer(store) and "write_any_layer" not in store.actor.scopes and not owns_private_layer:
            raise PermissionDeniedError("write_any_layer is required")
        fields = layer.model_dump(exclude_none=True) if layer else {}
        if operation == "create":
            if previous:
                raise ValueError("Layer already exists")
            visibility = fields.get("visibility", "shared")
            layer_owner = fields.get("ownerUserId")
            if visibility == "private":
                layer_owner = layer_owner or store.actor.user_id
                if layer_owner != store.actor.user_id and "write_any_layer" not in store.actor.scopes:
                    raise PermissionDeniedError("Only the private layer owner can create this layer")
                fields["ownerUserId"] = layer_owner
            elif layer_owner is not None:
                raise ValueError("ownerUserId requires a private layer")
            new_layer = {"id": key, "name": key, "visible": True, "locked": False, "opacity": 1,
                         "isAiLayer": key == ai_layer(store), **fields}
            layers = [*visible_layers, new_layer]
        elif operation == "delete":
            layers = [item for item in visible_layers if item is not previous]
        else:
            if previous.get("visibility") == "private" and previous.get("ownerUserId", previous.get("owner_user_id")) != store.actor.user_id:
                raise PermissionDeniedError("Only the private layer owner can update this layer")
            if fields.get("ownerUserId") not in (None, store.actor.user_id) and "write_any_layer" not in store.actor.scopes:
                raise PermissionDeniedError("Only the private layer owner can assign this layer")
            previous.update(fields)
            layers = visible_layers
        op = layer_operation(canvas, layers)
        cursor = append_operations(store, owner, [op])[0]
        return {"layers": layers, "layerId": key, "batchId": op["batchId"], "cursor": cursor}


class Annotation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    entityId: Id | None = None
    bbox: Box | None = None
    text: str | None = None
    color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] | None = None
    clusterId: Id | None = None
    latex: str | None = None
    layerId: Id | None = None


def _annotation(canvas, operation, item):
    from ..ink_mcp_server import _new_vector

    key = item.entityId or uuid4().hex
    box = box_value(item.bbox)
    if box is None and item.clusterId:
        cluster = find_cluster(cached_clusters(canvas.store, canvas.owner), item.clusterId)
        if cluster.target_id != canvas.target:
            raise ValueError("Handwriting cluster belongs to another target")
        box = as_bbox(cluster.bbox)
    if box is None:
        raise ValueError("Provide bbox or a known handwriting clusterId")
    bounds = normalize_bbox(box)
    x, y, right, bottom = (bounds[k] for k in ("x", "y", "x2", "y2"))
    if min(bounds["width"], bounds["height"]) <= 0:
        raise ValueError("Annotation bounds require positive area")
    color = item.color or {"highlight": "#fde047", "mask_tape": "#304662"}.get(operation, "#db2828")
    if operation == "transcription":
        if not item.clusterId or not (item.text or item.latex):
            raise ValueError("Transcription needs clusterId and text or latex")
        # A companion note preserves the human source ink, including its dirty state.
        value = {"bbox": box, "clusterId": item.clusterId, "content": item.text or f"${item.latex}$",
                 "latex": item.latex, "annotationType": operation}
        collection = "notes"
    else:
        collection = "strokes"
        width, opacity, brush, shape = 2, 1, "gel", None
        if operation == "highlight":
            width, opacity, brush = bounds["height"], .35, "highlighter"
            vertices = [(x, (y + bottom) / 2), (right, (y + bottom) / 2)]
        elif operation == "underline":
            vertices = [(x, bottom), (right, bottom)]
        else:
            mask = operation == "mask_tape"
            vertices = [(x, y), (right, y), (right, bottom), (x, bottom), (x, y)]
            shape = {"kind": "rect", "x1": x, "y1": y, "x2": right, "y2": bottom,
                     "fillMode": "fill" if mask else "stroke", "strokeColor": color, "fillColor": color,
                     "strokeWidth": width, "opacity": 1, "maskReveal": mask, "revealed": False}
        value = _new_vector(canvas.target, key, vertices, millis(), kind=brush, color=color,
                            width=width, opacity=opacity, shape=shape)
        value.update(id=key, annotationType=operation, text=item.text, bbox=ink_box(box))
    value["layerId"] = item.layerId or ai_layer(canvas.store)
    return Create(operation="create", collection=collection, entityId=key, value=value)


def manage_annotations(canvasTargetId: Id,
                       operation: Literal["highlight", "underline", "annotation", "mask_tape", "transcription",
                                          "list", "update", "delete"],
                       items: Annotated[list[Annotation], Field(max_length=50)] | None = None) -> dict:
    """Create editable marks from items [{bbox,text?,color?}], transcribe a cluster, list, update or delete by entityId."""
    with session(write=operation != "list") as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId, write=operation != "list")
        if operation in ("list", "update", "delete"):
            existing = {op["entityId"]: op for op in canvas.operations() if op["value"].get("annotationType")}
            if operation == "list":
                return {"annotations": [op["value"] for op in existing.values()]}
        if not items:
            raise ValueError("Provide at least one annotation item")
        changes = []
        for item in items:
            if operation not in ("update", "delete"):
                changes.append(_annotation(canvas, operation, item))
                continue
            op = existing.get(item.entityId)
            if not op:
                raise ValueError("Unknown annotation")
            if operation == "delete":
                changes.append(Delete(operation="delete", collection=op["collection"], entityId=item.entityId))
                continue
            prior = op["value"]
            original = {"bbox": prior.get("bbox", prior), "text": prior.get("content", prior.get("text")),
                        "color": prior.get("brush", {}).get("color"), "layerId": prior.get("layerId"),
                        "clusterId": prior.get("clusterId"), "latex": prior.get("latex")}
            merged = Annotation(**{**original, **item.model_dump(exclude_none=True)})
            new = _annotation(canvas, prior["annotationType"], merged)
            changes.append(Update(operation="update", collection=op["collection"], entityId=item.entityId,
                                  value={**new.value.model_dump(exclude_unset=True),
                                         "createdAt": prior.get("createdAt")}))
        return commit_mutations(canvas, changes, canvas.cursor)


class Anchor(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    targetId: Id
    docId: Id | None = None
    kind: Literal["pdf-region", "canvas-selection", "clip", "note", "video-timestamp", "document"]
    bbox: Box | None = None
    elementIds: list[Id] | None = None
    pageNumber: int | None = None
    resourceId: Id | None = None
    timestampSec: Annotated[float, Field(ge=0)] | None = None


def _anchor(store, workspace, anchor):
    if not anchor:
        raise ValueError("A link requires source and target anchors")
    parsed = parse_target(anchor.targetId)
    doc = parsed.doc_id
    if doc not in workspace.doc_ids or (anchor.docId and anchor.docId != doc):
        raise PermissionDeniedError("Anchor outside workspace")
    check_document(store, doc)
    if parsed.page:
        count = workspace.documents[doc].get("pageCount")
        if anchor.pageNumber is not None and anchor.pageNumber != parsed.page:
            raise ValueError("Anchor pageNumber disagrees with targetId")
        if count and parsed.page > count and not any(
            page.get("id") == parsed.page for page in workspace.documents[doc].get("virtualPages") or []
        ):
            raise ValueError("Anchor page outside document")
    if anchor.kind == "video-timestamp" and anchor.timestampSec is None:
        raise ValueError("A video anchor requires timestampSec")
    if anchor.bbox is None and anchor.kind not in ("video-timestamp", "document"):
        raise ValueError("A spatial anchor requires bbox")
    return {**anchor.model_dump(exclude_none=True), "docId": doc, "bbox": ink_box(anchor.bbox or [0, 0, 1, 1])}


def manage_links(workspaceId: Id, operation: Literal["list", "create", "delete"],
                 source: Anchor | None = None, target: Anchor | None = None, label: str | None = None,
                 linkId: Id | None = None, canvasTargetId: Id | None = None) -> dict:
    """Create a bidirectional SpatialLink, list either endpoint's links, or delete by linkId."""
    with session(write=operation != "list") as (store, owner):
        namespace = check_document(store, workspaceId, write=operation != "list")
        workspace = resolve_workspace(store, owner, workspace_id=workspaceId)
        if workspace.id != workspaceId:
            raise ValueError("Expected workspace root")
        if operation == "list":
            rows = live_entities(store, owner, ("spatialLinks",), workspaceId)["spatialLinks"]
            links = [link for _, _, link in rows if link.get("workspaceId") == workspaceId
                     and all(isinstance(link.get(end), dict) and store.visible(link[end].get("docId"))
                             for end in ("from", "to"))
                     and (not canvasTargetId or any(link[end]["targetId"] == canvasTargetId for end in ("from", "to")))]
            return {"links": links}
        key = linkId or uuid4().hex
        prior = history(store, namespace, workspaceId, "spatialLinks", key)
        stamp = max(millis(), prior["timestamp"] + 1 if prior else 0)
        if operation == "create":
            if prior:
                raise ValueError("Duplicate linkId")
            value = {"id": key, "workspaceId": workspaceId, "kind": "link", "createdAt": stamp,
                     "from": _anchor(store, workspace, source), "to": _anchor(store, workspace, target),
                     "layerId": ai_layer(store), "label": label or ""}
        else:
            if not prior or not linkId:
                raise ValueError("Unknown link")
            previous = json.loads(prior["payload"]).get("value")
            if not previous or previous.get("workspaceId") != workspaceId:
                raise ValueError("Unknown link")
            value = None
        op = {**make_operation(workspaceId, "spatialLinks", key, stamp, value), "batchId": batch_id()}
        cursor = append_operations(store, owner, [op])[0]
        return {"linkId": key, "link": value, "batchId": op["batchId"], "cursor": cursor}


def import_content(canvasTargetId: Id, operation: Literal["pdf", "docx", "docRef", "text", "image"],
                   sourceDocId: Id | None = None, pages: Annotated[list[int], Field(min_length=1, max_length=50)] | None = None,
                   bbox: Box | None = None, text: str | None = None, imageDataUrl: str | None = None,
                   imageSha256: str | None = None, imageBlobHash: str | None = None,
                   imageMime: str | None = None, imageBytes: int | None = None,
                   layerId: Id | None = None) -> dict:
    """Insert a PDF/DOCX page frame per one-based source page, a docRef, text or an inline image. Omit bbox to auto-place."""
    with session(write=True) as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId, write=True)
        layer = layerId or ai_layer(store)
        if operation in ("pdf", "docx", "docRef"):
            if not sourceDocId:
                raise ValueError("sourceDocId is required")
            check_document(store, sourceDocId)
            workspace = resolve_workspace(store, owner, doc_id=canvas.doc_id)
            source = workspace.documents.get(sourceDocId)
            if not source or (operation != "docRef" and source.get("kind") != operation):
                raise ValueError("Invalid source document in this workspace")
        dimensions = (420, 594) if operation in ("pdf", "docx") else (320, 160)
        if bbox is None:
            width, height = dimensions
            count = len(pages) if operation in ("pdf", "docx") and pages else 1
            space = canvas.index().find_free_rect(canvasTargetId, width, (height + 16) * count - 16)["recommendedBbox"]
            bbox = {"x": space["x"], "y": space["y"], "width": width, "height": height}
        box = normalize_bbox(box_value(bbox))
        common = {"layerId": layer, "bbox": box}
        if operation == "text":
            if not text:
                raise ValueError("text is required")
            changes = [Create(operation="create", collection="notes", value={**common, "content": text})]
        elif operation == "image":
            digest = imageSha256 or imageBlobHash
            if imageDataUrl:
                if not imageDataUrl.startswith("data:image/"):
                    raise ValueError("imageDataUrl must be a data:image URL")
                image = {"imageDataUrl": imageDataUrl}
            elif isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest):
                contents = read_blob(store, owner, digest)
                if contents is None:
                    raise ValueError("The referenced image blob is unavailable")
                image = {"imageSha256": digest, "imageDataUrl": "",
                         "imageMime": imageMime or "application/octet-stream",
                         "imageBytes": imageBytes if imageBytes is not None else len(contents)}
            else:
                raise ValueError("imageDataUrl or imageSha256 is required")
            changes = [Create(operation="create", collection="images", value={**common, **image})]
        elif operation == "docRef":
            changes = [Create(operation="create", collection="docRefs", value={
                **common, "docId": sourceDocId, "titleSnapshot": source.get("title") or sourceDocId})]
        else:
            changes = []
            for index, page in enumerate(pages or [1]):
                if page < 1 or (source.get("pageCount") and page > source["pageCount"]):
                    raise ValueError("Page outside source document")
                frame = {**box, "y": box["y"] + index * (box["height"] + 16)}
                changes.append(Create(operation="create", collection="pageFrames", value={
                    **common, "bbox": frame, "docId": sourceDocId, "page": page, "z": index}))
        return commit_mutations(canvas, changes, canvas.cursor)


def extract_content(canvasTargetId: Id, operation: Literal["text", "ocr", "preview"],
                    bbox: Box | None = None, engine: Literal["auto", "rapidocr", "pix2text", "rapid-latex-ocr"] = "auto",
                    highlightSince: int | None = None, group_by_author: bool = True,
                    author_filter: str | None = None, layer_filter: str | None = None,
                    annotate_authors: bool = False) -> dict:
    """Read PDF text and notes, recognize the rendered region with local OCR, or render PNG with ruler metadata."""
    from ..ink_mcp_server import ink_render_page_overview, ink_render_region

    with session() as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId)
        semantic_layers = {}
        for op in canvas.operations():
            value = op["value"]
            layer_id = value.get("layerId") or "default"
            layer = canvas.layers.get(layer_id, {"id": layer_id, "name": layer_id, "visibility": "shared", "protected": False})
            if layer_filter and layer_filter.casefold() not in str(layer_id).casefold() and layer_filter.casefold() not in str(layer.get("name", "")).casefold():
                continue
            author_id = op.get("authorUserId") or "unknown"
            author_name = value.get("authorName") or author_id
            if author_filter and author_filter.casefold() not in author_id.casefold() and author_filter.casefold() not in author_name.casefold():
                continue
            entry = semantic_layers.setdefault(layer_id, {"id": layer_id, "name": layer.get("name", layer_id),
                "visibility": layer.get("visibility", "shared"), "ownerUserId": layer.get("ownerUserId"),
                "protected": bool(layer.get("protected") or layer.get("locked")), "authors": {}})
            author_role = (canvas.role if author_id == store.actor.user_id else
                           (store.sync_service.acl.resolve_effective_role(author_id, "workspace", canvas.workspace,
                                                                          run=store.execute) or "collaborator"))
            author = entry["authors"].setdefault(author_id, {"authorUserId": author_id, "authorName": author_name,
                "role": author_role,
                "strokeCount": 0, "ocrText": [], "mathExpressions": [], "annotations": [],
                "timestamps": {"firstAt": op.get("timestamp"), "lastAt": op.get("timestamp")}, "spatialRefs": []})
            author["timestamps"]["firstAt"] = min(filter(None, (author["timestamps"]["firstAt"], op.get("timestamp"))), default=None)
            author["timestamps"]["lastAt"] = max(filter(None, (author["timestamps"]["lastAt"], op.get("timestamp"))), default=None)
            if op["collection"] == "strokes":
                author["strokeCount"] += 1
            text = value.get("content") or value.get("text") or (value.get("transcription") or {}).get("text")
            if text:
                author["ocrText"].append(text)
            latex = value.get("latex") or (value.get("transcription") or {}).get("latex")
            if latex:
                author["mathExpressions"].append(latex)
            if op["collection"] != "strokes" or value.get("annotationType") or value.get("content"):
                author["annotations"].append({"elementId": op["entityId"], "kind": op["collection"], "text": text})
            from server.app.services.spatial_index import element_bbox
            box = element_bbox(value)
            if box:
                author["spatialRefs"].append({
                    "elementId": op["entityId"], "kind": op["collection"], "pageIndex": None,
                    "bbox": {"x": box["x"], "y": box["y"], "w": box["width"], "h": box["height"]}, "regionLabel": None,
                })
        semantic = [{**layer, "authors": list(layer["authors"].values())} for layer in semantic_layers.values()]
        if operation == "text":
            parts = []
            if canvasTargetId.startswith("pdf-page:"):
                workspace = resolve_workspace(store, owner, doc_id=canvas.doc_id)
                source = pdf_source_for_target(store, owner, workspace, canvasTargetId)
                with open_pdf_page(source, parse_target(canvasTargetId).page) as page:
                    if page is not None:
                        parts.append(pdf_text(page, ink_box(bbox) if bbox else None))
            selected = None if bbox is None else {
                item["elementId"] for item in canvas.index().occupied_rects(canvasTargetId, box_value(bbox))["rects"]}
            for op in canvas.operations():
                if selected is not None and op["entityId"] not in selected:
                    continue
                value = op["value"]
                layer_id = value.get("layerId") or "default"
                layer = canvas.layers.get(layer_id, {"id": layer_id, "name": layer_id})
                if layer_filter and layer_filter.casefold() not in str(layer_id).casefold() and \
                        layer_filter.casefold() not in str(layer.get("name", "")).casefold():
                    continue
                author_id = op.get("authorUserId") or value.get("authorUserId") or value.get("authorName") or "unknown"
                author_name = value.get("authorName") or author_id
                if author_filter and author_filter.casefold() not in str(author_id).casefold() and \
                        author_filter.casefold() not in str(author_name).casefold():
                    continue
                text = value.get("content") or value.get("text") or (value.get("transcription") or {}).get("text")
                if text:
                    parts.append(text)
            return {"text": frame_untrusted_strings("\n".join(parts)),
                    "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE, "baseVersion": canvas.cursor,
                    "pages": frame_untrusted_fields([{"pageIndex": parse_target(canvasTargetId).page,
                                                      "layers": semantic}]) if group_by_author else []}
        render_args = {"doc_id": canvas.doc_id, "target_id": canvasTargetId, "highlight_since": highlightSince,
                       "author_filter": author_filter, "layer_filter": layer_filter,
                       "annotate_authors": annotate_authors}
        image = (ink_render_region(sub_box=ink_box(bbox), **render_args) if bbox else
                 ink_render_page_overview(**render_args))
        if operation == "preview":
            return {**image, "ruler": {"bounds": image["bbox"], "gridStep": 32,
                                       "coordinateSystem": canvas.coordinate_system}}
    try:
        from sidecar import ocr_worker
        result = ocr_worker.recognize({"engine": engine, "clusterId": canvasTargetId, "imageBase64": image["png_base64"]})
    except (ImportError, FileNotFoundError):
        return {"available": False, "detail": "Local OCR dependencies unavailable"}
    return {"available": True, **frame_untrusted_strings(result),
            "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}
