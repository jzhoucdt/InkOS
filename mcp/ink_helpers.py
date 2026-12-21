"""Shared MCP helper functions, schemas, and rendering utilities."""

from collections import defaultdict
from contextlib import contextmanager
from copy import deepcopy
from datetime import date, datetime, time, timedelta, timezone as utc_timezone
import re
from typing import Annotated, Literal
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, model_validator, validate_call

from .ink_render import open_pdf_page, overview_extent, pdf_page_size, render
from .ink_store import (
    BOX_KEYS, _document_records, as_bbox, blob_available, cached_clusters, database,
    document_id_for_target, find_cluster, list_workspace_snapshots, list_workspaces,
    live_entities, paper_for_target, parse_target_page, pdf_source_for_target, read_blob,
    render_strokes, resolve_workspace, target_category, workspace_for_target,
)


Id = Annotated[str, Field(min_length=1, max_length=512)]
Coordinate = Annotated[float, Field(allow_inf_nan=False)]
VALIDATION = ConfigDict(extra="forbid", strict=True)
Since = str | int | None
DEFAULT_TIMEZONE = "Asia/Shanghai"
AI_LAYER = "ai-notes"
DATE_PATTERN = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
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


def _visual_strokes(rows):
    return sorted((stroke for _, _, stroke in rows if (stroke.get("points") or stroke.get("_has_points")) and
                   all(key in (stroke.get("bbox") or {}) for key in BOX_KEYS)),
                  key=lambda stroke: (stroke.get("createdAt", 0), stroke["id"]))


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
