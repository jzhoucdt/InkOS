"""Spatial planning reads the same winners and version as element queries."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, PositiveFloat

from ..ink_store import as_bbox, cached_clusters
from .common import Box, Canvas, Id, ai_layer, session


class Size(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    width: PositiveFloat
    height: PositiveFloat


def _resolve_cluster(canvas, ref):
    # The preview assigns IDs to connected handwriting even before a client
    # persists cluster_id. Resolve those using the same grouping algorithm.
    key = ref.get("clusterId") if isinstance(ref, dict) else ref
    if isinstance(key, str) and key.startswith(("ocr:", "ink:")):
        for cluster in cached_clusters(canvas.store, canvas.owner):
            if cluster.cluster_id == key and cluster.target_id == canvas.target:
                return as_bbox(cluster.bbox)
    return ref


def query_spatial(canvasTargetId: Id, operation: Literal["occupied_rects", "find_free_rect"],
                  bbox: Box | None = None, includeKinds: list[str] | None = None,
                  includeLayers: list[str] | None = None, size: Size | None = None,
                  near: Box | str | None = None, strategy: Literal["closest", "bottom", "right", "margin"] = "closest",
                  margin: float = 16, excludeLayers: list[str] | None = None,
                  reserveRects: list[Box] | None = None) -> dict:
    """List occupied rectangles or plan a free size {width,height}. Reserve prior recommendations in reserveRects."""
    with session() as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId)
        index = canvas.index()
        if operation == "occupied_rects":
            return index.occupied_rects(canvasTargetId, bbox, includeKinds, includeLayers)
        if size is None:
            raise ValueError("find_free_rect requires size")
        result = index.find_free_rect(canvasTargetId, size.width, size.height, _resolve_cluster(canvas, near), strategy, margin,
                                      excludeLayers, reserveRects)
        return {**result, "cursor": canvas.cursor, "coordinateSystem": index.coordinate_system}


def anchor_to(canvasTargetId: Id, targetRef: Id | dict,
              placement: Literal["right", "below", "above", "left", "margin-right", "margin-left"],
              size: Size, gap: float = 16, cascade: bool = False, layerId: Id | None = None) -> dict:
    """Plan a placement by element, cluster or pdfRegion:page:x1,y1,x2,y2. Commit proposed moves with batch_edit."""
    with session() as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId)
        ref = _resolve_cluster(canvas, targetRef)
        result = canvas.index().anchor_to(canvasTargetId, ref, placement, size.width, size.height, gap,
                                          cascade, layerId or ai_layer(store))
        return {**result, "cursor": canvas.cursor}
