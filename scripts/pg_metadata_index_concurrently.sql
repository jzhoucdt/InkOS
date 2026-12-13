-- Run manually by an operator against the intended PostgreSQL database.
CREATE INDEX CONCURRENTLY IF NOT EXISTS metadata_documents_parent_workspace
ON metadata(owner, kind, ((payload::jsonb)->>'parentWorkspaceId'))
WHERE kind = 'documents';
