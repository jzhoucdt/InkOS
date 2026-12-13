import json
import unittest

from server.app.room_strokes import decode_room_stroke, encode_room_stroke, is_room_stroke_retry, legacy_room_stroke


def stroke(points):
    return {"collection": "strokes", "action": "put", "value": {"id": "stroke", "points": points}}


class RoomStrokeCodecTests(unittest.TestCase):
    def test_wire_matches_client_and_legacy_arrays_pass_through(self):
        op = stroke([{"x": -1.23, "y": 2.5, "pressure": 0, "timestamp": 100}, {"x": 3, "y": 4, "tiltX": -5}])
        wire = stroke({"d1": [-123, 250, 0, None, None, 1000, 423, 150, None, -50, None, None]})
        self.assertEqual(encode_room_stroke(op), wire)
        self.assertEqual(decode_room_stroke(wire), op)
        self.assertIs(decode_room_stroke(op), op)

    def test_invalid_deltas_are_rejected_before_persistence(self):
        for values in ([], [1, 2], [None] * 6, [0, 1, 2, 3, 4, "5"], [2**53] * 6, [True] * 6):
            with self.assertRaises(ValueError):
                decode_room_stroke(stroke({"d1": values}))

    def test_replay_and_owner_http_retry_preserve_identity_and_endpoints(self):
        original = stroke([{"x": index + .234, "y": -index} for index in range(80_000)])
        wire = encode_room_stroke(original)
        broadcast = {"type": "op", "clientId": "p" * 128, "op": {**wire, "cursor": 2**63 - 1}}
        self.assertLess(len(json.dumps(broadcast, separators=(",", ":")).encode()), 65_536)
        stored = decode_room_stroke(wire)
        legacy = legacy_room_stroke(wire)
        self.assertLess(len(json.dumps(legacy, separators=(",", ":")).encode()), 65_536)
        self.assertEqual(legacy["value"]["points"][-1], stored["value"]["points"][-1])
        self.assertEqual(stored["value"]["points"][0]["x"], .23)
        self.assertEqual(stored["value"]["points"][-1]["x"], 79999.23)
        self.assertTrue(is_room_stroke_retry(stored, original))
        self.assertTrue(is_room_stroke_retry(original, stored))
        self.assertFalse(is_room_stroke_retry(stored, {**original, "timestamp": 10}))
        original["value"]["points"][0]["x"] += 1
        self.assertFalse(is_room_stroke_retry(stored, original))
