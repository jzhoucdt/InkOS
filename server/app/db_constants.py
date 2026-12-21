"""Shared persistence constants used across database and collaboration storage modules."""

SHARE_ANNOTATIONS = ("strokes", "notes", "clips", "images", "docRefs", "pageFrames", "spatialLinks")

_SNAPSHOT_METADATA = (
    "doc_id, id, created_at, kind, label, storage_path, byte_size, summary, head_cursor, "
    "ops_namespace, storage_backend, storage_key, checksum_sha256, canvas_private"
)
