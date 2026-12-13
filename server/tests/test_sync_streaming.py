from itertools import islice
import json
from unittest.mock import Mock, call

from server.app import db


def test_postgres_sync_fetch_stops_at_byte_budget(tmp_path, monkeypatch):
    database = db.Database("postgresql://unused", snapshot_dir=tmp_path)
    connection = Mock()
    cursor = connection.cursor.return_value
    monkeypatch.setattr(database, "_connect", lambda: connection)

    # The first row exceeds the default budget only after UTF-8 encoding.
    operation = {"collection": "notes", "value": {"content": "\N{EURO SIGN}" * 666_667}}
    payload = json.dumps(operation, ensure_ascii=False)
    rows = iter([
        {"cursor": 1, "payload": payload},
        *({"cursor": index, "payload": '{"collection":"notes"}'} for index in range(2, 1002)),
    ])
    cursor.fetchmany.side_effect = lambda size: list(islice(rows, size))

    operations, has_more = database.read_operations("owner", 0, 1000)

    assert operations == [{**operation, "cursor": 1}]
    assert has_more is True
    connection.cursor.assert_called_once()
    assert connection.cursor.call_args.kwargs["name"]
    connection.execute.assert_not_called()
    cursor.execute.assert_called_once_with(
        "SELECT cursor, payload FROM operations WHERE owner = %s AND cursor > %s ORDER BY cursor LIMIT %s",
        ("owner", 0, 1001),
    )
    cursor.fetchall.assert_not_called()
    cursor.fetchmany.assert_called_once_with(db._SYNC_READ_BATCH_SIZE)
    assert connection.mock_calls[-3:] == [call.cursor().close(), call.commit(), call.close()]


def test_sync_pages_across_fetch_batches_and_both_limits(tmp_path, monkeypatch):
    database = db.Database(f"sqlite:///{tmp_path / 'sync.sqlite3'}")
    database.initialize()
    monkeypatch.setattr(db, "_SYNC_READ_BATCH_SIZE", 2)

    legacy = {"collection": "strokes", "value": {"transcription": {"text": "kept"}}}
    notes = [{"collection": "notes", "value": {"content": text}} for text in "abcd"]
    operations = [legacy, *notes]
    cursors = [5, 11, 20, 42, 45]

    def compact(op):
        return json.dumps(op, separators=(",", ":"))

    budget = len(compact(legacy)) + len(compact(notes[0]))
    legacy_stored = {
        **legacy,
        "value": {"transcription": {"text": "kept", "strokeIds": ["x" * budget]}},
    }
    with database.transaction(write=True) as run:
        for cursor, operation in zip(cursors, [legacy_stored, *notes], strict=True):
            run("INSERT INTO operations VALUES (?, ?, ?, ?)", (cursor, "owner", str(cursor), compact(operation)))

    expected = [{**op, "cursor": cursor} for cursor, op in zip(cursors, operations, strict=True)]
    first, has_more = database.read_operations("owner", 0, 3, max_bytes=budget)
    assert (first, has_more) == (expected[:2], True)
    second, has_more = database.read_operations("owner", first[-1]["cursor"], 2, max_bytes=None)
    assert (second, has_more) == (expected[2:4], True)
    third, has_more = database.read_operations("owner", second[-1]["cursor"], 2, max_bytes=budget)
    assert (third, has_more) == (expected[4:], False)
    assert database.read_operations("owner", third[-1]["cursor"], 2, max_bytes=budget) == ([], False)
