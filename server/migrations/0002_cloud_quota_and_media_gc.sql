-- PostgreSQL migration for an existing InkOS schema. Application startup
-- applies the same additive schema changes on PostgreSQL and SQLite.
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS unreferenced_since BIGINT;
CREATE INDEX IF NOT EXISTS blob_owners_owner_idx ON blob_owners(owner);
CREATE INDEX IF NOT EXISTS blob_owners_sha256_idx ON blob_owners(sha256);
CREATE INDEX IF NOT EXISTS blobs_unreferenced_since_idx ON blobs(unreferenced_since);
CREATE INDEX IF NOT EXISTS blob_uploads_sha256_expiry ON blob_uploads(sha256, expires_at);

CREATE TABLE IF NOT EXISTS workspace_blobs (
    owner TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, workspace_id, sha256)
);
CREATE INDEX IF NOT EXISTS workspace_blobs_owner_workspace ON workspace_blobs(owner, workspace_id);
CREATE INDEX IF NOT EXISTS workspace_blobs_owner_sha256 ON workspace_blobs(owner, sha256);

CREATE TABLE IF NOT EXISTS user_preferences (
    owner TEXT PRIMARY KEY,
    prefs_json TEXT NOT NULL DEFAULT '{}',
    updated_at BIGINT NOT NULL DEFAULT 0
);

-- Cache hashes from large or remote snapshot payloads after indexing them.
ALTER TABLE snapshots ADD COLUMN IF NOT EXISTS blob_refs_json TEXT;

-- Keep intentionally deleted oplog positions contiguous for bundle checkpoints.
CREATE TABLE IF NOT EXISTS retired_operation_cursors (cursor BIGINT PRIMARY KEY);

-- Retry physical removal if storage fails after a workspace deletion commits.
CREATE TABLE IF NOT EXISTS detached_snapshot_objects (
    storage_backend TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    PRIMARY KEY (storage_backend, storage_key)
);
