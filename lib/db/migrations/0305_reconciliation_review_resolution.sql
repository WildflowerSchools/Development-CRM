-- migrate: schema
-- SCHEMA CHANGE ONLY. Additive and idempotent: lets a person close a
-- reconciliation conversion review (needs_review_exclusion_with_gift) from
-- the CRM connector while keeping the row for history.
--
-- The table normally comes from 0301 (a hand-run data conversion). Creating it
-- here when absent keeps databases where 0301 never ran (dev) consistent with
-- the Drizzle schema; it never touches review rows.
CREATE TABLE IF NOT EXISTS reconciliation_group_conversion_reviews (
  id text PRIMARY KEY,
  group_id text NOT NULL REFERENCES reconciliation_groups(id) ON DELETE RESTRICT,
  kind text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reconciliation_group_conversion_reviews_group_kind_uq UNIQUE (group_id, kind)
);
CREATE INDEX IF NOT EXISTS reconciliation_group_conversion_reviews_group_idx
  ON reconciliation_group_conversion_reviews (group_id);

ALTER TABLE reconciliation_group_conversion_reviews
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz,
  ADD COLUMN IF NOT EXISTS resolved_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS resolution_note text;
