-- migrate: schema
-- Reconciliation match-group foundation (docs/adr-match-groups.md).
-- Additive only. This file is safe with psql -1.

DO $$ BEGIN
  CREATE TYPE reconciliation_group_member_source_type AS ENUM
    ('bank_transaction', 'qbo_record', 'stripe_payout', 'stripe_charge', 'gift');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE qbo_todo_item_kind AS ENUM ('enter', 'correct');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE reconciliation_group_adjustment_kind AS ENUM
    ('processor_fee', 'portal_fee', 'other');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE reconciliation_group_adjustment_source AS ENUM
    ('benevity_report', 'daf_statement', 'donor_record', 'manual');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS reconciliation_groups (
  id text PRIMARY KEY,
  note text,
  not_fundraising_reason text,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
CREATE INDEX IF NOT EXISTS reconciliation_groups_active_idx
  ON reconciliation_groups (archived_at);

CREATE TABLE IF NOT EXISTS reconciliation_group_members (
  id text PRIMARY KEY,
  group_id text NOT NULL REFERENCES reconciliation_groups(id) ON DELETE RESTRICT,
  source_type reconciliation_group_member_source_type NOT NULL,
  source_id text NOT NULL,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS reconciliation_group_members_active_source_uq
  ON reconciliation_group_members (source_type, source_id)
  WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS reconciliation_group_members_group_active_idx
  ON reconciliation_group_members (group_id, archived_at);

CREATE TABLE IF NOT EXISTS qbo_todo_items (
  id text PRIMARY KEY,
  group_id text NOT NULL REFERENCES reconciliation_groups(id) ON DELETE RESTRICT,
  kind qbo_todo_item_kind NOT NULL,
  instructions jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  dismissed_at timestamptz,
  dismissed_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  dismiss_reason text
);
CREATE INDEX IF NOT EXISTS qbo_todo_items_group_idx ON qbo_todo_items (group_id);
CREATE INDEX IF NOT EXISTS qbo_todo_items_dismissed_idx ON qbo_todo_items (dismissed_at);

CREATE TABLE IF NOT EXISTS reconciliation_group_adjustments (
  id text PRIMARY KEY,
  group_id text NOT NULL REFERENCES reconciliation_groups(id) ON DELETE RESTRICT,
  gift_id text REFERENCES gifts_and_payments(id) ON DELETE RESTRICT,
  kind reconciliation_group_adjustment_kind NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  source reconciliation_group_adjustment_source NOT NULL,
  note text,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CONSTRAINT reconciliation_group_adjustments_manual_note_chk
    CHECK (source <> 'manual' OR NULLIF(btrim(note), '') IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS reconciliation_group_adjustments_group_active_idx
  ON reconciliation_group_adjustments (group_id, archived_at);
CREATE INDEX IF NOT EXISTS reconciliation_group_adjustments_gift_active_idx
  ON reconciliation_group_adjustments (gift_id, archived_at);
