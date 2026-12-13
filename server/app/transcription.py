"""Normalize legacy stroke transcriptions before persisting them."""

from collections.abc import Iterable
from typing import Any


def stroke_fingerprint(stroke_ids: Iterable[str]) -> tuple[int, str]:
    """Match the stroke ID fingerprint in src/engine/transcriptionFingerprint.ts."""
    # Big-endian UTF-16 compares in JavaScript's default string sort order.
    ids = {stroke_id.encode("utf-16-be", "surrogatepass") for stroke_id in stroke_ids}
    joined = b"\0\0".join(sorted(ids))
    # TextEncoder replaces unpaired surrogates with U+FFFD before UTF-8 encoding.
    data = joined.decode("utf-16-be", "replace").encode("utf-8")
    first = 0x811C9DC5
    second = 0x9E3779B1
    for byte in data:
        first = ((first ^ byte) * 0x01000193) & 0xFFFFFFFF
        second = ((second ^ byte) * 0x01000193) & 0xFFFFFFFF
    return len(ids), f"{first:08x}{second:08x}"


def normalize_operation_transcription(op: dict[str, Any]) -> dict[str, Any]:
    """Replace legacy membership on stroke puts without mutating the input."""
    if op.get("collection") != "strokes" or op.get("action") != "put":
        return op
    value = op.get("value")
    if not isinstance(value, dict):
        return op
    transcription = value.get("transcription")
    if not isinstance(transcription, dict) or not isinstance(transcription.get("strokeIds"), list):
        return op

    normalized = transcription.copy()
    stroke_ids = normalized.pop("strokeIds")
    if "strokeCount" not in normalized or "strokeHash" not in normalized:
        # Only strings are stroke IDs. Older payloads may have unvalidated entries.
        count, fingerprint = stroke_fingerprint(stroke_id for stroke_id in stroke_ids if isinstance(stroke_id, str))
        normalized.setdefault("strokeCount", count)
        normalized.setdefault("strokeHash", fingerprint)
    return {**op, "value": {**value, "transcription": normalized}}
