-- PostgreSQL. The active DDL works on the current unpartitioned table.
-- Initialization can run these idempotent statements inside a transaction.
-- On a busy existing table, run CREATE INDEX CONCURRENTLY IF NOT EXISTS with
-- the same definitions outside a transaction, before deploying initialization.
-- Check for and remove any invalid index left by an interrupted concurrent build.

-- Existing index. Serves owner cursor increments and can return them in order.
CREATE INDEX IF NOT EXISTS operations_owner_cursor ON operations (owner, cursor);

-- Equality on owner, collection and document, then a timestamp range.
-- Cursor is included in the key for downstream cursor filtering. A time range
-- can still need a sort to return the selected rows in cursor order.
CREATE INDEX IF NOT EXISTS operations_owner_collection_document_timestamp
    ON operations (
        owner,
        ((payload::jsonb)->>'collection'),
        ((payload::jsonb)->>'documentId'),
        (CAST(((payload::jsonb)->>'timestamp') AS BIGINT)),
        cursor
    );

-- Future installations can use declarative hash partitioning. PostgreSQL hashes
-- owner internally. A fixed modulus distributes many owners and supports
-- pruning on owner equality. It keeps a single very large owner in one
-- partition. LIST (owner) offers dedicated placement for selected tenants and
-- requires provisioning and lifecycle management for those partitions.
--
-- Empty database illustration. Pick a modulus before rollout and provision all
-- eight remainders. The application keeps the shared sync_sequence as the
-- allocator for globally ordered cursors. A partitioned unique key must contain
-- owner, so preserve (owner, op_id) and use (owner, cursor) for the primary key.
--
-- CREATE TABLE IF NOT EXISTS operations (
--     cursor BIGINT NOT NULL, owner TEXT NOT NULL, op_id TEXT NOT NULL,
--     payload TEXT NOT NULL, PRIMARY KEY (owner, cursor), UNIQUE (owner, op_id)
-- ) PARTITION BY HASH (owner);
-- CREATE TABLE IF NOT EXISTS operations_p0 PARTITION OF operations
--     FOR VALUES WITH (MODULUS 8, REMAINDER 0);
--
-- IF NOT EXISTS does not convert an existing heap to a partitioned table.
-- Conversion requires a new partitioned table, backfill preserving cursors,
-- validation of counts and keys, and a coordinated write pause or change capture
-- for cutover. Build partition indexes individually if concurrent builds are
-- needed, then attach them to the parent index.
--
-- Viewport queries currently reduce each stroke's points to a bounding
-- rectangle. A GIN index on points can help JSON containment queries but cannot
-- answer rectangle overlap. For indexed overlap, materialize a stroke bbox at
-- write/backfill time, then query it with && and a GiST index on PostgreSQL box
-- or PostGIS geometry. Example after a bbox_box column exists:
-- CREATE INDEX IF NOT EXISTS operations_stroke_bbox
--     ON operations USING GIST (bbox_box) WHERE bbox_box IS NOT NULL;
