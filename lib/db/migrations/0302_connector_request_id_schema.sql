-- migrate: schema
-- SCHEMA CHANGE ONLY. Additive, idempotent request-deduplication ledger.
-- Do not run application backfills from this file.
CREATE TABLE IF NOT EXISTS connector_request_deduplication (
  actor_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity_type text NOT NULL,
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 100),
  entity_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_user_id, entity_type, request_id)
);
CREATE INDEX IF NOT EXISTS connector_request_deduplication_created_at_idx
  ON connector_request_deduplication (created_at);
