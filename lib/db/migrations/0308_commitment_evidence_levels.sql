-- migrate: schema
-- SCHEMA CHANGE plus a one-time fill of a new derived column. Additive and
-- idempotent.
--
-- Commitment evidence levels (verbal, informal_written, formal_agreement),
-- separate from the commitment path (gift / pledge). commitment_evidence keeps
-- every piece of evidence as history; the opportunity's
-- commitment_evidence_level is derived from it and from the grant letter by
-- applyDerivedOppFields.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'commitment_evidence_level') THEN
    CREATE TYPE commitment_evidence_level AS ENUM ('verbal', 'informal_written', 'formal_agreement');
  END IF;
END $$;

ALTER TABLE opportunities_and_pledges
  ADD COLUMN IF NOT EXISTS commitment_evidence_level commitment_evidence_level;
CREATE INDEX IF NOT EXISTS opportunities_and_pledges_commitment_evidence_level_idx
  ON opportunities_and_pledges (commitment_evidence_level);

CREATE TABLE IF NOT EXISTS commitment_evidence (
  id text PRIMARY KEY,
  opportunity_id text NOT NULL,
  level commitment_evidence_level NOT NULL,
  evidence_date date NOT NULL,
  heard_by_user_id text,
  heard_by_name text,
  evidence_url text,
  evidence_filename text,
  note text,
  recorded_by_user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CONSTRAINT commitment_evidence_opportunity_id_fkey
    FOREIGN KEY (opportunity_id) REFERENCES opportunities_and_pledges(id) ON DELETE CASCADE,
  CONSTRAINT commitment_evidence_heard_by_user_id_fkey
    FOREIGN KEY (heard_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT commitment_evidence_recorded_by_user_id_fkey
    FOREIGN KEY (recorded_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT commitment_evidence_verbal_heard_by
    CHECK (level <> 'verbal' OR heard_by_user_id IS NOT NULL OR NULLIF(btrim(heard_by_name), '') IS NOT NULL),
  CONSTRAINT commitment_evidence_written_link
    CHECK (level = 'verbal' OR NULLIF(btrim(evidence_url), '') IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS commitment_evidence_opportunity_idx
  ON commitment_evidence (opportunity_id, archived_at);

-- Fill the derived level for commitments recorded before levels existed:
-- a grant letter on file is a formal agreement; anything else was recorded
-- as a verbal commitment. Only rows still NULL are touched, so a rerun is a
-- no-op and later derivations are never overwritten.
UPDATE opportunities_and_pledges
SET commitment_evidence_level = CASE
  WHEN grant_letter_url IS NOT NULL THEN 'formal_agreement'::commitment_evidence_level
  ELSE 'verbal'::commitment_evidence_level
END
WHERE commitment_evidence_level IS NULL
  AND (
    commitment_path IS NOT NULL
    OR pledge_committed_at IS NOT NULL
    OR written_pledge = true
  );
