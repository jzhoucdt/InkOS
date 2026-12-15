"""Migration router. New writes go to the primary while old rows stay readable."""

from .base import DEFAULT_PART_SIZE, MediaStorage


class DualWriteStorage:
    def __init__(self, primary: MediaStorage, legacy: MediaStorage):
        self.primary = primary
        self.legacy = legacy
        self.backend = primary.backend

    def for_backend(self, backend: str | None) -> MediaStorage:
        if backend == self.legacy.backend:
            return self.legacy
        if backend is None or backend == self.backend:
            return self.primary
        raise ValueError(f"Unknown storage backend {backend!r}")

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        return self.primary.presign_upload(
            key, size, content_type, content_md5=content_md5, forbid_overwrite=forbid_overwrite, ttl=ttl,
        )

    def presign_multipart_upload(self, key, size, content_type, part_size=DEFAULT_PART_SIZE, ttl=900):
        return self.primary.presign_multipart_upload(key, size, content_type, part_size=part_size, ttl=ttl)

    def complete_multipart_upload(self, key, upload_id, parts):
        return self.primary.complete_multipart_upload(key, upload_id, parts)

    def abort_multipart_upload(self, key, upload_id):
        return self.primary.abort_multipart_upload(key, upload_id)

    @property
    def promote_verified(self):
        """Expose server-side copy only when the primary implements it."""
        return self.primary.promote_verified

    def put_bytes(self, key, data, content_type="application/octet-stream", content_md5=None, forbid_overwrite=False):
        return self.primary.put_bytes(
            key, data, content_type=content_type, content_md5=content_md5, forbid_overwrite=forbid_overwrite,
        )

    def presign_download(self, key, ttl=1800, filename=None, supports_range=True, *, storage_backend=None):
        store = self.for_backend(storage_backend)
        if storage_backend is None and self.primary.verify_object(key) is None:
            store = self.legacy
        return store.presign_download(key, ttl=ttl, filename=filename, supports_range=supports_range)

    def verify_object(self, key, expected_size=None, expected_sha256=None, *, storage_backend=None):
        store = self.for_backend(storage_backend)
        meta = store.verify_object(key, expected_size=expected_size, expected_sha256=expected_sha256)
        if storage_backend is None and meta is None:
            return self.legacy.verify_object(key, expected_size=expected_size, expected_sha256=expected_sha256)
        return meta

    def get_bytes(self, key, *, storage_backend=None):
        data = self.for_backend(storage_backend).get_bytes(key)
        if storage_backend is None and data is None:
            return self.legacy.get_bytes(key)
        return data

    def get_range(self, key, start, end, *, storage_backend=None):
        store = self.for_backend(storage_backend)
        data = store.get_range(key, start, end)
        if storage_backend is None and data is None:
            return self.legacy.get_range(key, start, end)
        return data

    def delete(self, key, *, storage_backend=None):
        if storage_backend is not None:
            return self.for_backend(storage_backend).delete(key)
        deleted = self.primary.delete(key)
        return self.legacy.delete(key) or deleted
