"""Versioned compact stroke point codec shared by server-side consumers."""

from __future__ import annotations

import math
from typing import Any


def _quantize(value: Any, scale: int, default: float | int = 0) -> int:
    if value is None:
        value = default
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError("Stroke sample must be a finite number")
    return math.floor(value * scale + 0.5)


def encode_compact_points(points: list[dict[str, Any]]) -> dict[str, Any]:
    """Encode point dictionaries into the v1 delta schema."""
    if not isinstance(points, list) or not points:
        raise ValueError("Stroke points must be a non-empty list")

    quantized: list[tuple[int, int, int, int, int, int]] = []
    for point in points:
        if not isinstance(point, dict):
            raise ValueError("Stroke point must be an object")
        if "x" not in point or "y" not in point:
            raise ValueError("Stroke points require x and y coordinates")
        quantized.append((
            _quantize(point.get("x"), 100),
            _quantize(point.get("y"), 100),
            _quantize(point.get("pressure"), 1000, 0.5),
            _quantize(point.get("timestamp"), 1),
            _quantize(point.get("tiltX"), 10),
            _quantize(point.get("tiltY"), 10),
        ))

    x0, y0, _, t0, _, _ = quantized[0]
    deltas: list[int] = []
    previous_x, previous_y, previous_t = x0, y0, t0
    for x, y, pressure, timestamp, _, _ in quantized:
        deltas.extend((x - previous_x, y - previous_y, pressure, timestamp - previous_t))
        previous_x, previous_y, previous_t = x, y, timestamp

    compact: dict[str, Any] = {"v": 1, "x0": x0, "y0": y0, "t0": t0, "d": deltas}
    if any(tilt_x or tilt_y for _, _, _, _, tilt_x, tilt_y in quantized):
        compact["tilt"] = [sample for point in quantized for sample in point[4:6]]
    return compact


def decode_compact_points(compact: dict[str, Any]) -> list[dict[str, Any]]:
    """Decode compact v1 points into the canonical point dictionary shape."""
    if not isinstance(compact, dict) or compact.get("v") != 1:
        raise ValueError("Unsupported compact stroke version")
    deltas = compact.get("d")
    if not isinstance(deltas, list) or not deltas or len(deltas) % 4:
        raise ValueError("Malformed compact stroke deltas")
    if any(type(value) is not int for value in deltas):
        raise ValueError("Compact stroke deltas must be integers")
    tilt = compact.get("tilt")
    if tilt is not None and (not isinstance(tilt, list) or len(tilt) != len(deltas) // 2
                             or any(type(value) is not int for value in tilt)):
        raise ValueError("Malformed compact stroke tilt")
    for name in ("x0", "y0", "t0"):
        if type(compact.get(name)) is not int:
            raise ValueError(f"Compact stroke {name} must be an integer")

    x, y, timestamp = compact["x0"], compact["y0"], compact["t0"]
    points = []
    for index in range(0, len(deltas), 4):
        dx, dy, pressure, dt = deltas[index:index + 4]
        x += dx
        y += dy
        timestamp += dt
        point_index = index // 4
        points.append({
            "x": x / 100,
            "y": y / 100,
            "pressure": pressure / 1000,
            "tiltX": tilt[point_index * 2] / 10 if tilt is not None else 0,
            "tiltY": tilt[point_index * 2 + 1] / 10 if tilt is not None else 0,
            "timestamp": timestamp,
        })
    return points


def compact_stroke_value(value: dict[str, Any]) -> dict[str, Any]:
    """Return a compact copy of a stroke value when it contains raw points."""
    if not isinstance(value, dict):
        return value
    points = value.get("points")
    if not isinstance(points, list) or not points or "compactPoints" in value:
        return value
    try:
        encoded = encode_compact_points(points)
    except (TypeError, ValueError, OverflowError):
        # Older logs may contain malformed or partially migrated point arrays.
        # Keep those payloads readable and lossless instead of rejecting the op.
        return value
    compact = {key: item for key, item in value.items() if key != "points"}
    compact["compactPoints"] = encoded
    return compact


def expand_stroke_value(value: dict[str, Any]) -> dict[str, Any]:
    """Expand compact points, or legacy d1 points, while retaining input fields."""
    if not isinstance(value, dict):
        return value
    compact = value.get("compactPoints")
    if compact is not None:
        return {**value, "points": decode_compact_points(compact)}
    points = value.get("points")
    if isinstance(points, dict) and isinstance(points.get("d1"), list):
        deltas = points["d1"]
        if len(deltas) % 6:
            raise ValueError("Malformed legacy d1 stroke")
        previous = [0] * 6
        expanded = []
        fields = ("x", "y", "pressure", "tiltX", "tiltY", "timestamp")
        scales = (100, 100, 1000, 10, 10, 10)
        for offset in range(0, len(deltas), 6):
            point = {}
            for column, field in enumerate(fields):
                delta = deltas[offset + column]
                if delta is None and column >= 2:
                    continue
                if type(delta) is not int:
                    raise ValueError("Malformed legacy d1 stroke")
                previous[column] += delta
                point[field] = previous[column] / scales[column]
            expanded.append(point)
        return {**value, "points": expanded}
    return value
