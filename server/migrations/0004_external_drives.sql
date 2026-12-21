CREATE TABLE IF NOT EXISTS external_drive_connections (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('baidu', 'webdav')),
    label TEXT NOT NULL,
    base_url TEXT,
    username TEXT,
    secret_ciphertext TEXT NOT NULL,
    account_info_json TEXT,
    expires_at BIGINT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS external_drive_connections_owner_provider
    ON external_drive_connections(owner, provider);

CREATE UNIQUE INDEX IF NOT EXISTS external_drive_connections_baidu_owner
    ON external_drive_connections(owner) WHERE provider = 'baidu';
