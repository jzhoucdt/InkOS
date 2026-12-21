-- Portable and repeatable on SQLite and PostgreSQL. Existing shares retain
-- their legacy permission until a unified workspace policy is configured.
CREATE TABLE IF NOT EXISTS workspace_share_policies (
    owner TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    share_id TEXT NOT NULL UNIQUE,
    unified_token TEXT NOT NULL UNIQUE,
    link_access TEXT NOT NULL CHECK (link_access IN ('off', 'invited_only', 'auth_view', 'auth_edit', 'public_view')),
    allow_fork_export INTEGER CHECK (allow_fork_export IN (0, 1)),
    protect_owner_layer INTEGER NOT NULL DEFAULT 0 CHECK (protect_owner_layer IN (0, 1)),
    password_hash TEXT,
    expires_at BIGINT,
    PRIMARY KEY (owner, workspace_id)
);

CREATE TABLE IF NOT EXISTS collaboration_member_profiles (
    user_id TEXT PRIMARY KEY,
    display_name TEXT,
    avatar_url TEXT,
    masked_contact TEXT
);

CREATE TABLE IF NOT EXISTS workspace_private_canvas (
    owner TEXT NOT NULL,
    document_id TEXT NOT NULL,
    PRIMARY KEY (owner, document_id)
);

CREATE TABLE IF NOT EXISTS detached_private_drafts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    workspace_title TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    source_workspace_owner TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    detached_reason TEXT NOT NULL CHECK (detached_reason IN ('member_removed', 'share_revoked', 'link_closed')),
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS detached_drafts_owner_expiry ON detached_private_drafts (owner_user_id, expires_at);
CREATE INDEX IF NOT EXISTS detached_drafts_expiry ON detached_private_drafts (expires_at);
