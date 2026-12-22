"""Shared file metadata normalization for mounted cloud drives."""

import mimetypes
import asyncio
import time
from collections.abc import Awaitable, Callable
from pathlib import PurePosixPath
from typing import Literal
from urllib.parse import unquote


_KINDS = {
    ".pdf": "pdf", ".docx": "docx", ".pptx": "pptx", ".ppt": "pptx",
    ".mp4": "video", ".webm": "video", ".mov": "video", ".m4v": "video",
    ".mkv": "video", ".ogg": "video", ".ogv": "video",
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image",
    ".gif": "image", ".bmp": "image", ".avif": "image",
}
_MIMES = {
    ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
    ".m4v": "video/mp4", ".mkv": "video/x-matroska", ".ogg": "video/ogg", ".ogv": "video/ogg",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".ppt": "application/vnd.ms-powerpoint",
    ".avif": "image/avif",
}


def classify_supported_kind(name: str, is_dir: bool) -> Literal["pdf", "docx", "pptx", "video", "image"] | None:
    if is_dir:
        return None
    return _KINDS.get(PurePosixPath(name).suffix.lower())


def guess_content_type(filename: str, fallback: str | None = None) -> str:
    extension = PurePosixPath(filename).suffix.lower()
    guessed, _ = mimetypes.guess_type(filename)
    if extension in _MIMES and (not guessed or guessed == "application/octet-stream"):
        return _MIMES[extension]
    if guessed and guessed != "application/octet-stream":
        return guessed
    return fallback or "application/octet-stream"


def normalize_tree_path(path: str) -> str:
    value = str(path or "/").replace("\\", "/")
    while True:
        decoded = unquote(value)
        if decoded == value:
            break
        value = decoded
    segments = [segment for segment in value.split("/") if segment and segment != "."]
    if any(segment == ".." for segment in segments):
        raise ValueError("Path traversal is not allowed")
    return "/" + "/".join(segments)


async def build_folder_tree(
    provider: str,
    root_path: str,
    list_directory: Callable[[str], Awaitable[list[dict]]],
    *,
    max_depth: int = 8,
    max_items: int = 500,
    time_budget: float = 25.0,
) -> dict:
    """Walk a mounted drive with bounded depth, results, time, and cycle detection."""
    root_path = normalize_tree_path(root_path)
    max_depth = max(1, min(10, int(max_depth)))
    max_items = max(1, min(500, int(max_items)))
    deadline = time.monotonic() + time_budget
    root_name = root_path.rstrip("/").split("/")[-1] if root_path != "/" else "/"
    folders = {""}
    files: list[dict] = []
    visited = {root_path.casefold()}
    pending = [(root_path, "", 0)]
    truncated = False
    discovered = 0

    while pending:
        if time.monotonic() >= deadline or discovered >= max_items:
            truncated = True
            break
        current_path, relative_dir, depth = pending.pop(0)
        try:
            entries = await asyncio.wait_for(list_directory(current_path),
                                             timeout=max(0.001, deadline - time.monotonic()))
        except asyncio.TimeoutError:
            truncated = True
            break
        for item in entries:
            if time.monotonic() >= deadline or discovered >= max_items:
                truncated = True
                break
            name = str(item.get("name") or "").strip("/")
            if not name or name in {".", ".."}:
                continue
            path = normalize_tree_path(str(item.get("path") or current_path.rstrip("/") + "/" + name))
            relative_path = "/".join(filter(None, (relative_dir, name)))
            is_dir = bool(item.get("is_dir"))
            discovered += 1
            if is_dir:
                folders.add(relative_path)
                normalized = path.casefold()
                if depth < max_depth and normalized not in visited:
                    visited.add(normalized)
                    pending.append((path, relative_path, depth + 1))
                elif depth < max_depth and normalized in visited:
                    continue
                else:
                    truncated = True
            else:
                files.append({
                    "id": str(item.get("id") or path),
                    "name": name,
                    "path": path,
                    "relative_path": relative_path,
                    "parent_relative_path": relative_dir,
                    "is_dir": False,
                    "size": item.get("size"),
                    "mtime": item.get("mtime"),
                    "supported_kind": item.get("supported_kind") or classify_supported_kind(name, False),
                    "content_type": item.get("content_type") or guess_content_type(name),
                })
        if truncated:
            break

    folders_sorted = sorted(folders, key=lambda path: (path.count("/"), path.casefold()))
    files.sort(key=lambda item: item["relative_path"].casefold())
    return {
        "provider": provider,
        "root_path": root_path,
        "root_name": root_name,
        "folders": folders_sorted,
        "files": files,
        "total_count": len(files),
        "truncated": truncated or bool(pending),
    }
