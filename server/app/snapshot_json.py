"""Span-based JSON scanning for large legacy document snapshot uploads."""

import codecs
import json
import mmap
import os
import re
from shutil import copyfileobj

CHUNK_SIZE = 256 * 1024
# A JSON string has either plain UTF-8 or valid escapes, including paired surrogates.
_STRING_SPECIAL = re.compile(rb'["\\\x00-\x1f]')
_ESCAPE = re.compile(
    rb'["\\/bfnrt]|u(?:[0-9a-ce-fA-CE-F][0-9a-fA-F]{3}|[dD][0-7][0-9a-fA-F]{2}'
    rb'|[dD][89a-bA-B][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2})'
)
_WHITESPACE = re.compile(rb"[ \t\r\n]*")
_SCALAR = re.compile(rb'true|false|null|-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?')


def copy_span(source, output, start, end):
    source.seek(start)
    while start < end:
        chunk = source.read(min(CHUNK_SIZE, end - start))
        if not chunk:
            raise OSError("Snapshot JSON file ended unexpectedly")
        output.write(chunk)
        start += len(chunk)


def _skip_string(data, index):
    while match := _STRING_SPECIAL.search(data, index + 1):
        index = match.start()
        if data[index] == 34:
            return index + 1
        escape = _ESCAPE.match(data, index + 1) if data[index] == 92 else None
        if escape is None:
            raise ValueError("Invalid JSON string")
        index = escape.end() - 1
    raise ValueError("Unterminated JSON string")


def _skip_value(data, index, depth):
    first = data[index]
    if first == 34:
        return _skip_string(data, index)
    if first == 123 or first == 91:
        # Match the JSON nesting limit enforced by Pydantic's snapshot parser.
        if depth >= 200:
            raise ValueError("JSON nesting is too deep")
        if first == 123:
            end = index + 1
            for _, _, end in _object_members(data, index, depth + 1):
                pass
            return _WHITESPACE.match(data, end).end() + 1
        index = _WHITESPACE.match(data, index + 1).end()
        if data[index] == 93:
            return index + 1
        while True:
            index = _WHITESPACE.match(data, _skip_value(data, index, depth + 1)).end()
            if data[index] == 93:
                return index + 1
            if data[index] != 44:
                raise ValueError("Expected a JSON array separator")
            index = _WHITESPACE.match(data, index + 1).end()
    match = _SCALAR.match(data, index)
    if match is None:
        raise ValueError("Invalid JSON value")
    if match.end(1) - match.start(1) > 4300 and match.lastindex == 1:
        raise ValueError("JSON integer exceeds 4300 digits")
    return match.end()


def _object_members(data, index, depth):
    index = _WHITESPACE.match(data, index + 1).end()
    if data[index] == 125:
        return
    while True:
        if data[index] != 34:
            raise ValueError("Expected a JSON object key")
        key_end = _skip_string(data, index)
        colon = _WHITESPACE.match(data, key_end).end()
        if data[colon] != 58:
            raise ValueError("Expected a colon after JSON object key")
        start = _WHITESPACE.match(data, colon + 1).end()
        end = _skip_value(data, start, depth)
        yield (index, key_end), start, end
        index = _WHITESPACE.match(data, end).end()
        if data[index] == 125:
            return
        if data[index] != 44:
            raise ValueError("Expected a JSON object separator")
        index = _WHITESPACE.match(data, index + 1).end()


def json_members(source, *, envelope=False, inspect=None):
    """Yield top-level key and value spans while validating the entire JSON object."""
    size = os.fstat(source.fileno()).st_size
    if not size:
        raise ValueError("Empty snapshot body")
    with mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_READ) as data:
        utf8 = codecs.getincrementaldecoder("utf-8")()
        for offset in range(0, size, CHUNK_SIZE):
            utf8.decode(data[offset:offset + CHUNK_SIZE])
        utf8.decode(b"", final=True)
        try:
            start = _WHITESPACE.match(data).end()
            if data[start] != 123:
                raise ValueError("Expected a JSON object")
            end = start + 1
            for key_span, value_start, end in _object_members(data, start, 0 if envelope else 1):
                # Reserved keys have at most nine ASCII characters, each of which
                # can occupy at most six bytes when escaped.
                key = json.loads(data[slice(*key_span)]) if key_span[1] - key_span[0] <= 56 else None
                yield key, key_span, (value_start, end), data[value_start]
            end = _WHITESPACE.match(data, end).end() + 1
            if _WHITESPACE.match(data, end).end() != size:
                raise ValueError("Trailing data after snapshot")
            if inspect is not None:
                inspect(data)
        except IndexError as exc:
            raise ValueError("Incomplete snapshot JSON") from exc


def write_response(output, snapshot_id, created_at, write_state, write_extras=None):
    output.write(b"{")
    if write_extras is not None:
        write_extras(output)
        output.write(b",")
    metadata = json.dumps({"id": snapshot_id, "createdAt": created_at}, separators=(",", ":"))
    output.write(metadata[1:-1].encode("utf-8"))
    output.write(b',"state":')
    write_state(output)
    output.write(b"}")


class SnapshotPayload:
    def __init__(self, source, state_span, extras, blob_refs):
        self.source = source
        self.state_span = state_span
        self.extras = extras
        self.blob_refs = blob_refs

    def write_state(self, output):
        copy_span(self.source, output, *self.state_span)

    def write_extras(self, output):
        self.extras.seek(0)
        copyfileobj(self.extras, output, CHUNK_SIZE)

    def write(self, output):
        if self.extras is None:
            self.write_state(output)
        else:
            output.write(b'{"state":')
            self.write_state(output)
            output.write(b',"extras":{')
            self.write_extras(output)
            output.write(b"}}")

    def write_response(self, output, snapshot_id, created_at):
        write_response(
            output, snapshot_id, created_at, self.write_state,
            self.write_extras if self.extras is not None else None,
        )
