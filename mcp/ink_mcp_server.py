"""InkOS MCP tools over UTF-8, newline-delimited JSON-RPC 2.0 stdio.

Run with `python -m mcp.ink_mcp_server` or `python mcp/ink_mcp_server.py`.
Set INKOS_MCP_DB_PATH or DATABASE_URL to select the SQLite or PostgreSQL sync store,
and INKOS_MCP_TOKEN to a user-issued reference token.
"""

from base64 import b64encode
from collections import defaultdict
from contextlib import contextmanager
from copy import deepcopy
from datetime import date, datetime, time, timedelta, timezone as utc_timezone
from inspect import Parameter, signature
import json
import logging
from math import isfinite
import os
from pathlib import Path
import re
import sys
from typing import Annotated, Literal
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, ValidationError, create_model, model_validator, validate_call

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    __package__ = "mcp"

from .ink_glyphs import make_strokes
from server.app.services.acl_service import PermissionDeniedError
from server.app.services.sync_service import ConflictError
from .tools.containers import manage_document, manage_folder, manage_share, manage_workspace
from .tools.content import extract_content, import_content, manage_annotations, manage_layers, manage_links
from .tools.elements import batch_edit, mutate_elements, query_elements
from .tools.history import manage_snapshots, query_permissions, revert_batch, workspace_overview
from .tools.spatial import anchor_to, query_spatial
from .ink_render import open_pdf_page, overview_extent, pdf_page_size, render, shape_paths
from .ink_store import (
    append_operations, append_strokes, as_bbox, blob_available, BOX_KEYS, cached_clusters, create_pre_write_snapshot,
    _document_records,
    create_workspace_snapshot, database, document_id_for_target, entity_timestamp, find_cluster,
    latest_entity_operation, list_snapshots, list_workspace_snapshots, list_workspaces, live_entities,
    make_operation, millis, paper_for_target, parse_target_page, pdf_source_for_target, read_blob, read_session_state,
    render_strokes, resolve_workspace, save_transcription, spatial_link_deletions, target_category, union_boxes,
    workspace_entities, workspace_for_target,
)


Id = Annotated[str, Field(min_length=1, max_length=512)]
Coordinate = Annotated[float, Field(allow_inf_nan=False)]
VALIDATION = ConfigDict(extra="forbid", strict=True)
DateOrPages = str | list[int] | list[str] | None
Since = str | int | None
DEFAULT_TIMEZONE = "Asia/Shanghai"
AI_LAYER = "ai-notes"
INK_COLOR = "#1f467e"
CONTENT_COLLECTIONS = ("strokes", "notes", "clips", "images")
SPATIAL_CATEGORIES = ("page_annotations", "page_scratch_notes", "workspace_canvases", "virtual_note_pages_boards")
DATE_PATTERN = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
PAGE_PATTERN = re.compile(r"[0-9]+(?:\s*-\s*[0-9]+)?(?:\s*,\s*[0-9]+(?:\s*-\s*[0-9]+)?)*")
EPOCH = datetime(1970, 1, 1, tzinfo=utc_timezone.utc)


class ToolArguments(BaseModel):
    model_config = VALIDATION

    @classmethod
    def model_json_schema(cls, *args, **kwargs):
        schema = super().model_json_schema(*args, **kwargs)
        definitions = schema.get("$defs", {})

        def inline(value, active=()):
            if isinstance(value, list):
                return [inline(item, active) for item in value]
            if not isinstance(value, dict):
                return value
            reference = value.get("$ref")
            if isinstance(reference, str) and reference.startswith("#/$defs/"):
                name = reference.removeprefix("#/$defs/")
                if name not in active and name in definitions:
                    expanded = inline(deepcopy(definitions[name]), (*active, name))
                    siblings = {key: item for key, item in value.items() if key != "$ref"}
                    return {**expanded, **inline(siblings, active)}
            return {key: inline(item, active) for key, item in value.items() if key != "$defs"}

        result = inline(schema)
        result.pop("$defs", None)
        return result


class Position(ToolArguments):
    x: Coordinate
    y: Coordinate


class Box(ToolArguments):
    minX: Coordinate
    minY: Coordinate
    maxX: Coordinate
    maxY: Coordinate

    @model_validator(mode="after")
    def positive_area(self):
        if self.minX >= self.maxX or self.minY >= self.maxY:
            raise ValueError("A crop box must have positive width and height")
        return self


class Transcription(ToolArguments):
    cluster_id: Id
    text: Annotated[str, Field(max_length=30_000)] = ""
    latex: Annotated[str, Field(max_length=30_000)] = ""
    source: Literal["local-ocr", "cloud-vlm"]


class NoteStyle(ToolArguments):
    size: Annotated[float, Field(ge=4, le=160)] = 24
    color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] = "#1f467e"
    strokeWidth: Annotated[float, Field(gt=0, le=24)] | None = None


class AnnotationShape(ToolArguments):
    kind: Literal["rect", "rounded-rect", "ellipse", "line", "arrow", "triangle"]
    end: Position
    fillMode: Literal["stroke", "fill", "both"] = "stroke"
    strokeColor: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] | None = None
    fillColor: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] | None = None
    strokeWidth: Annotated[float, Field(gt=0, le=160)] | None = None
    opacity: Annotated[float, Field(ge=0, le=1)] = 1
    maskReveal: bool = False
    revealed: bool = False
    cornerRadius: Annotated[float, Field(ge=0, allow_inf_nan=False)] | None = None
    rotation: Coordinate | None = None


class BadgeOffset(ToolArguments):
    dx: Coordinate
    dy: Coordinate


class SpatialAnchorInput(ToolArguments):
    docId: Id
    targetId: Id
    bbox: Box
    kind: Literal["pdf-region", "canvas-selection", "clip", "note"]
    elementIds: list[Id] | None = None
    pageNumber: Annotated[int, Field(gt=0)] | None = None
    badgeOffset: BadgeOffset | None = None


def _clusters(db, owner, workspace=None):
    # Scope after assigning IDs so a colliding saved cluster ID has the same suffix in every tool.
    clusters = cached_clusters(db, owner)
    caller = db.actor.user_id if db.actor else owner
    documents = _document_records(db, owner)
    layers_by_document = {doc_id: {layer.get("id"): layer for layer in doc.get("layers", []) if isinstance(layer, dict)}
                          for doc_id, doc in documents.items()}
    clusters = [cluster for cluster in clusters if all(
        not ((layer := layers_by_document.get(cluster.doc_id, {}).get(stroke.get("layerId"), {})).get("visibility") == "private"
             and layer.get("ownerUserId", layer.get("owner_user_id")) != caller)
        for stroke in cluster.strokes)]
    if workspace is not None:
        clusters = [cluster for cluster in clusters if cluster.doc_id in workspace.doc_ids]
    return clusters


def _epoch_ms(value):
    return (value - EPOCH) // timedelta(milliseconds=1)


def _time_boundary(value, tz, *, end=False):
    if DATE_PATTERN.fullmatch(value):
        local_day = date.fromisoformat(value)
        if end:
            local_day += timedelta(days=1)
        stamp = _epoch_ms(datetime.combine(local_day, time.min, tz))
        return stamp - 1 if end else stamp
    if not re.match(r"[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ]", value):
        raise ValueError("Expected an ISO date or datetime")
    instant = datetime.fromisoformat(value)
    return _epoch_ms(instant if instant.tzinfo else instant.replace(tzinfo=tz))


def parse_time_range(date_or_range, tz_name=DEFAULT_TIMEZONE):
    """Convert a local day, ISO instant, or inclusive range to epoch milliseconds."""
    try:
        tz = ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValueError(f"Unknown timezone: {tz_name}") from exc
    if type(date_or_range) is int:
        return date_or_range, date_or_range
    if not isinstance(date_or_range, str):
        raise ValueError("Expected epoch milliseconds, an ISO date or datetime, or an inclusive range")
    parts = re.split(r"\.\.|/", date_or_range.strip())
    if len(parts) not in {1, 2}:
        raise ValueError("Expected an inclusive range with two endpoints")
    try:
        start = _time_boundary(parts[0].strip(), tz)
        end = _time_boundary(parts[-1].strip(), tz, end=True)
    except (OverflowError, ValueError) as exc:
        raise ValueError("Invalid ISO date or datetime") from exc
    if end < start:
        raise ValueError("The range end must be at or after its start")
    return start, end


def parse_since_timestamp(value, tz_name=DEFAULT_TIMEZONE):
    return parse_time_range(value, tz_name)[0]


def _check_target(db, owner, doc_id, target_id, workspace_id=None):
    if target_id is None:
        raise ValueError("target_id is required")
    if doc_id is None and workspace_id is None:
        raise ValueError("Provide doc_id or workspace_id")
    workspace = workspace_for_target(db, owner, target_id, workspace_id=workspace_id, doc_id=doc_id)
    return workspace, document_id_for_target(target_id)


def _scope(db, owner, doc_id, workspace_id, *, allow_orphan=False):
    if doc_id is None and workspace_id is None:
        raise ValueError("Provide doc_id or workspace_id")
    return resolve_workspace(db, owner, workspace_id=workspace_id, doc_id=doc_id, allow_orphan=allow_orphan)


def _capture_safety(db, owner, workspace, doc_id, *, tool, summary):
    before = create_pre_write_snapshot(db, owner, doc_id, tool=tool, summary=summary)
    if workspace.is_study:
        before["workspace"] = create_workspace_snapshot(db, owner, workspace, tool=tool, summary=summary)
    return before


def _snapshot_ids(snapshot):
    result = {"snapshot_id": snapshot["id"]}
    if "workspace" in snapshot:
        result["workspace_snapshot_id"] = snapshot["workspace"]["id"]
    return result


def _target_changes(target_id):
    return {"target_id": target_id, "page": parse_target_page(target_id), "clusters": [], "notes": [],
            "clips": [], "highlights": [], "images": [], "ai_strokes_count": 0}


def _entity_summary(value, timestamp, fields):
    return {key: value.get(key) for key in fields.split()} | {"updatedAt": timestamp}


def _virtual_pages(document):
    pages = document.get("virtualPages")
    return [page for page in pages if isinstance(page, dict) and type(page.get("id")) is int] if isinstance(pages, list) else []


def _ordered_page_ids(document):
    count = document.get("pageCount")
    count = count if type(count) is int and count > 0 else 0
    pages = list(range(1, count + 1))
    for page in _virtual_pages(document):
        page_id, previous = page.get("id"), page.get("afterPage")
        if type(page_id) is int and page_id > count and page_id not in pages:
            index = 0 if previous == 0 else pages.index(previous) + 1 if previous in pages else len(pages)
            pages.insert(index, page_id)
    return pages


def _target_details(workspace, target_id):
    doc_id = document_id_for_target(target_id)
    document = workspace.documents.get(doc_id, {})
    resource = next((item for item in workspace.resources if item.get("targetId") == target_id), None) or {}
    page_id = page = parse_target_page(target_id)
    if page_id is not None and document.get("kind") == "pdf":
        ordered = _ordered_page_ids(document)
        if page_id in ordered:
            page = ordered.index(page_id) + 1
    return {"doc_id": doc_id, "target_id": target_id, "title": resource.get("label") or document.get("title", doc_id),
            "page": page, "page_id": page_id, "category": target_category(target_id, document)}


def _workspace_links(db, owner, workspace):
    rows = live_entities(db, owner, ("spatialLinks",), workspace.id)["spatialLinks"]
    return [(stamp, link) for _, stamp, link in rows if link.get("workspaceId") == workspace.id
            and all(isinstance(link.get(end), dict) and isinstance(link[end].get("targetId"), str)
                    and db.visible(link[end].get("docId"))
                    for end in ("from", "to"))]


def _link_summary(workspace, link):
    return {**link, "endpoints": {end: _target_details(workspace, link[end]["targetId"]) for end in ("from", "to")}}


def _workspace_summary(workspace, link_count):
    root, resources = workspace.root, workspace.resources
    return {"workspace_id": workspace.id, "doc_id": workspace.id, "title": root.get("title", workspace.id),
            "kind": root.get("kind", "board"), "type": "study" if workspace.is_study else root.get("kind", "board"),
            "resource_count": sum(resource.get("kind") in {"pdf", "docx"} for resource in resources),
            "canvas_count": sum(resource.get("kind") == "canvas" for resource in resources),
            "group_count": len(workspace.config.get("groups") or []), "spatial_link_count": link_count,
            "updatedAt": root.get("updatedAt")}


@validate_call(config=VALIDATION)
def ink_get_workspace_overview(workspace_id: Id | None = None, doc_id: Id | None = None) -> dict:
    """List study workspaces or inspect one workspace's resources, layout and links."""
    with database() as (db, owner):
        if workspace_id is None and doc_id is None:
            counts = defaultdict(int)
            for _, _, link in live_entities(db, owner, ("spatialLinks",))["spatialLinks"]:
                counts[link.get("workspaceId")] += 1
            return {"workspaces": [_workspace_summary(workspace, counts[workspace.id])
                                   for workspace in list_workspaces(db, owner)]}
        workspace = _scope(db, owner, doc_id, workspace_id)
        links = [_link_summary(workspace, link) for _, link in _workspace_links(db, owner, workspace)]
        resources = []
        for resource in workspace.resources:
            document = workspace.documents.get(resource.get("docId"), {})
            if resource.get("kind") in {"pdf", "docx"}:
                source = document.get("sourceSha256") or document.get("blobHash") or resource.get("blobHash")
                resource = {**resource, "pageCount": document.get("pageCount", resource.get("pageCount", 0)),
                            "blobHash": source, "blobAvailable": blob_available(db, owner, source)}
            resources.append(resource)
        virtual = [{"docId": member_id, "targetId": f"pdf-page:{member_id}:{page['id']}", **page}
                   for member_id, document in workspace.documents.items() for page in _virtual_pages(document)]
        snapshot_count = len(list_workspace_snapshots(db, owner, workspace, None))
        if db.has_table("snapshots"):
            for member_id in workspace.doc_ids:
                snapshot_count += db.execute("SELECT COUNT(*) AS count FROM snapshots WHERE owner = ? AND doc_id = ?",
                                             (owner, member_id)).fetchone()["count"]
        config = workspace.config
        return {**_workspace_summary(workspace, len(links)), "groups": config.get("groups") or [],
                "resources": resources, "canvases": [item for item in resources if item.get("kind") == "canvas"],
                "virtual_note_pages": virtual, "panes": config.get("panes") or [],
                "layout": config.get("layout"), "ratios": config.get("ratios"),
                "focusedPaneId": config.get("focusedPaneId"), "focusedDocId": config.get("focusedDocId"),
                "spatialLinks": links, "snapshot_count": snapshot_count}


def _focus_target(workspace, pane, resource, active_doc_id, active_page):
    resource_kind = resource.get("kind")
    if resource_kind == "canvas":
        return resource.get("targetId"), resource
    if resource_kind == "companion":
        if pane.get("companionMode") == "canvas":
            canvases = [item for item in workspace.resources if item.get("kind") == "canvas"]
            canvas = next((item for item in canvases if item["id"] == pane.get("activeCanvasResourceId")),
                          canvases[0] if canvases else {})
            return canvas.get("targetId"), canvas
        if pinned := pane.get("pinnedPage"):
            return f"pdf-scratch-page:{pinned['docId']}:{pinned['pageId']}", resource
    doc_id = resource.get("docId") or active_doc_id or workspace.id
    doc = workspace.documents.get(doc_id, {})
    reading = doc.get("readingState")
    page = (active_page if doc_id == active_doc_id else None) or (reading.get("page") if isinstance(reading, dict) else None)
    page = page if type(page) is int and page > 0 else 1
    kind = doc.get("kind")
    if kind == "pdf":
        pages = _ordered_page_ids(doc)
        if 1 <= page <= len(pages):
            page = pages[page - 1]
    if resource_kind == "companion" and kind in {"pdf", "docx"}:
        return f"pdf-scratch-page:{doc_id}:{page}", resource
    if kind in {"pdf", "docx"}:
        return f"{kind}-page:{doc_id}:{page}", resource
    return resource.get("targetId") or f"board:{doc_id}", resource


@validate_call(config=VALIDATION)
def ink_get_current_focus() -> dict:
    """Resolve the most recently synced workspace, pane, resource and page."""
    empty = {"focused": False, "workspace_id": None, "doc_id": None, "target_id": None,
             "pane_id": None, "resource_id": None, "page": None}
    with database() as (db, owner):
        session = read_session_state(db, owner)
        if not session:
            return {**empty, "sessionState": None}
        workspace_id = session.get("activeWorkspaceId")
        if session.get("view") != "workspace" or not workspace_id:
            return {**empty, "sessionState": session}
        try:
            workspace = resolve_workspace(db, owner, workspace_id=workspace_id)
        except ValueError:
            return {**empty, "sessionState": session}
    config = workspace.config
    panes = config.get("panes") or []
    pane = next((item for item in panes if item.get("paneId") == config.get("focusedPaneId")), panes[0] if panes else {})
    resource = next((item for item in workspace.resources if item.get("id") == pane.get("resourceId")), {})
    active_doc_id = session.get("activeDocId")
    if active_doc_id not in workspace.doc_ids:
        active_doc_id = config.get("focusedDocId") or workspace.id
    target_id, active_resource = _focus_target(workspace, pane, resource, active_doc_id, session.get("activePage"))
    detail = _target_details(workspace, target_id) if target_id else {}
    return {**empty, **detail, "focused": True, "workspace_id": workspace.id,
            "workspace_title": workspace.root.get("title", workspace.id), "active_doc_id": active_doc_id,
            "active_doc_title": workspace.documents.get(active_doc_id, {}).get("title"),
            "pane_id": pane.get("paneId"), "resource_id": resource.get("id"), "pane": pane or None,
            "resource": resource or None, "canvas_id": active_resource.get("id") if active_resource.get("kind") == "canvas" else None,
            "sessionState": session}


@validate_call(config=VALIDATION)
def ink_manage_spatial_links(action: Literal["list", "create", "delete"], workspace_id: Id | None = None,
                             source: SpatialAnchorInput | None = None, target: SpatialAnchorInput | None = None,
                             label: Annotated[str, Field(max_length=512)] | None = None, link_id: Id | None = None,
                             doc_id: Id | None = None) -> dict:
    """List bidirectional workspace links or create or delete a link with a safety snapshot."""
    with database(write=action != "list") as (db, owner):
        workspace = _scope(db, owner, doc_id, workspace_id)
        links = _workspace_links(db, owner, workspace)
        if action == "list":
            return {"workspace_id": workspace.id, "links": [_link_summary(workspace, link) for _, link in links]}
        previous_at = 0
        if action == "create":
            if source is None or target is None:
                raise ValueError("Creating a link requires source and target anchors")
            for anchor in (source, target):
                _, anchor_doc = _check_target(db, owner, anchor.docId, anchor.targetId, workspace.id)
                if anchor_doc != anchor.docId:
                    raise ValueError("Anchor docId must identify the target's document")
                if anchor.targetId.startswith("workspace-canvas:") and not workspace.resource_for_target(anchor.targetId):
                    raise ValueError("The anchor refers to an unknown workspace canvas")
                document = workspace.documents.get(anchor_doc, {})
                page, count = parse_target_page(anchor.targetId), document.get("pageCount")
                if (page is not None and type(count) is int and 0 < count < page
                        and not any(virtual["id"] == page for virtual in _virtual_pages(document))):
                    raise ValueError("The anchor refers to a page outside the document")
            value = {"id": str(uuid4()), "workspaceId": workspace.id, "kind": "link",
                     "from": source.model_dump(exclude_none=True), "to": target.model_dump(exclude_none=True)}
            if label is not None:
                value["label"] = label
            link_id = value["id"]
        else:
            previous = next(((stamp, link) for stamp, link in links if link["id"] == link_id), None)
            if previous is None:
                raise ValueError("Unknown spatial link in this workspace")
            previous_at = entity_timestamp(*previous)
            value = None
        snapshot = create_workspace_snapshot(db, owner, workspace, tool="ink_manage_spatial_links",
                                             summary=f"{action.title()} spatial link")
        timestamp = max(millis(), snapshot["createdAt"], previous_at + 1)
        if value is not None:
            value["createdAt"] = timestamp
        append_operations(db, owner, [make_operation(workspace.id, "spatialLinks", link_id, timestamp, value)])
    return {"action": action, "workspace_id": workspace.id, "link_id": link_id, "snapshot_id": snapshot["id"],
            "link": _link_summary(workspace, value) if value else None}


@validate_call(config=VALIDATION)
def ink_get_changes_by_date(date_or_range: str, doc_id: Id | None = None,
                            timezone: str = DEFAULT_TIMEZONE, workspace_id: Id | None = None) -> dict:
    """List changed annotations and spatial links by workspace and target in an inclusive time range."""
    start, end = parse_time_range(date_or_range, timezone)
    with database() as (db, owner):
        scope = _scope(db, owner, doc_id, workspace_id, allow_orphan=True) if doc_id or workspace_id else None
        collections = ("documents", *CONTENT_COLLECTIONS, "spatialLinks")
        rows = (workspace_entities(db, owner, scope, collections) if scope else live_entities(db, owner, collections))
        workspaces = [scope] if scope else list_workspaces(db, owner)
        deleted_links = spatial_link_deletions(db, owner, start, end)
        clusters = _clusters(db, owner, scope)
    targets = {}
    changed_strokes = set()
    fields = {"notes": "id layerId content x y width height", "clips": "id sourceDocId sourcePage sourceRect x y width height createdAt",
              "images": "id layerId x y width height createdAt"}
    for collection in CONTENT_COLLECTIONS:
        for document_id, op_timestamp, value in rows[collection]:
            timestamp, target_id = entity_timestamp(op_timestamp, value), value.get("targetId")
            if not target_id or not start <= timestamp <= end:
                continue
            key = document_id, target_id
            if key not in targets:
                targets[key] = _target_changes(target_id)
            target = targets[key]
            if collection != "strokes":
                target[collection].append(_entity_summary(value, timestamp, fields[collection]))
            elif value.get("brush", {}).get("kind") == "highlighter":
                entry = _entity_summary(value, timestamp, "id layerId bbox text")
                target["highlights"].append({**entry, "color": value["brush"].get("color")})
            elif value.get("layerId") == AI_LAYER:
                target["ai_strokes_count"] += 1
            else:
                changed_strokes.add((document_id, target_id, value["id"]))
    for cluster in clusters:
        key = cluster.doc_id, cluster.target_id
        if any((*key, stroke["id"]) in changed_strokes for stroke in cluster.strokes):
            targets[key]["clusters"].append({**cluster.summary(), "transcription": deepcopy(cluster.transcription()),
                                            "dirty": any(stroke.get("dirty", True) for stroke in cluster.strokes)})

    document_values = {document_id: value for document_id, _, value in rows["documents"]}
    documents = {}
    roots_by_doc = {member_id: workspace.id for workspace in workspaces for member_id in workspace.doc_ids}
    workspace_values = {workspace.id: workspace.root for workspace in workspaces}
    changes = {}

    def workspace_change(root_id):
        if root_id not in changes:
            buckets = {category: [] for category in SPATIAL_CATEGORIES}
            changes[root_id] = {"workspace_id": root_id, "title": workspace_values.get(root_id, {}).get("title", root_id),
                                "categories": buckets, "spatialLinks": []}
        return changes[root_id]

    summary = dict.fromkeys(("documents", "targets", "clusters", "notes", "clips", "highlights"), 0)
    for (document_id, target_id), target in sorted(targets.items(), key=lambda entry: (
        entry[0][0], entry[1]["page"] or 0, entry[0][1]
    )):
        document = document_values.get(document_id, {})
        kind = "pdf" if target_id.startswith("pdf-") else "docx" if target_id.startswith("docx-") else "board"
        documents.setdefault(document_id, {"doc_id": document_id, "title": document.get("title", document_id),
                                           "kind": document.get("kind", kind), "targets": []})["targets"].append(target)
        category = target_category(target_id, document)
        scoped = workspace_change(roots_by_doc.get(document_id, document_id))
        if category in scoped["categories"]:
            scoped["categories"][category].append({"doc_id": document_id, **target})
        summary["targets"] += 1
        for collection in ("clusters", "notes", "clips", "highlights"):
            summary[collection] += len(target[collection])
    summary["documents"] = len(documents)
    for root_id, op_timestamp, link in rows["spatialLinks"]:
        timestamp = entity_timestamp(op_timestamp, link)
        if start <= timestamp <= end:
            workspace_change(link.get("workspaceId") or root_id)["spatialLinks"].append(
                {**link, "action": "put", "updatedAt": timestamp})
    for root_id, timestamp, link_id in deleted_links:
        if scope is None or root_id == scope.id:
            workspace_change(root_id)["spatialLinks"].append({"id": link_id, "action": "delete", "updatedAt": timestamp})
    for change in changes.values():
        change["spatialLinks"].sort(key=lambda link: (link["updatedAt"], link["id"]))
    return {"date_or_range": date_or_range, "timezone": timezone, "start_ms": start, "end_ms": end,
            "documents": list(documents.values()), "summary": summary, "workspaces": list(changes.values())}


def _visual_strokes(rows):
    return sorted((stroke for _, _, stroke in rows if (stroke.get("points") or stroke.get("_has_points")) and
                   all(key in (stroke.get("bbox") or {}) for key in BOX_KEYS)),
                  key=lambda stroke: (stroke.get("createdAt", 0), stroke["id"]))


@validate_call(config=VALIDATION)
def ink_get_dirty_clusters(since: Annotated[int, Field(ge=0)] = 0, doc_id: Id | None = None,
                           workspace_id: Id | None = None) -> dict:
    """List dirty handwriting clusters with target coordinates and last update in epoch milliseconds."""
    with database() as (db, owner):
        workspace = _scope(db, owner, doc_id, workspace_id, allow_orphan=True) if doc_id or workspace_id else None
        clusters = _clusters(db, owner, workspace)
    groups = defaultdict(list)
    for cluster in clusters:
        if cluster.updated_at > since and any(stroke.get("dirty", True) for stroke in cluster.strokes):
            groups[(cluster.doc_id, cluster.target_id)].append(cluster.summary())
    return {"groups": [{"doc_id": doc_id, "target_id": target_id, "clusters": items}
                       for (doc_id, target_id), items in groups.items()]}


@contextmanager
def _render_target(db, owner, workspace, doc_id, target_id, *, author_filter=None, layer_filter=None):
    collections = ("clips", "images", "notes")
    rows = live_entities(db, owner, collections, doc_id, target_id=target_id)
    document = workspace.documents.get(doc_id, {})
    layer_map = {layer.get("id"): layer for layer in document.get("layers", []) if isinstance(layer, dict)}
    def visible(item):
        layer = layer_map.get(item.get("layerId"), {})
        caller = db.actor.user_id if db.actor else owner
        if layer.get("visibility") == "private" and layer.get("ownerUserId", layer.get("owner_user_id")) != caller:
            return False
        if layer_filter and layer_filter.casefold() not in str(item.get("layerId", "")).casefold() and layer_filter.casefold() not in str(layer.get("name", "")).casefold():
            return False
        author = item.get("authorUserId") or item.get("authorName") or ""
        return not author_filter or author_filter.casefold() in str(author).casefold()
    selected = {name: [item for _, _, item in rows[name] if visible(item)] for name in collections}
    strokes = _visual_strokes([row for row in render_strokes(db, owner, doc_id, target_id) if visible(row[2])])
    badges = []
    for _, link in _workspace_links(db, owner, workspace):
        for end, other in (("from", "to"), ("to", "from")):
            anchor, destination = link[end], link[other]
            if anchor["targetId"] == target_id:
                detail = _target_details(workspace, destination["targetId"])
                title = detail["title"]
                page = detail["page"]
                label = link.get("label") or (f"{title} P.{page}" if page is not None else title)
                badges.append({"bbox": anchor["bbox"], "label": label, "badgeOffset": anchor.get("badgeOffset")})
    page_number = parse_target_page(target_id)
    page_size = None
    if target_id.startswith("pdf-page:"):
        if any(page.get("id") == page_number for page in _virtual_pages(document)):
            page_size = (595.28, 841.89)
        else:
            width, height = (document.get(key) for key in ("pageWidth", "pageHeight"))
            if all(isinstance(value, (int, float)) and value > 0 for value in (width, height)):
                page_size = (width, height)
    source = pdf_source_for_target(db, owner, workspace, target_id)
    with open_pdf_page(source, page_number) as page:
        if page is not None and page_size is None:
            page_size = pdf_page_size(page)
        yield strokes, {
            **selected,
            "paper": paper_for_target(workspace, target_id), "page_size": page_size, "pdf_page": page,
            "layers": document.get("layers") or (), "spatial_badges": badges,
            "read_image_blob": lambda digest: read_blob(db, owner, digest),
        }


@validate_call(config=VALIDATION)
def ink_render_page_overview(doc_id: Id | None = None, target_id: Id | None = None,
                             format: Literal["png", "svg"] = "png", highlight_since: Since = None,
                             timezone: str = DEFAULT_TIMEZONE, workspace_id: Id | None = None,
                             author_filter: str | None = None, layer_filter: str | None = None,
                             annotate_authors: bool = False) -> dict:
    """Render a whole target with its original page or paper, annotations and numbered cluster marks."""
    since_ms = None if highlight_since is None else parse_since_timestamp(highlight_since, timezone)
    with database() as (db, owner):
        workspace, doc_id = _check_target(db, owner, doc_id, target_id, workspace_id)
        clusters = [cluster for cluster in _clusters(db, owner, workspace)
                    if (cluster.doc_id, cluster.target_id) == (doc_id, target_id)]
        with _render_target(db, owner, workspace, doc_id, target_id, author_filter=author_filter, layer_filter=layer_filter) as (strokes, composite):
            legend = [{"mark": f"[C{number}]", **cluster.summary()}
                      for number, cluster in enumerate(clusters, 1)]
            metadata = {}
            if since_ms is not None:
                metadata["highlight_since_ms"] = since_ms
                for entry in legend:
                    entry["isRecent"] = entry["updatedAt"] >= since_ms
            bounds, scale = overview_extent(strokes, include_page_margins=composite["pdf_page"] is not None,
                                            **{key: composite[key] for key in
                                               ("page_size", "clips", "images", "notes", "spatial_badges")})
            output = render(strokes, bounds, max(scale, 2) if annotate_authors else scale, legend=legend, svg=format == "svg", highlight_since=since_ms, annotate_authors=annotate_authors, author_filter=author_filter, layer_filter=layer_filter, **composite)
    return {"doc_id": doc_id, "workspace_id": workspace.id, "target_id": target_id, "legend": legend, **metadata, **output}


@validate_call(config=VALIDATION)
def ink_render_region(cluster_id: Id | None = None, dpi: Annotated[int, Field(ge=300, le=600)] = 300,
                      sub_box: Box | None = None, highlight_since: Since = None,
                      timezone: str = DEFAULT_TIMEZONE, doc_id: Id | None = None, workspace_id: Id | None = None,
                      target_id: Id | None = None, author_filter: str | None = None,
                      layer_filter: str | None = None, annotate_authors: bool = False) -> dict:
    """Render a cluster or target sub-box at 300-600 DPI with its original page and annotations."""
    since_ms = None if highlight_since is None else parse_since_timestamp(highlight_since, timezone)
    with database() as (db, owner):
        if cluster_id is None:
            if sub_box is None:
                raise ValueError("Provide cluster_id or target_id and sub_box")
            workspace, doc_id = _check_target(db, owner, doc_id, target_id, workspace_id)
            bbox = tuple(sub_box.model_dump().values())
        else:
            if doc_id or workspace_id:
                cluster_scope = _scope(db, owner, doc_id, workspace_id, allow_orphan=True)
            else:
                cluster_scope = None
            cluster = find_cluster(_clusters(db, owner, cluster_scope), cluster_id)
            if target_id is not None and target_id != cluster.target_id:
                raise ValueError("The cluster does not belong to the requested target")
            target_id = cluster.target_id
            workspace, doc_id = _check_target(db, owner, doc_id or (None if workspace_id else cluster.doc_id), target_id, workspace_id)
            x0, y0, x1, y1 = cluster.bbox
            if sub_box is None:
                bbox = (x0 - 3, y0 - 3, x1 + 3, y1 + 3)
            else:
                bbox = (max(sub_box.minX, x0), max(sub_box.minY, y0), min(sub_box.maxX, x1), min(sub_box.maxY, y1))
                if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
                    raise ValueError("The sub_box does not intersect the cluster")
        with _render_target(db, owner, workspace, doc_id, target_id, author_filter=author_filter, layer_filter=layer_filter) as (strokes, composite):
            output = render(strokes, bbox, dpi / 96, dpi=dpi, highlight_since=since_ms, annotate_authors=annotate_authors, author_filter=author_filter, layer_filter=layer_filter, **composite)
    return {"cluster_id": cluster_id, "dpi": dpi, "doc_id": doc_id, "workspace_id": workspace.id,
            "target_id": target_id, **output}


@validate_call(config=VALIDATION)
def ink_save_transcriptions(items: Annotated[list[Transcription], Field(max_length=500)],
                            doc_id: Id | None = None, workspace_id: Id | None = None) -> dict:
    """Store transcriptions, refresh SQLite full-text search, and mark the recognized strokes clean."""
    ids = [item.cluster_id for item in items]
    if len(set(ids)) != len(ids):
        raise ValueError("Include each cluster once per transcription batch")
    saved, skipped = [], []
    with database(write=True) as (db, owner):
        workspace = _scope(db, owner, doc_id, workspace_id, allow_orphan=True) if doc_id or workspace_id else None
        clusters = {cluster.cluster_id: cluster for cluster in _clusters(db, owner, workspace)}
        if missing := next((cluster_id for cluster_id in ids if cluster_id not in clusters), None):
            raise ValueError(f"Unknown cluster: {missing}")
        snapshots, modified = {}, set()
        for cluster_id, item in zip(ids, items):
            cluster = clusters[cluster_id]
            doc_id = cluster.doc_id
            if doc_id not in snapshots:
                snapshots[doc_id] = create_pre_write_snapshot(db, owner, doc_id, tool="ink_save_transcriptions",
                                                              summary="Save handwriting transcriptions")
            timestamp = max(millis(), cluster.updated_at + 1, snapshots[doc_id]["createdAt"])
            if save_transcription(db, owner, cluster, item.model_dump(), timestamp):
                saved.append(cluster_id)
                modified.add(doc_id)
            else:
                skipped.append(cluster_id)
        for doc_id in snapshots.keys() - modified:
            db.sync_service.safety_snapshot(db.execute, db.actor, doc_id, snapshots[doc_id]["id"], None)
    return {"saved": saved, "skipped": skipped}


@validate_call(config=VALIDATION)
def ink_write_handwritten_note(target_id: Id, content: Annotated[str, Field(min_length=1, max_length=1000)],
                               x: Coordinate, y: Coordinate, style: NoteStyle | None = None) -> dict:
    """Write a handwritten note as editable vector glyph paths on the ai-notes layer."""
    doc_id = document_id_for_target(target_id)
    style = style or NoteStyle()
    result = _write_handwriting(doc_id, target_id, content, x, y, style, tool="ink_write_handwritten_note")
    return {key: result[key] for key in ("doc_id", "target_id", "layerId", "bbox", "strokeIds")}


def _write_handwriting(doc_id, target_id, content, x, y, style, *, tool):
    _check_content(content, max_length=1000)
    annotation_id = str(uuid4())
    with database(write=True) as (db, owner):
        workspace, doc_id = _check_target(db, owner, doc_id, target_id)
        snap = _capture_safety(db, owner, workspace, doc_id, tool=tool, summary="Add handwritten annotation")
        timestamp = max(millis(), snap["createdAt"])
        strokes = _handwriting_strokes(target_id, content, x, y, style, timestamp, annotation_id)
        append_strokes(db, owner, doc_id, strokes, timestamp)
    return {"annotation_id": annotation_id, "doc_id": doc_id, "target_id": target_id,
            "layerId": AI_LAYER, "style": "handwriting", "bbox": _stroke_bounds(strokes),
            "strokeIds": [stroke["id"] for stroke in strokes], **_snapshot_ids(snap)}


def _handwriting_strokes(target_id, content, x, y, style, timestamp, annotation_id):
    strokes = make_strokes(target_id, content, x, y, style.size, style.color,
                           style.strokeWidth or max(0.8, style.size * .055), timestamp, annotation_id=annotation_id)
    if not strokes:
        raise ValueError("The handwritten note requires visible text")
    return strokes


def _check_content(content, *, max_length=30_000):
    if not content.strip() or len(content) > max_length:
        raise ValueError(f"Content must contain non-blank text of at most {max_length} characters")


def _stroke_bounds(strokes):
    return as_bbox(union_boxes([tuple(stroke["bbox"][key] for key in BOX_KEYS) for stroke in strokes]))


def _check_note_style(width, height, font_size, line_height, color):
    for name, value in (("width", width), ("height", height), ("font size", font_size), ("line height", line_height)):
        if value is not None and value != "paper" and (not isfinite(value) or value <= 0):
            raise ValueError(f"The {name} must be positive and finite")
    if color is not None:
        _check_color(color)


def _check_color(color):
    if not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
        raise ValueError("Color must be a six-digit hexadecimal color")


def _new_note(note_id, target_id, layer_id, content, timestamp, **style):
    return {"id": note_id, "targetId": target_id, "layerId": layer_id, "content": content, "collapsed": False,
            "createdAt": timestamp, "updatedAt": timestamp, **style}


def _new_vector(target_id, annotation_id, vertices, timestamp, *, kind, color, width, opacity=1, shape=None):
    xs, ys = zip(*vertices)
    padding = width / 2
    stroke = {"id": str(uuid4()), "targetId": target_id, "layerId": AI_LAYER, "aiAnnotationId": annotation_id,
              "brush": {"id": f"ink-{kind}", "name": kind.title(), "kind": kind, "color": color, "size": width,
                        "opacity": opacity, "smoothing": 0},
              "points": [{"x": x, "y": y, "pressure": .5, "tiltX": 0, "tiltY": 0, "timestamp": timestamp}
                         for x, y in vertices],
              "bbox": as_bbox((min(xs) - padding, min(ys) - padding, max(xs) + padding, max(ys) + padding)),
              "cluster_id": None, "dirty": False, "createdAt": timestamp, "updatedAt": timestamp}
    if shape is not None:
        stroke["shape"] = shape
    return stroke


def _shape_vector(target_id, annotation_id, position, shape, color, width, timestamp):
    x1, y1, x2, y2 = position.x, position.y, shape.end.x, shape.end.y
    open_shape = shape.kind in {"line", "arrow"}
    if (x1 == x2 and y1 == y2) or (not open_shape and (x1 == x2 or y1 == y2)):
        raise ValueError("The shape requires nonzero dimensions")
    if shape.maskReveal and open_shape:
        raise ValueError("Masking requires a closed shape")
    color, width = shape.strokeColor or color, shape.strokeWidth or width
    if not isfinite(width) or not 0 < width <= 160:
        raise ValueError("The stroke width must be positive and at most 160")
    data = {"kind": shape.kind, "x1": x1, "y1": y1, "x2": x2, "y2": y2, "fillMode": shape.fillMode,
            "strokeColor": color, "fillColor": shape.fillColor or color, "strokeWidth": width,
            "opacity": shape.opacity, "maskReveal": shape.maskReveal, "revealed": shape.revealed}
    data.update(shape.model_dump(include={"cornerRadius", "rotation"}, exclude_none=True))
    vertices = [point for path in shape_paths(data) for point in path]
    return _new_vector(target_id, annotation_id, vertices, timestamp, kind="gel", color=color, width=width,
                       opacity=shape.opacity, shape=data)


@validate_call(config=VALIDATION)
def ink_add_annotation(doc_id: Id | None = None, target_id: Id | None = None,
                       style: Literal["handwriting", "typed", "neon", "shape"] = "handwriting",
                       position: Position | None = None, content: str = "", color: str | None = None,
                       size: float | None = None, stroke_width: float | None = None, width: float | None = None,
                       height: float | None = None, line_height: float | Literal["paper"] | None = None,
                       workspace_id: Id | None = None,
                       points: Annotated[list[Position], Field(min_length=2, max_length=10000)] | None = None,
                       shape: AnnotationShape | None = None) -> dict:
    """Add editable handwriting, Markdown, neon ink or a shape on the AI layer."""
    if position is None and (style != "neon" or points is None):
        raise ValueError("position is required")
    if style in {"handwriting", "typed"} or (style == "neon" and points is None):
        _check_content(content, max_length=30_000 if style == "typed" else 1000)
    if style == "typed":
        _check_note_style(width, height, size, line_height, color)
    if style == "shape" and shape is None:
        raise ValueError("shape is required for a shape annotation")
    color = INK_COLOR if color is None else color
    _check_color(color)
    with database(write=True) as (db, owner):
        workspace, doc_id = _check_target(db, owner, doc_id, target_id, workspace_id)
        snap = _capture_safety(db, owner, workspace, doc_id, tool="ink_add_annotation", summary=f"Add {style} annotation")
        annotation_id, timestamp = str(uuid4()), max(millis(), snap["createdAt"])
        result = {"annotation_id": annotation_id, "doc_id": doc_id, "target_id": target_id, "style": style,
                  "layerId": AI_LAYER, **_snapshot_ids(snap)}
        if style == "typed":
            note = _new_note(annotation_id, target_id, AI_LAYER, content, timestamp, **position.model_dump(),
                             width=width or 320, height=height or 120, fontSize=size or 16,
                             lineHeight=line_height or "paper", color=color)
            append_operations(db, owner, [make_operation(doc_id, "notes", annotation_id, timestamp, note)])
            return {**result, "note": note}
        if style == "shape":
            pen_width = 2 if stroke_width is None else stroke_width
            strokes = [_shape_vector(target_id, annotation_id, position, shape, color, pen_width, timestamp)]
        elif style == "neon" and points is not None:
            pen_width = stroke_width if stroke_width is not None else (size if size is not None else 4)
            if not isfinite(pen_width) or not 0 < pen_width <= 160:
                raise ValueError("The stroke width must be positive and at most 160")
            strokes = [_new_vector(target_id, annotation_id, [(point.x, point.y) for point in points], timestamp,
                                   kind="neon", color=color, width=pen_width)]
        else:
            pen = NoteStyle(size=24 if size is None else size, color=color, strokeWidth=stroke_width)
            strokes = _handwriting_strokes(target_id, content, position.x, position.y, pen, timestamp, annotation_id)
            if style == "neon":
                for stroke in strokes:
                    stroke["brush"].update(id="ink-neon", name="Neon", kind="neon")
        append_strokes(db, owner, doc_id, strokes, timestamp)
        return {**result, "bbox": _stroke_bounds(strokes), "strokeIds": [stroke["id"] for stroke in strokes]}


@validate_call(config=VALIDATION)
def ink_upsert_text_note(doc_id: Id | None = None, target_id: Id | None = None, content: str = "", note_id: Id | None = None,
                        x: Coordinate | None = None, y: Coordinate | None = None,
                        width: float | None = None, height: float | None = None, font_size: float | None = None,
                        line_height: float | Literal["paper"] | None = None, color: str | None = None,
                        layer_id: str = AI_LAYER, workspace_id: Id | None = None) -> dict:
    """Create a Markdown note or update an existing note and preserve its creation timestamp."""
    _check_content(content)
    _check_note_style(width, height, font_size, line_height, color)
    updates = {key: value for key, value in {"x": x, "y": y, "width": width, "height": height,
                                            "fontSize": font_size, "lineHeight": line_height, "color": color}.items()
               if value is not None}
    with database(write=True) as (db, owner):
        workspace, doc_id = _check_target(db, owner, doc_id, target_id, workspace_id)
        previous = latest_entity_operation(db, owner, "notes", note_id) if note_id is not None else None
        if previous and previous["documentId"] != doc_id:
            raise ValueError("The note ID belongs to another document")
        existing = previous.get("value") if previous and previous["action"] == "put" else None
        action = "updated" if existing is not None else "created"
        snap = _capture_safety(db, owner, workspace, doc_id, tool="ink_upsert_text_note", summary=f"{action.title()} text note")
        timestamp = max(millis(), snap["createdAt"])
        if previous:
            timestamp = max(timestamp, entity_timestamp(previous["timestamp"], existing or {}) + 1)
        if existing is not None:
            note = {**existing, **updates, "targetId": target_id, "content": content, "updatedAt": timestamp}
            if layer_id != AI_LAYER:
                note["layerId"] = layer_id
        else:
            note_id = note_id or str(uuid4())
            defaults = {"x": 40, "y": 40, "width": 340, "height": 140, "fontSize": 16,
                        "lineHeight": "paper", "color": INK_COLOR}
            note = _new_note(note_id, target_id, layer_id, content, timestamp, **(defaults | updates))
        append_operations(db, owner, [make_operation(doc_id, "notes", note_id, timestamp, note)])
    return {"action": action, "doc_id": doc_id, "target_id": target_id, "note": note, **_snapshot_ids(snap)}


@validate_call(config=VALIDATION)
def ink_add_highlight(doc_id: Id | None = None, target_id: Id | None = None, bbox: Box | None = None,
                      color: str = "#fde047", opacity: float = 0.35, text: str | None = None, layer_id: str = AI_LAYER,
                      workspace_id: Id | None = None) -> dict:
    """Write an editable highlighter stroke across a box and optionally attach its text."""
    if bbox is None:
        raise ValueError("bbox is required")
    _check_color(color)
    if not 0 <= opacity <= 1:
        raise ValueError("Highlight opacity must be between 0 and 1")
    with database(write=True) as (db, owner):
        workspace, doc_id = _check_target(db, owner, doc_id, target_id, workspace_id)
        snap = _capture_safety(db, owner, workspace, doc_id, tool="ink_add_highlight", summary="Add highlight")
        stroke_id, timestamp = str(uuid4()), max(millis(), snap["createdAt"])
        mid_y = (bbox.minY + bbox.maxY) / 2
        points = [{"x": x, "y": mid_y, "pressure": 0.5, "tiltX": 0, "tiltY": 0, "timestamp": timestamp}
                  for x in (bbox.minX, bbox.maxX)]
        brush = {"id": "ink-highlighter", "name": "Highlighter", "kind": "highlighter", "color": color,
                 "size": max(4.0, bbox.maxY - bbox.minY), "opacity": opacity, "smoothing": 0}
        stroke = {"id": stroke_id, "targetId": target_id, "layerId": layer_id, "brush": brush, "points": points,
                  "bbox": bbox.model_dump(), "cluster_id": None, "dirty": False, "createdAt": timestamp,
                  "updatedAt": timestamp}
        if text is not None:
            stroke["text"] = text
        append_strokes(db, owner, doc_id, [stroke], timestamp)
    return {"highlight_id": stroke_id, "doc_id": doc_id, "target_id": target_id, "layerId": layer_id,
            "bbox": stroke["bbox"], "color": color, "text": text, **_snapshot_ids(snap)}


def _translated_stroke(stroke, dx, dy):
    def point_at(point):
        return {**point, "x": point["x"] + dx, "y": point["y"] + dy}

    shift = (dx, dy, dx, dy)
    moved = {**stroke, "points": [point_at(point) for point in stroke["points"]],
             "bbox": as_bbox(stroke["bbox"][key] + delta for key, delta in zip(BOX_KEYS, shift))}
    if shape := stroke.get("snappedShape"):
        moved["snappedShape"] = {**shape, "points": [point_at(point) for point in shape["points"]]}
        if shape.get("center") is not None:
            moved["snappedShape"]["center"] = point_at(shape["center"])
    if shape := stroke.get("shape"):
        moved["shape"] = {**shape, "x1": shape["x1"] + dx, "y1": shape["y1"] + dy,
                          "x2": shape["x2"] + dx, "y2": shape["y2"] + dy}
    if (transcription := stroke.get("transcription")) and transcription.get("bbox"):
        moved["transcription"] = {**transcription, "bbox": as_bbox(
            transcription["bbox"][key] + delta for key, delta in zip(BOX_KEYS, shift))}
    return moved


@validate_call(config=VALIDATION)
def ink_manage_ai_layer(doc_id: Id | None = None, action: Literal["list", "move", "delete", "clear"] = "list",
                        target_id: Id | None = None, item_ids: list[Id] | None = None,
                        dx: Coordinate = 0.0, dy: Coordinate = 0.0, workspace_id: Id | None = None) -> dict:
    """List, move or remove AI-layer annotations by stroke ID, note ID or handwriting group ID."""
    requested_doc_id = doc_id
    item_ids = None if item_ids is None else set(item_ids)

    def matches(value):
        return item_ids is None or value["id"] in item_ids or value.get("aiAnnotationId") in item_ids

    with database(write=action != "list") as (db, owner):
        if target_id is not None:
            workspace, doc_id = _check_target(db, owner, doc_id, target_id, workspace_id)
            entries = live_entities(db, owner, ("strokes", "notes"), doc_id, full_strokes=True)
        else:
            workspace = _scope(db, owner, doc_id, workspace_id, allow_orphan=True)
            doc_id = requested_doc_id or workspace.id
            entries = workspace_entities(db, owner, workspace, ("strokes", "notes"), full_strokes=True)
        if item_ids and any(matches(value) and value.get("layerId") != AI_LAYER
                            for rows in entries.values() for _, _, value in rows):
            raise ValueError("Refused: cannot modify or delete user items outside the ai-notes layer")
        if action == "delete" and not item_ids:
            raise ValueError("Deleting annotations requires item_ids")
        if action == "move" and target_id is None and not item_ids:
            raise ValueError("Moving annotations requires item_ids or a target_id")
        selected = {key: [(member_id, op_timestamp, value) for member_id, op_timestamp, value in entries[key]
                          if value.get("layerId") == AI_LAYER and (target_id is None or value.get("targetId") == target_id)
                          and (action in {"clear", "list"} or matches(value))] for key in ("strokes", "notes")}
        if action == "list":
            strokes, notes = ([value for _, _, value in selected[key]] for key in ("strokes", "notes"))
            groups = defaultdict(list)
            for stroke in strokes:
                if annotation_id := stroke.get("aiAnnotationId"):
                    groups[(stroke["targetId"], annotation_id)].append(stroke)
            annotations = [{"annotation_id": annotation_id, "target_id": target, "bbox": _stroke_bounds(group),
                            "strokeIds": [stroke["id"] for stroke in group]}
                           for (target, annotation_id), group in sorted(groups.items())]
            return {"doc_id": doc_id, "target_id": target_id, "layerId": AI_LAYER, "strokes": strokes,
                    "notes": notes, "annotations": annotations}

        snap = _capture_safety(db, owner, workspace, doc_id, tool="ink_manage_ai_layer", summary=f"{action.title()} AI items")
        timestamp = max(millis(), snap["createdAt"])
        operations = []
        for collection, rows in selected.items():
            for member_id, op_timestamp, value in rows:
                updated_at = max(timestamp, entity_timestamp(op_timestamp, value) + 1)
                updated = None
                if action == "move":
                    updated = (_translated_stroke(value, dx, dy) if collection == "strokes" else
                               {**value, "x": value["x"] + dx, "y": value["y"] + dy})
                    updated["updatedAt"] = updated_at
                operations.append(make_operation(member_id, collection, value["id"], updated_at, updated))
        append_operations(db, owner, operations)
    return {"doc_id": doc_id, "action": action, **_snapshot_ids(snap),
            "affected_stroke_ids": [value["id"] for _, _, value in selected["strokes"]],
            "affected_note_ids": [value["id"] for _, _, value in selected["notes"]]}


def _workspace_snapshot_rows(db, owner, workspace, limit):
    snapshots = list_workspace_snapshots(db, owner, workspace, limit)
    for member_id in workspace.doc_ids:
        snapshots.extend(list_snapshots(db, owner, member_id, limit))
    return sorted(snapshots, key=lambda row: (row["createdAt"], row["id"]), reverse=True)[:limit]


@validate_call(config=VALIDATION)
def ink_list_snapshots(doc_id: Id | None = None, limit: int = 20, workspace_id: Id | None = None) -> dict:
    """List native workspace and legacy document snapshot summaries, newest first."""
    if limit < 0:
        raise ValueError("Snapshot limit must be non-negative")
    with database() as (db, owner):
        workspace = _scope(db, owner, doc_id, workspace_id, allow_orphan=True)
        return {"doc_id": doc_id or workspace.id, "workspace_id": workspace.id,
                "snapshots": _workspace_snapshot_rows(db, owner, workspace, limit)}


def _attachments(db, owner, document, rows):
    source_hash = document.get("sourceSha256")
    attachments = []
    source = read_blob(db, owner, source_hash)
    if source is not None:
        extension, mime_type = ("pdf", "application/pdf") if document.get("kind") == "pdf" else (
            "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        attachments.append({"path": f"attachments/source.{extension}", "mimeType": mime_type,
                            "data_base64": b64encode(source).decode("ascii")})
    extensions = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}
    for index, row in enumerate(rows, 1):
        header, _, payload = row.get("imageDataUrl", "").partition(",")
        mime_type = header.removeprefix("data:").removesuffix(";base64")
        if not (header == f"data:{mime_type};base64" and mime_type in extensions and payload):
            digest = row.get("imageSha256") or row.get("imageBlobHash")
            contents = read_blob(db, owner, digest) if isinstance(digest, str) else None
            mime_type = row.get("imageMime") if row.get("imageMime") in extensions else None
            if contents is not None and mime_type:
                payload = b64encode(contents).decode("ascii")
        if mime_type in extensions and payload:
            payload = payload if isinstance(payload, str) else b64encode(payload).decode("ascii")
            attachments.append({"path": f"attachments/image-{index}.{extensions[mime_type]}", "mimeType": mime_type,
                                "data_base64": payload, "targetId": row.get("targetId"), "entityId": row.get("id")})
    return attachments




def _export_filter(selector, timezone):
    if selector is None:
        return {"type": "all"}, lambda target_id, timestamp: True
    if isinstance(selector, str):
        selector = selector.strip()
        if PAGE_PATTERN.fullmatch(selector):
            ranges = []
            for part in selector.split(","):
                low, _, high = part.partition("-")
                ranges.append((int(low), int(high or low)))
        else:
            start, end = parse_time_range(selector, timezone)
            return {"type": "date", "start_ms": start, "end_ms": end, "timezone": timezone}, (
                lambda target_id, timestamp: start <= timestamp <= end)
    elif selector and isinstance(selector[0], str):
        targets = set(selector)
        for target_id in targets:
            document_id_for_target(target_id)
        return {"type": "targets", "target_ids": sorted(targets)}, lambda target_id, timestamp: target_id in targets
    else:
        ranges = [(page, page) for page in sorted(set(selector))]
    if any(low < 1 or high < low for low, high in ranges):
        raise ValueError("Page selectors must contain positive page numbers and ascending ranges")

    def includes(target_id, timestamp):
        page = parse_target_page(target_id) if target_id else None
        return page is not None and any(low <= page <= high for low, high in ranges)

    return {"type": "pages", "ranges": [list(pair) for pair in ranges]}, includes


_BASE64_IMAGE_DATA = r"data:image/[\w.+-]+(?:;[^\s;,]+)*;base64,[A-Za-z0-9+/=_%-]+"
_BASE64_IMAGE_URL = re.compile(_BASE64_IMAGE_DATA, re.IGNORECASE)
_MARKDOWN_BASE64_IMAGE = re.compile(
    rf"!\[([^\]\n]*)\]\(\s*(?:<{_BASE64_IMAGE_DATA}>|{_BASE64_IMAGE_DATA})\s*\)", re.IGNORECASE,
)


def _image_placeholder(page=None):
    if page is not None:
        return f"[摘录卡片 P.{page} · 可用 ink_render_page_overview 查看原图]"
    return "[嵌入图片 · 可用 ink_render_page_overview 查看原图]"


def _export_page_hint(value):
    if not isinstance(value, dict):
        return None
    for key in ("sourcePage", "pageNumber", "page"):
        candidate = value.get(key)
        if type(candidate) is int and candidate > 0:
            return candidate
    for key in ("targetId", "target_id"):
        target_id = value.get(key)
        if isinstance(target_id, str):
            page = parse_target_page(target_id)
            if page is not None:
                return page
    return None


def _strip_base64_images(value, page=None):
    """Replace inline image data URLs while preserving all other export data."""
    if isinstance(value, str):
        replacement = _image_placeholder(page)
        value = _MARKDOWN_BASE64_IMAGE.sub(replacement, value)
        return _BASE64_IMAGE_URL.sub(replacement, value)
    if isinstance(value, list):
        return [_strip_base64_images(item, page) for item in value]
    if isinstance(value, tuple):
        return tuple(_strip_base64_images(item, page) for item in value)
    if isinstance(value, dict):
        item_page = _export_page_hint(value) or page
        return {key: _strip_base64_images(item, item_page) for key, item in value.items()}
    return value


@validate_call(config=VALIDATION)
def ink_export_markdown(doc_id: Id | None = None, date_or_pages: DateOrPages = None,
                        include_transcriptions: bool = True, include_attachments: bool = False,
                        timezone: str = DEFAULT_TIMEZONE, workspace_id: Id | None = None,
                        include_base64_images: bool = False) -> dict:
    """Export workspace Markdown, structured annotations and optional attachments with a date or page filter."""
    filter_info, includes = _export_filter(date_or_pages, timezone)
    with database() as (db, owner):
        workspace = _scope(db, owner, doc_id, workspace_id)
        document = workspace.root
        rows = workspace_entities(db, owner, workspace, CONTENT_COLLECTIONS)
        matching = {key: [row for row in rows[key] if includes(row[2].get("targetId"), entity_timestamp(row[1], row[2]))]
                    for key in CONTENT_COLLECTIONS}
        notes = sorted((note for _, _, note in matching["notes"]), key=lambda note: (note["targetId"], note.get("y", 0)))
        highlights = [{key: value for key, value in stroke.items() if key != "_has_points"}
                      for stroke in _visual_strokes(matching["strokes"]) if stroke.get("brush", {}).get("kind") == "highlighter"]
        clips = sorted((clip for _, _, clip in matching["clips"]), key=lambda clip: (clip["targetId"], clip["id"]))
        images = sorted((value for _, _, value in matching["images"]), key=lambda image: (image["targetId"], image["id"]))
        links = [_link_summary(workspace, link) for stamp, link in _workspace_links(db, owner, workspace)
                 if any(includes(link[end]["targetId"], entity_timestamp(stamp, link)) for end in ("from", "to"))]
        attachments = []
        if include_attachments:
            for index, (member_id, member) in enumerate(workspace.documents.items(), 1):
                resource = next((item for item in workspace.resources if item.get("docId") == member_id), {})
                if not member.get("sourceSha256") and resource.get("blobHash"):
                    member = {**member, "sourceSha256": resource["blobHash"]}
                parts = _attachments(db, owner, member, sorted(
                    (item for item in (*clips, *images) if document_id_for_target(item["targetId"]) == member_id),
                    key=lambda item: item["id"]))
                if workspace.is_study:
                    for part in parts:
                        part["path"] = f"attachments/resource-{index}/{part['path'].split('/', 1)[1]}"
                        part["docId"] = member_id
                attachments.extend(parts)
        transcriptions = []
        if include_transcriptions:
            for cluster in _clusters(db, owner, workspace):
                if ((transcription := cluster.transcription()) and includes(cluster.target_id, transcription["updatedAt"])):
                    transcriptions.append({"target_id": cluster.target_id, **deepcopy(transcription)})

    title = document.get("title", workspace.id)
    if not include_base64_images:
        title, notes, images, links, highlights, clips, transcriptions = _strip_base64_images(
            (title, notes, images, links, highlights, clips, transcriptions))
    markdown = [f"# {' '.join(title.splitlines())}"]
    if highlights:
        markdown.extend(["## Highlights", "\n".join(
            f'- {stroke["targetId"]}: {stroke.get("text") or str(stroke["bbox"])}' for stroke in highlights)])
    if notes:
        markdown.append("## Notes")
        for note in notes:
            markdown.extend([f'### {note["targetId"]}', note.get("content", "")])
    if clips:
        markdown.extend(["## Clips", "\n".join(
            f'- {clip["targetId"]}: {clip.get("sourceDocId", "Source document")}, page {clip.get("sourcePage", "?")}'
            for clip in clips)])
    if links:
        markdown.extend(["## Spatial links", "\n".join(
            f'- {link.get("label") or link["id"]}: {link["from"]["targetId"]} <-> {link["to"]["targetId"]}' for link in links)])
    if transcriptions:
        markdown.append("## Handwriting")
        for item in transcriptions:
            markdown.extend([f'### {item["target_id"]} ({item["source"]})', item["text"]])
            if item.get("latex"):
                markdown.append(f'$$\n{item["latex"]}\n$$')
    if attachments:
        markdown.extend(["## Attachments", "\n".join(f'- [{part["path"]}]({part["path"]})' for part in attachments)])
    return {"doc_id": doc_id or workspace.id, "workspace_id": workspace.id, "title": title,
            "markdown": "\n\n".join(markdown) + "\n", "notes": notes, "images": images, "spatialLinks": links,
            "highlights": highlights, "clips": clips, "transcriptions": transcriptions, "attachments": attachments,
            "filter": filter_info}




def _tool_entries(functions):
    return {function.__name__: (function, create_model(function.__name__, **{
        "__base__": ToolArguments,
        **{name: (parameter.annotation, ... if parameter.default == Parameter.empty else parameter.default)
           for name, parameter in signature(function).parameters.items()},
    })) for function in functions}


READ_TOOLS = (query_elements, query_spatial, anchor_to, extract_content, workspace_overview,
              query_permissions)
TOOLS = _tool_entries((manage_folder, manage_workspace, manage_document, manage_share,
                       query_elements, mutate_elements, batch_edit, query_spatial, anchor_to,
                       manage_layers, manage_annotations, manage_links, extract_content, import_content,
                       workspace_overview, manage_snapshots, revert_batch, query_permissions))
READ_ONLY_TOOLS = frozenset(function.__name__ for function in READ_TOOLS)
PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")


class RpcError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def tool_error(exc):
    detail = {"error": type(exc).__name__, "message": str(exc)}
    if isinstance(exc, ConflictError):
        detail.update(status=409, entityId=exc.entity_id, yourBase=exc.your_base,
                      currentCursor=exc.current_cursor, conflictingAuthor=exc.conflicting_author)
    elif isinstance(exc, PermissionDeniedError):
        detail.update(status=403)
    else:
        detail.update(status=422)
    return {"isError": True, "structuredContent": detail,
            "content": [{"type": "text", "text": json.dumps(detail, ensure_ascii=False)}]}


def dispatch(method, params):
    if method == "initialize":
        version = params.get("protocolVersion")
        if not isinstance(version, str):
            raise RpcError(-32602, "initialize requires a protocolVersion")
        return {"protocolVersion": version if version in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
                "capabilities": {"tools": {}}, "serverInfo": {"name": "inkos", "version": "2.0.0"}}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [{"name": name, "description": function.__doc__, "inputSchema": model.model_json_schema(),
                           "annotations": {"readOnlyHint": name in READ_ONLY_TOOLS, "destructiveHint": False}}
                          for name, (function, model) in TOOLS.items()]}
    if method == "tools/call":
        name = params.get("name")
        entry = TOOLS.get(name) if isinstance(name, str) else None
        if entry is None:
            raise RpcError(-32602, "Unknown tool")
        function, model = entry
        try:
            arguments = model.model_validate(params.get("arguments", {}))
        except ValidationError as exc:
            raise RpcError(-32602, "Invalid tool arguments") from exc
        try:
            result = function(**dict(arguments))
        except (PermissionDeniedError, ValueError) as exc:
            return tool_error(exc)
        except Exception:
            logging.exception("InkOS tool failed: %s", name)
            return {"isError": True, "content": [{"type": "text", "text": "InkOS tool failed. Check server stderr."}]}
        text = {key: value for key, value in result.items() if key != "png_base64"}
        content = [{"type": "text", "text": json.dumps(text, ensure_ascii=False)}]
        if "png_base64" in result:
            content.append({"type": "image", "mimeType": "image/png", "data": result["png_base64"]})
        return {"content": content, "structuredContent": result}
    raise RpcError(-32601, "Method not found")


def rpc_error(request_id, code, message):
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def handle_rpc(request):
    if not isinstance(request, dict) or request.get("jsonrpc") != "2.0" or not isinstance(request.get("method"), str):
        return rpc_error(None, -32600, "Invalid request")
    if "id" not in request:
        return None
    request_id = request["id"]
    if type(request_id) not in (str, int):
        return rpc_error(None, -32600, "Invalid request ID")
    params = request.get("params", {})
    if not isinstance(params, dict):
        return rpc_error(request_id, -32602, "Invalid parameters")
    try:
        result = dispatch(request["method"], params)
    except RpcError as exc:
        return rpc_error(request_id, exc.code, str(exc))
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def serve(stdin, stdout):
    for line in stdin:
        try:
            request = json.loads(line)
        except ValueError:
            response = rpc_error(None, -32700, "Parse error")
        else:
            response = handle_rpc(request)
        if response is not None:
            stdout.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n")
            stdout.flush()


if __name__ == "__main__":
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    serve(sys.stdin, sys.stdout)
