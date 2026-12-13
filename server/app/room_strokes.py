"""Wire-only d1 stroke deltas. The operation log always contains normal point arrays."""

import json
import math


# Keep in sync with src/sync/collabStrokeCodec.ts.
_FIELDS = ("x", "y", "pressure", "tiltX", "tiltY", "timestamp")
_SCALES = (100, 100, 1000, 10, 10, 10)
_SAFE_INTEGER = 2**53 - 1
_STROKE_FRAME_BUDGET = 65_536 - 512


def _stroke_points(op):
    if op.get("collection") == "strokes" and op.get("action") == "put" and isinstance(op.get("value"), dict):
        return op["value"].get("points")
    return None


def _with_points(op, points):
    return {**op, "value": {**op["value"], "points": points}}


def decode_room_stroke(op):
    wire = _stroke_points(op)
    if wire is None or isinstance(wire, list):
        return op
    deltas = wire.get("d1") if isinstance(wire, dict) else None
    if not isinstance(deltas, list) or not deltas or len(deltas) % len(_FIELDS):
        raise ValueError("Malformed d1 stroke")
    previous = [0] * len(_FIELDS)
    points = []
    for offset in range(0, len(deltas), len(_FIELDS)):
        point = {}
        for column, field in enumerate(_FIELDS):
            delta = deltas[offset + column]
            if delta is None and column >= 2:
                continue
            if type(delta) is not int or abs(delta) > _SAFE_INTEGER:
                raise ValueError("Invalid stroke delta")
            previous[column] += delta
            if abs(previous[column]) > _SAFE_INTEGER:
                raise ValueError("Stroke sample out of range")
            point[field] = previous[column] / _SCALES[column]
        points.append(point)
    return _with_points(op, points)


def _encode_deltas(points, stride):
    previous = [0] * len(_FIELDS)
    deltas = []
    for index in range(0, len(points) - 1 + stride, stride):
        point = points[min(index, len(points) - 1)]
        if not isinstance(point, dict):
            return None
        for column, field in enumerate(_FIELDS):
            sample = point.get(field)
            if sample is None and column >= 2:
                deltas.append(None)
                continue
            if type(sample) not in (int, float) or not abs(sample) <= _SAFE_INTEGER:
                return None
            scaled = sample * _SCALES[column]
            # JS Math.round resolves half-way cases towards positive infinity.
            lower = math.floor(scaled)
            current = lower + (scaled - lower >= 0.5)
            delta = current - previous[column]
            if max(abs(current), abs(delta)) > _SAFE_INTEGER:
                return None
            deltas.append(delta)
            previous[column] = current
    return deltas


def encode_room_stroke(op):
    points = _stroke_points(op)
    if not isinstance(points, list) or not points:
        return op
    stride = math.ceil(len(points) / 5500)
    while True:
        deltas = _encode_deltas(points, stride)
        if not deltas:
            return op
        encoded = _with_points(op, {"d1": deltas})
        frame = json.dumps({"type": "op", "op": encoded}, separators=(",", ":"), ensure_ascii=False)
        if len(frame.encode("utf-8")) <= _STROKE_FRAME_BUDGET:
            return encoded
        if stride >= len(points) - 1:
            return op
        stride *= 2


def legacy_room_stroke(op):
    """Give pre-d1 peers a frame-sized array without changing stored samples."""
    decoded = decode_room_stroke(op)
    if decoded is op:
        return op
    points = _stroke_points(decoded)
    stride = 1
    while True:
        sampled = points[:-1:stride] + points[-1:]
        legacy = _with_points(op, sampled)
        if len(json.dumps(legacy, separators=(",", ":"), ensure_ascii=False).encode()) <= _STROKE_FRAME_BUDGET:
            return legacy
        if stride >= len(points) - 1:
            return legacy
        stride *= 2


def is_room_stroke_retry(existing, incoming):
    """An owner's full-precision HTTP retry may race the quantized WebSocket write."""
    if not isinstance(_stroke_points(existing), list) or not isinstance(_stroke_points(incoming), list):
        return False
    if _with_points(existing, None) != _with_points(incoming, None):
        return False
    return (
        decode_room_stroke(encode_room_stroke(incoming)) == existing
        or decode_room_stroke(encode_room_stroke(existing)) == incoming
    )
