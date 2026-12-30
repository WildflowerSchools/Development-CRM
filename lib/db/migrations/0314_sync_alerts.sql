-- migrate: schema
-- What the sync alert remembers between checks: since when each sync has been
-- failing, and when the owner was last told. Additive; no existing data changes.
CREATE TABLE IF NOT EXISTS sync_alerts (
  sync_key text NOT NULL,
  failing_since timestamptz,
  alerted_at timestamptz,
  CONSTRAINT sync_alerts_pkey PRIMARY KEY (sync_key)
);
